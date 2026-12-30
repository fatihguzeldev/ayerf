import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test, type TestContext } from 'node:test'
import { createApp } from '../src/app.js'
import { HttpError } from '../src/auth.js'
import { migrate } from '../src/db.js'
import { storage } from '../src/storage.js'
import { telephony } from '../src/telephony.js'
import { database, fixture, login } from './fixture.js'

async function objectStore(t: TestContext) {
  const files = new Map<string, Buffer>()
  const server = createServer(async (req, res) => {
    const path = new URL(req.url!, 'http://localhost').pathname
    assert.match(req.headers.authorization!, /^AWS4-HMAC-SHA256 /)
    if (req.method === 'PUT') {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      files.set(path, Buffer.concat(chunks))
    }
    res.statusCode = files.has(path) ? 200 : 404
    res.end(files.get(path))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  return { files, endpoint: 'http://127.0.0.1:' + addr.port }
}

test('two replicas place one call, broadcast changes, order events and scope both audio tracks',
  { skip: !database, timeout: 15000 }, async t => {
    const { db, env } = await fixture(t)
    await migrate(db, env)
    const { files, endpoint } = await objectStore(t)
    const audio = storage({ ...env, S3_ENDPOINT: endpoint })
    await audio.initialize()
    const phone = telephony(env)
    let dials = 0
    phone.dial = async () => { dials++; return { status: 'ringing' } }
    const a = createApp(env, db, phone, audio)
    const b = createApp(env, db, phone, audio)
    const cancel = new AbortController()
    t.after(async () => {
      cancel.abort()
      a.server.closeAllConnections(); await Promise.all([a.close(), b.close()])
      phone.close()
      audio.close()
    })
    const base = await a.listen({ host: '127.0.0.1', port: 0 })
    const headers = await login(env)
    const stream = await fetch(base + '/api/events', { headers, signal: cancel.signal })
    assert.equal(stream.status, 200)
    const source = stream.body!.getReader()
    await source.read()
    const id = randomUUID()
    const call = { method: 'POST', url: '/api/calls', headers, payload: { id, number: '101', target: '1001' } } as const
    const [one, two] = await Promise.all([a.inject(call), b.inject(call)])
    assert.deepEqual([one.statusCode, two.statusCode, dials], [200, 200, 1])
    assert.equal(one.json().id, two.json().id)
    assert.match(new TextDecoder().decode((await source.read()).value), new RegExp(id))
    cancel.abort()

    const internal = { authorization: 'Bearer ' + env.SVC_VOICE_AGENT_KEY }
    const ingest = (sequence: number, status: string) => b.inject({
      method: 'POST', url: '/internal/calls/' + id + '/events', headers: internal,
      payload: { sequence, status, event_id: randomUUID(), at: new Date(sequence * 1000).toISOString() },
    })
    assert.equal((await ingest(20, 'completed')).statusCode, 200)
    await ingest(20, 'completed')
    await ingest(9, 'connected')
    await ingest(2, 'answered')
    const url = '/api/calls/' + id
    const detail = (await a.inject({ url, headers })).json()
    assert.equal(detail.status, 'completed')
    assert.equal(detail.duration, 18)
    assert.deepEqual(detail.events.map((e: { status: string }) => e.status), ['answered', 'connected', 'completed'])

    const owner = randomUUID()
    const other = await login(env, 'other@ayerf.test', owner)
    await db.insertInto('workspaces').values({ id: randomUUID(), name: 'other', owner }).execute()
    assert.equal((await b.inject({ url, headers: other })).statusCode, 404)
    for (const track of ['caller', 'agent']) {
      const payload = Buffer.alloc(100, track === 'caller' ? 1 : 2)
      payload.write('RIFF')
      payload.write('WAVE', 8)
      const path = '/calls/' + id + '/recordings/' + track
      const result = await a.inject({ method: 'PUT', url: '/internal' + path,
        headers: { ...internal, 'content-type': 'audio/wav' }, payload })
      assert.equal(result.statusCode, 200)
      assert.equal((await b.inject({ url: '/api' + path, headers: other })).statusCode, 404)
      assert.deepEqual((await b.inject({ url: '/api' + path, headers })).rawPayload, payload)
    }
    assert.equal(files.size, 3) // bucket plus two tracks
    assert.deepEqual((await a.inject({ url: '/api/calls', headers })).json()[0].recordings, ['caller', 'agent'])
  })

test('only an unacknowledged manual dial can be retried with the same ID',
  { skip: !database, timeout: 15000 }, async t => {
    const { db, env } = await fixture(t)
    await migrate(db, env)
    const phone = telephony(env)
    const audio = storage(env)
    const a = createApp(env, db, phone, audio)
    const b = createApp(env, db, phone, audio)
    t.after(async () => {
      await Promise.all([a.close(), b.close()])
      phone.close()
      audio.close()
    })
    const headers = await login(env)
    const internal = { authorization: 'Bearer ' + env.SVC_VOICE_AGENT_KEY }
    const dial = (id: string, number = '101') => ({
      method: 'POST', url: '/api/calls', headers, payload: { id, number, target: '1001' },
    } as const)
    const attempts: string[] = []
    let error = 503
    phone.dial = async ({ callId }) => {
      attempts.push(callId)
      if (error) throw new HttpError(error, 'unavailable')
      return { status: 'requested' }
    }
    for (const status of [503, 409]) {
      const id = randomUUID()
      error = status
      assert.equal((await a.inject(dial(id))).statusCode, status)
      const failed = (await b.inject({ url: '/api/calls/' + id, headers })).json()
      assert.equal(failed.status, 'failed')
      assert.ok(failed.endedAt)
      error = 0
      assert.equal((await b.inject(dial(id, '102'))).statusCode, 409)
      const retries = await Promise.all([a.inject(dial(id)), b.inject(dial(id))])
      for (const response of retries) {
        assert.equal(response.statusCode, 200)
        assert.equal(response.json().status, 'requested')
        assert.equal(response.json().endedAt, null)
      }
      await a.inject(dial(id))
      assert.deepEqual(attempts.splice(0), [id, id])
    }

    // A lost acknowledgment can be followed by a worker assignment and delayed events.
    const id = randomUUID()
    error = 503
    assert.equal((await a.inject(dial(id))).statusCode, 503)
    phone.validate = async () => ({ valid: true })
    const base = '/internal/calls/' + id
    assert.equal((await b.inject({ url: base + '/config?worker_id=w&epoch=1', headers: internal })).statusCode, 200)
    for (const [sequence, status] of [[1, 'requested'], [2, 'failed']] as const) {
      const event = await b.inject({ method: 'POST', url: base + '/events', headers: internal,
        payload: { sequence, status, event_id: randomUUID(), at: new Date().toISOString() } })
      assert.equal(event.statusCode, 200)
      const current = (await a.inject(dial(id))).json()
      assert.equal(current.status, status)
      assert.equal(Boolean(current.endedAt), status === 'failed')
    }
    assert.deepEqual(attempts, [id])
  })
