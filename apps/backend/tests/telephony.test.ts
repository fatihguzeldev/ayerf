import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type Socket } from 'node:net'
import { test } from 'node:test'
import { telephony } from '../src/telephony.js'

test('a stalled HTTP/2 handshake cannot pin the next call to a retired pod', async t => {
  const sockets: Socket[] = []
  const server = createServer(socket => sockets.push(socket))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const phone = telephony({ TELEPHONY_ADDR: '127.0.0.1:' + address.port, SVC_VOICE_AGENT_KEY: 'test' })
  t.after(() => {
    phone.close()
    for (const socket of sockets) socket.destroy()
    server.close()
  })
  // Accept TCP but never send HTTP/2 settings. A deadline must not replay a command.
  await assert.rejects(phone.status(), { statusCode: 503 })
  assert.equal(sockets.length, 1)
  await assert.rejects(phone.status(), { statusCode: 503 })
  assert.equal(sockets.length, 2)
})
