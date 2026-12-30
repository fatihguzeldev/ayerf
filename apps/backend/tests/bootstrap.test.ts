import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import Fastify from 'fastify'
import { dashboardAuth } from '../src/auth.js'
import { secrets } from '../src/config.js'
import { migrate } from '../src/db.js'
import { database, fixture, login } from './fixture.js'

test('credentials are randomized, authenticated and bound to their owner', () => {
  const vault = secrets(randomBytes(32).toString('hex'))
  const encrypted = vault.encrypt('agent-a', 'example')
  assert.notEqual(encrypted, vault.encrypt('agent-a', 'example'))
  assert.equal(vault.decrypt('agent-a', encrypted), 'example')
  assert.throws(() => vault.decrypt('agent-b', encrypted))
})

test('concurrent replicas seed once and bind the demo workspace to exactly one GoTrue subject',
  { skip: !database }, async t => {
    const { db, env } = await fixture(t)
    await Promise.all([migrate(db, env), migrate(db, env)])
    const numbers = await db.selectFrom('numbers').selectAll().orderBy('number').execute()
    assert.deepEqual(numbers.map(row => row.number), ['101', '102'])
    assert.ok(numbers.every(row => row.inboundAgentId === row.outboundAgentId))
    const server = await db.selectFrom('servers').selectAll().executeTakeFirstOrThrow()
    assert.equal(secrets(env.KEK).decrypt(server.workspaceId, server.password), env.ARI_PASSWORD)
    const app = Fastify()
    dashboardAuth(app, db, env)
    app.get('/', req => ({ id: req.workspaceId }))
    t.after(() => app.close())
    const get = async (headers: Record<string, string>) => app.inject({ url: '/', headers })
    assert.equal((await get({})).statusCode, 401)
    assert.equal((await get(await login(env, 'other@ayerf.test'))).statusCode, 403)
    const tokens = await Promise.all([login(env), login(env)])
    const replies = await Promise.all(tokens.map(get))
    assert.deepEqual(replies.map(r => r.statusCode).sort(), [200, 403])
    assert.equal(replies.find(r => r.statusCode === 200)?.json().id, server.workspaceId)
    await migrate(db, env)
    assert.equal((await get(await login(env))).statusCode, 403)
  })
