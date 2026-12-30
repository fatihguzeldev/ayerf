import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import * as grpc from '@grpc/grpc-js'
import Fastify from 'fastify'
import { dashboardAuth } from '../src/auth.js'
import { migrate } from '../src/db.js'
import type { TelephonyHandlers } from '../src/generated/telephony/v1/Telephony.js'
import { destination } from '../src/http-tools.js'
import { Telephony, telephony } from '../src/telephony.js'
import { internalSettings, workspaceRoutes } from '../src/workspace.js'
import { database, fixture, login } from './fixture.js'

test('company tools accept only allowlisted origins and a fixed path', () => {
  const origin = 'https://company.test'
  const path = (url: string) => destination([origin], { method: 'GET', url }, 'abc')
  assert.equal(path(origin + '/orders/{id}'), origin + '/orders/abc')
  for (const url of [
    origin + '/orders/../{id}', origin + '/{id}?q=token', origin + '/orders/{id}/{id}',
    origin + '@untrusted.test/{id}', origin + '.untrusted.test/{id}', 'file:///etc/{id}',
  ]) assert.throws(() => path(url))
  assert.throws(() => destination(['http://backend:3000'], { method: 'POST', url: 'http://backend:3000/internal/calls' }))
})

test('a workspace can configure telephony without exposing passwords or borrowing foreign permissions',
  { skip: !database }, async t => {
    const { db, env } = await fixture(t)
    await migrate(db, env)
    const server = new grpc.Server()
    let updates = 0
    server.addService(Telephony.service, {
      Configure(call, cb) {
        assert.deepEqual(call.metadata.get('authorization'), ['Bearer ' + env.SVC_VOICE_AGENT_KEY])
        assert.equal(call.request.ariPassword, env.ARI_PASSWORD)
        assert.equal(call.request.ariUrl, env.ARI_URL)
        updates++
        cb(null, {})
      },
    } satisfies Partial<TelephonyHandlers>)
    const port = await new Promise<number>((resolve, reject) => server.bindAsync(
      '127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (err, value) => err ? reject(err) : resolve(value)))
    const phone = telephony({ ...env, TELEPHONY_ADDR: '127.0.0.1:' + port })
    const app = Fastify()
    internalSettings(app, db, env)
    app.register(async api => {
      dashboardAuth(api, db, env)
      workspaceRoutes(api, db, env, phone)
    })
    t.after(async () => { await app.close(); phone.close(); server.forceShutdown() })
    const headers = await login(env)
    const get = () => app.inject({ url: '/workspace', headers })
    const first = await get()
    assert.equal(first.statusCode, 200)
    assert.equal(first.body.includes(env.ARI_PASSWORD), false)
    const { agents, server: config } = first.json()
    assert.equal(agents.length, 2)
    assert.equal((await app.inject({ method: 'PUT', url: '/server', headers, payload: config })).statusCode, 200)
    assert.equal(updates, 1)
    assert.equal((await app.inject({ url: '/internal/server', headers })).statusCode, 401)
    const credential = await app.inject({ url: '/internal/server', headers: { authorization: 'Bearer ' + env.SVC_VOICE_AGENT_KEY } })
    assert.equal(credential.json().ari_password, env.ARI_PASSWORD)
    const workspaceId = randomUUID()
    const foreign = randomUUID()
    await db.insertInto('workspaces').values({ id: workspaceId, name: 'other' }).execute()
    await db.insertInto('tools').values({ workspaceId, name: 'other', id: foreign, description: '', kind: 'http' }).execute()
    const agent = agents[0]
    const invalid = await app.inject({ method: 'PUT', url: '/agents/' + agent.id, headers,
      payload: { ...agent, name: 'changed', toolIds: [foreign] } })
    assert.ok(invalid.statusCode >= 400)
    assert.deepEqual((await get()).json().agents, agents)
    const token = randomUUID()
    const custom = await app.inject({ headers, method: 'POST', url: '/tools', payload: {
      name: 'lookup_shipment', description: 'kargo', url: 'http://backend:3000/demo/shipments/{id}',
      token, resultField: 'status', method: 'GET',
    } })
    assert.equal(custom.statusCode, 200)
    assert.equal(custom.json().hasToken, true)
    assert.ok(!custom.body.includes(token) && !(await get()).body.includes(token))
  })
