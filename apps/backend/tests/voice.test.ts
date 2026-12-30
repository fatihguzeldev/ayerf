import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { createApp } from '../src/app.js'
import { migrate } from '../src/db.js'
import { storage } from '../src/storage.js'
import { telephony } from '../src/telephony.js'
import { database, fixture, login } from './fixture.js'

test('recovery, tool permissions, confirmations and idempotent effects across workers',
  { skip: !database, timeout: 15000 }, async t => {
    const { db, env } = await fixture(t)
    await migrate(db, env)
    const bearer = randomUUID()
    let requests = 0
    const company = createServer((req, res) => {
      requests++
      assert.equal(req.headers.authorization, 'Bearer ' + bearer)
      assert.ok(req.headers['idempotency-key'])
      if (req.method === 'POST') {
        req.socket.destroy()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ status: 'dağıtımda', other: 'private' }))
    })
    company.listen(0, '127.0.0.1')
    await once(company, 'listening')
    const addr = company.address()
    assert.ok(addr && typeof addr !== 'string')
    const origin = 'http://127.0.0.1:' + addr.port
    env.TOOL_ORIGINS = [origin]
    const phone = telephony(env)
    const audio = storage(env)
    let epoch = 1
    let transfers = 0
    phone.validate = async input => ({ valid: input.workerId === 'w' + epoch && input.epoch === epoch })
    phone.transfer = async input => {
      assert.equal(input.target, '1002')
      transfers++
      return { status: 'busy' }
    }
    phone.dial = async () => ({ status: 'ringing' })
    const app = createApp(env, db, phone, audio)
    t.after(async () => {
      company.closeAllConnections()
      company.close()
      await app.close()
      phone.close()
      audio.close()
    })
    const headers = { authorization: 'Bearer ' + env.SVC_VOICE_AGENT_KEY }
    const hooks = { authorization: 'Bearer ' + env.WEBHOOK_SECRET }
    const admin = await login(env)
    const id = randomUUID()
    const register = async (call_id: string, number: string) => app.inject({
      method: 'POST', url: '/internal/calls', headers,
      payload: { call_id, number, target: '1001', direction: 'inbound' },
    })
    assert.equal((await register(id, '+101')).statusCode, 200)
    assert.equal((await register(id, '101')).statusCode, 200)
    const base = (call = id) => '/internal/calls/' + call
    const config = async (call = id, n = epoch) => app.inject({
      url: base(call) + '/config?epoch=' + n + '&worker_id=w' + n, headers,
    })
    const post = (body: object, call = id, n = epoch) => app.inject({
      method: 'POST', url: base(call) + '/tools', headers,
      payload: { epoch: n, worker_id: 'w' + n, operation_id: randomUUID(), ...body },
    })
    const report = (body: object, n = epoch) => app.inject({
      method: 'POST', url: base() + '/webhook', headers: hooks,
      payload: { epoch: n, worker_id: 'w' + n, event_id: randomUUID(), ...body },
    })
    const initial = (await config()).json()
    assert.equal(initial.name, 'Ece')
    assert.equal(initial.tools.length, 3)
    assert.equal((await app.inject({ url: base() + '/config', headers: hooks })).statusCode, 401)
    assert.equal((await app.inject({ method: 'POST', url: base() + '/webhook', headers })).statusCode, 401)
    const time = '2099-06-13T15:00'
    const booking = { name: 'book_appointment', arguments: { time }, confirmed: true, operation_id: randomUUID() }
    assert.equal((await post({ ...booking, confirmed: false })).json().result.status, 'confirmation_required')
    assert.equal((await post({ ...booking, operation_id: randomUUID() })).json().result.status, 'check_required')
    assert.equal((await post({ name: 'check_availability', arguments: { time } })).json().result.available, true)
    const turn = { type: 'transcript', role: 'assistant', text: 'Onaylıyor musunuz?', event_id: randomUUID() }
    await report({ ...turn, confirmed: false })
    await report({ ...turn, confirmed: true, metrics: { tts_ms: 123 } })
    await report({ ...turn, confirmed: false })
    await report({ type: 'transcript', role: 'user', text: 'Evet', confirmed: true })
    const results = await Promise.all([post(booking), post(booking)])
    assert.deepEqual(results.map(r => r.json().result.status), ['booked', 'booked'])
    assert.equal((await post({ ...booking, arguments: { time: '2099-06-13T16:00' } })).statusCode, 409)
    epoch++
    assert.equal((await report({ type: 'end' }, 1)).statusCode, 409)
    assert.equal((await post(booking, id, 1)).statusCode, 409)
    assert.equal((await config(id, 1)).statusCode, 409)
    const recovered = (await config()).json()
    assert.equal(recovered.operations.at(-1).result.status, 'booked')
    assert.equal(recovered.transcript.length, 2)
    assert.equal(recovered.transcript[0].confirmed, true)
    assert.equal((await post(booking)).json().result.status, 'booked')
    assert.equal((await db.selectFrom('appointments').selectAll().execute()).length, 1)
    const reminder = randomUUID()
    await app.inject({ method: 'POST', url: '/api/calls', headers: admin, payload: { id: reminder, number: '101', target: '1001' } })
    assert.equal((await config(reminder)).json().appointment, time)

    const transfer = { name: 'transfer', arguments: {}, operation_id: randomUUID() }
    assert.equal((await post({ ...transfer, arguments: { target: '1003' } })).statusCode, 400)
    await Promise.all([post(transfer), post(transfer)])
    assert.equal((await post(transfer)).json().result.status, 'busy')
    assert.equal(transfers, 1)
    const shop = randomUUID()
    const shopAgent = (await register(shop, '102')).json().agent_id
    assert.equal((await post(booking, shop)).statusCode, 403)
    const customIds = []
    for (const [name, method, url] of [['lookup_shipment', 'GET', '/shipments/{id}'], ['order', 'POST', '/orders']]) {
      const response = await app.inject({ method: 'POST', url: '/api/tools', headers: admin, payload: {
        name, method, url: origin + url, token: bearer, resultField: 'status', description: 'Gönderi',
      } })
      assert.equal(response.statusCode, 200)
      customIds.push(response.json().id)
    }
    await app.inject({ method: 'PUT', url: '/api/agents/' + shopAgent, headers: admin, payload: {
      name: 'Deniz', instructions: 'Mağaza', greeting: 'Merhaba', toolIds: customIds,
    } })
    assert.equal((await config(shop)).body.includes(bearer), false)
    const lookup = { name: 'lookup_shipment', arguments: { id: '12345' } }
    assert.equal((await post(lookup)).statusCode, 403)
    assert.equal((await post({ ...lookup, arguments: { id: '../' } }, shop)).statusCode, 400)
    assert.equal(requests, 0)
    assert.deepEqual((await post(lookup, shop)).json().result, { status: 'ok', value: 'dağıtımda' })
    const order = { name: 'order', arguments: { id: '12345' }, operation_id: randomUUID(), confirmed: true }
    assert.equal((await post({ ...order, confirmed: false }, shop)).json().result.status, 'confirmation_required')
    assert.equal((await post(order, shop)).json().result.status, 'unknown')
    assert.equal((await post(order, shop)).json().result.status, 'unknown')
    assert.equal(requests, 2)
    await report({ type: 'end' })
    await report({ type: 'end' })
    assert.equal((await db.selectFrom('reports').selectAll().where('type', '=', 'end').execute()).length, 1)
  })
