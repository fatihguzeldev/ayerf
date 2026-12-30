import Fastify, { LogController } from 'fastify'
import { ZodError } from 'zod'
import { HttpError, dashboardAuth } from './auth.js'
import { callRoutes, internalCalls } from './calls.js'
import type { Config } from './config.js'
import type { DB } from './db.js'
import { liveUpdates } from './events.js'
import { probes, statusRoute } from './status.js'
import type { Storage } from './storage.js'
import type { Phone } from './telephony.js'
import { voiceRoutes } from './voice.js'
import { internalSettings, workspaceRoutes } from './workspace.js'

export function createApp(env: Config, db: DB, phone: Phone, audio: Storage, logger = false) {
  const app = Fastify({ logger, logController: new LogController({ disableRequestLogging: true }), bodyLimit: 64 * 1024 })
  app.setErrorHandler((error: Error & { code?: string; statusCode?: number }, req, reply) => {
    if (error instanceof HttpError) return reply.code(error.statusCode).send({ error: error.message })
    if (error instanceof ZodError || error.code === '23503' || (error.statusCode && error.statusCode < 500)) {
      return reply.code(400).send({ error: 'İstek alanlarını ve izinleri kontrol edin.' })
    }
    if (error.code === '23505') return reply.code(409).send({ error: 'Bu kayıt zaten var.' })
    req.log.error({ route: req.routeOptions.url, name: error.name, code: error.code }, 'request failed')
    return reply.code(500).send({ error: 'İşlem tamamlanamadı.' })
  })
  probes(app, db)
  internalSettings(app, db, env)
  internalCalls(app, db, env, audio)
  voiceRoutes(app, db, env, phone)
  app.register(async api => {
    dashboardAuth(api, db, env)
    statusRoute(api, env, phone, audio)
    workspaceRoutes(api, db, env, phone)
    callRoutes(api, db, phone, audio)
    await liveUpdates(api, env.DATABASE_URL)
  }, { prefix: '/api' })
  return app
}
