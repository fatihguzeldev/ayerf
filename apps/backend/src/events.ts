import type { ServerResponse } from 'node:http'
import type { FastifyInstance } from 'fastify'
import { sql } from 'kysely'
import pg from 'pg'
import type { CallRow, DB } from './db.js'

export async function notify(db: DB, { workspaceId, id }: Pick<CallRow, 'workspaceId' | 'id'>) {
  const payload = JSON.stringify({ workspaceId, callId: id })
  await sql`select pg_notify('ayerf_calls', ${payload})`.execute(db)
}

export async function liveUpdates(app: FastifyInstance, connectionString: string) {
  const streams = new Map<ServerResponse, string>()
  const client = new pg.Client({ connectionString })
  client.on('notification', ({ payload }) => {
    if (!payload) return
    const { workspaceId, callId } = JSON.parse(payload)
    for (const [response, owner] of streams) {
      if (owner === workspaceId && !response.write('data: ' + JSON.stringify({ callId }) + '\n\n')) response.end()
    }
  })
  client.on('error', () => {
    // Restart this replica so new subscribers never attach to a dead listener.
    app.log.error('PostgreSQL notification connection lost')
    process.exitCode = 1
    void app.close()
  })
  await client.connect()
  await client.query('LISTEN ayerf_calls')
  app.addHook('preClose', async () => {
    for (const response of streams.keys()) response.end()
    await client.end()
  })
  app.get('/events', async (req, reply) => {
    reply.hijack()
    const output = reply.raw
    output.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' })
    output.write(': open\n\n')
    streams.set(output, req.workspaceId)
    const heartbeat = setInterval(() => output.write(': keepalive\n\n'), 15000)
    const expiry = setTimeout(() => output.end(), Math.min(req.expiresAt - Date.now(), 3600000))
    output.on('close', () => {
      clearInterval(heartbeat)
      clearTimeout(expiry)
      streams.delete(output)
    })
  })
}
