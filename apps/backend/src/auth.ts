import { timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { jwtVerify } from 'jose'
import { z } from 'zod'
import type { Config } from './config.js'
import type { DB } from './db.js'

export class HttpError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message)
  }
}

export function serviceAuth(secret: string) {
  const expected = Buffer.from(`Bearer ${secret}`)
  return async (request: FastifyRequest) => {
    const received = Buffer.from(request.headers.authorization ?? '')
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
      throw new HttpError(401, 'Geçersiz servis anahtarı.')
    }
  }
}

declare module 'fastify' {
  interface FastifyRequest {
    workspaceId: string
    email: string
    expiresAt: number
  }
}

const claims = z.object({
  sub: z.uuid(), email: z.email().toLowerCase(), role: z.literal('authenticated'), exp: z.number().int(),
})

export function dashboardAuth(app: FastifyInstance, db: DB, env: Config) {
  const key = Buffer.from(env.GOTRUE_JWT_SECRET)
  app.decorateRequest('workspaceId', '')
  app.decorateRequest('email', '')
  app.decorateRequest('expiresAt', 0)
  app.addHook('onRequest', async request => {
    const token = request.headers.authorization?.match(/^Bearer (\S+)$/)?.[1]
    const session = token && await jwtVerify(token, key, { algorithms: ['HS256'], audience: 'authenticated' })
      .then(({ payload }) => claims.safeParse(payload)).catch(() => null)
    if (!session || !session.success) throw new HttpError(401, 'Lütfen yeniden oturum açın.')
    const { sub, email, exp } = session.data
    const owned = () => db.selectFrom('workspaces').select('id').where('owner', '=', sub).executeTakeFirst()
    let workspace = await owned()
    if (!workspace && email === env.DEMO_EMAIL) {
      await db.updateTable('workspaces').set({ owner: sub })
        .where('demo', '=', true).where('owner', 'is', null).execute()
      workspace = await owned()
    }
    if (!workspace) throw new HttpError(403, 'Bu hesaba ait çalışma alanı bulunamadı.')
    request.workspaceId = workspace.id
    request.email = email
    request.expiresAt = exp * 1000
  })
}
