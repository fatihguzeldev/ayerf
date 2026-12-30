import type { FastifyInstance } from 'fastify'
import { sql } from 'kysely'
import type { Config } from './config.js'
import type { DB } from './db.js'
import type { Storage } from './storage.js'
import type { Phone } from './telephony.js'

async function ready(url: string) {
  try {
    const response = await fetch(new URL('/readyz', url), { signal: AbortSignal.timeout(1800), redirect: 'error' })
    await response.body?.cancel()
    return response.ok
  } catch {
    return false
  }
}

export function statusRoute(app: FastifyInstance, env: Config, phone: Phone, audio: Storage) {
  app.get('/status', async () => {
    const [status, media, stt, llm, tts, storage] = await Promise.all([
      phone.status().catch(() => null), ready(env.PIPECAT_BASE_URL),
      ready(env.STT_URL), ready(env.LLM_URL), ready(env.TTS_URL), audio.ready(),
    ])
    const workers = status?.readyWorkers ?? 0
    return {
      telephony: status !== null, asterisk: status?.connected ?? false, voice: media && workers > 0,
      stt, llm, tts, storage, workers, capacity: status?.capacity ?? 0, active: status?.active ?? 0,
      reserved: status?.reserved ?? 0, queued: status?.queued ?? 0, callbacks: status?.callbacks ?? 0,
    }
  })
}

export function probes(app: FastifyInstance, db: DB) {
  app.get('/healthz', async () => ({ ok: true }))
  app.get('/readyz', async () => {
    await sql`select 1`.execute(db)
    return { ok: true }
  })
  app.get('/metrics', async (_, reply) => {
    const { rows } = await sql<{ direction: string; status: string; calls: string }>`
      select direction, status, count(*) as calls from calls group by direction, status
    `.execute(db)
    const metrics = rows.map(({ direction, status, calls }) =>
      `ayerf_calls{direction="${direction}",status="${status}"} ${calls}`)
    metrics.push('ayerf_backend_up 1')
    return reply.type('text/plain; version=0.0.4').send(metrics.join('\n') + '\n')
  })
}
