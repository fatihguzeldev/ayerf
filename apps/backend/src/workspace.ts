import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { HttpError, serviceAuth } from './auth.js'
import { secrets, type Config } from './config.js'
import type { DB, ServerRow, ToolRow } from './db.js'
import { customTool, destination } from './http-tools.js'
import type { Phone } from './telephony.js'

const idParam = z.object({ id: z.uuid() })
const name = z.string().trim().min(1).max(80)
const agentProfile = z.object({
  name, instructions: z.string().trim().min(1).max(8000), greeting: z.string().trim().min(1).max(500),
  toolIds: z.array(z.uuid()).max(32).transform(ids => [...new Set(ids)]),
})
export const extension = z.string().regex(/^\+?\d{1,15}$/).transform(n => n.replace(/^\+/, ''))
const mapping = z.object({ inboundAgentId: z.uuid(), outboundAgentId: z.uuid() })
const identifier = name.regex(/^[a-zA-Z0-9._-]+$/)
const settings = z.object({
  ariUrl: z.url(), ariUser: identifier, stasisApp: identifier, wsConnectionId: identifier,
  ariPassword: z.string().min(1).max(512).optional(),
})

function publicTool({ token, workspaceId: _, ...fields }: ToolRow) {
  return { ...fields, hasToken: Boolean(token) }
}

function publicServer({ password, workspaceId: _, ...fields }: ServerRow) {
  return { ...fields, hasPassword: Boolean(password) }
}

export function internalSettings(app: FastifyInstance, db: DB, env: Config) {
  app.get('/internal/server', { onRequest: serviceAuth(env.SVC_VOICE_AGENT_KEY) }, async () => {
    const config = await db.selectFrom('servers')
      .innerJoin('workspaces', 'workspaces.id', 'servers.workspaceId')
      .where('workspaces.demo', '=', true).selectAll('servers').executeTakeFirstOrThrow()
    return {
      ari_url: config.ariUrl, ari_user: config.ariUser, stasis_app: config.stasisApp,
      ws_connection_id: config.wsConnectionId, ari_password: secrets(env.KEK).decrypt(config.workspaceId, config.password),
    }
  })
  app.get('/demo/shipments/:id', async req => {
    const { id } = z.object({ id: z.string() }).parse(req.params)
    if (id === '12345') return { status: 'Gönderi dağıtıma çıktı.' }
    if (id === '67890') return { status: 'Gönderi teslim edildi.' }
    throw new HttpError(404, 'Gönderi bulunamadı.')
  })
}

export function workspaceRoutes(app: FastifyInstance, db: DB, env: Config, phone: Phone) {
  const vault = secrets(env.KEK)
  app.get('/workspace', async ({ workspaceId, email }) => {
    const [workspace, server, agents, grants, numbers, tools, appointments] = await Promise.all([
      db.selectFrom('workspaces').select(['id', 'name']).where('id', '=', workspaceId).executeTakeFirstOrThrow(),
      db.selectFrom('servers').selectAll().where('workspaceId', '=', workspaceId).executeTakeFirst(),
      db.selectFrom('agents').select(['id', 'name', 'greeting', 'instructions', 'language'])
        .where('workspaceId', '=', workspaceId).orderBy('name').execute(),
      db.selectFrom('permissions').selectAll().where('workspaceId', '=', workspaceId).execute(),
      db.selectFrom('numbers').select(['number', 'inboundAgentId', 'outboundAgentId'])
        .where('workspaceId', '=', workspaceId).orderBy('number').execute(),
      db.selectFrom('tools').selectAll().where('workspaceId', '=', workspaceId).orderBy('name').execute(),
      db.selectFrom('appointments').select(['id', 'agentId', 'target', 'time', 'callId'])
        .where('workspaceId', '=', workspaceId).orderBy('time', 'desc').limit(100).execute(),
    ])
    return {
      workspace, email, numbers, appointments, server: server && publicServer(server),
      tools: tools.map(publicTool), toolOrigins: env.TOOL_ORIGINS,
      agents: agents.map(agent => ({
        ...agent, toolIds: grants.filter(x => x.agentId === agent.id).map(x => x.toolId),
      })),
    }
  })

  const saveAgent = async (req: FastifyRequest) => {
    const { workspaceId } = req
    const { toolIds, ...profile } = agentProfile.parse(req.body)
    const create = req.method === 'POST'
    const id = create ? randomUUID() : idParam.parse(req.params).id
    return db.transaction().execute(async tx => {
      if (create) {
        await tx.insertInto('agents').values({ workspaceId, id, ...profile }).execute()
      } else {
        const change = await tx.updateTable('agents').set(profile)
          .where('id', '=', id).where('workspaceId', '=', workspaceId).executeTakeFirst()
        if (!change.numUpdatedRows) throw new HttpError(404, 'Temsilci bulunamadı.')
        await tx.deleteFrom('permissions').where('agentId', '=', id).execute()
      }
      if (toolIds.length) await tx.insertInto('permissions')
        .values(toolIds.map(toolId => ({ workspaceId, agentId: id, toolId }))).execute()
      return { ...profile, id, toolIds, language: 'tr-TR' }
    })
  }
  app.post('/agents', saveAgent)
  app.put('/agents/:id', saveAgent)

  app.put('/numbers/:number', async req => {
    const { workspaceId } = req
    const { number } = z.object({ number: extension }).parse(req.params)
    const fields = mapping.parse(req.body)
    const changed = await db.insertInto('numbers').values({ workspaceId, number, ...fields })
      .onConflict(oc => oc.column('number').doUpdateSet(fields).where('numbers.workspaceId', '=', workspaceId))
      .returning('number').executeTakeFirst()
    if (!changed) throw new HttpError(409, 'Bu numara kullanılıyor.')
    return { ...fields, number }
  })

  const saveTool = async (req: FastifyRequest) => {
    const { workspaceId } = req
    const { token, ...fields } = customTool.parse(req.body)
    destination(env.TOOL_ORIGINS, fields)
    const create = req.method === 'POST'
    const id = create ? randomUUID() : idParam.parse(req.params).id
    return db.transaction().execute(async tx => {
      const encrypted = token ? vault.encrypt(id, token) : null
      if (create) {
        return publicTool(await tx.insertInto('tools')
          .values({ ...fields, workspaceId, id, kind: 'http', token: encrypted })
          .returningAll().executeTakeFirstOrThrow())
      }
      const old = await tx.selectFrom('tools').selectAll().where('id', '=', id)
        .where('workspaceId', '=', workspaceId).where('kind', '=', 'http').forUpdate().executeTakeFirst()
      if (!old) throw new HttpError(404, 'Düzenlenebilir araç bulunamadı.')
      if (old.token && old.url !== fields.url && token === undefined) {
        throw new HttpError(400, 'API adresini değiştirirken anahtarı tekrar girin veya temizleyin.')
      }
      return publicTool(await tx.updateTable('tools').where('id', '=', id)
        .set({ ...fields, token: token === undefined ? old.token : encrypted })
        .returningAll().executeTakeFirstOrThrow())
    })
  }
  app.post('/tools', saveTool)
  app.put('/tools/:id', saveTool)

  app.put('/server', async req => {
    const { workspaceId } = req
    const { ariPassword, ...fields } = settings.parse(req.body)
    if (fields.ariUrl !== env.ARI_URL) throw new HttpError(400, 'ARI adresi kurulumdaki adresle eşleşmelidir.')
    return db.transaction().execute(async tx => {
      const current = await tx.selectFrom('servers').selectAll().where('workspaceId', '=', workspaceId)
        .forUpdate().executeTakeFirst()
      if (!current) throw new HttpError(404, 'Santral bulunamadı.')
      const password = ariPassword ? vault.encrypt(workspaceId, ariPassword) : current.password
      await phone.configure({ ...fields, ariPassword: vault.decrypt(workspaceId, password) })
      return publicServer(await tx.updateTable('servers').where('workspaceId', '=', workspaceId)
        .set({ ...fields, password }).returningAll().executeTakeFirstOrThrow())
    })
  })
}
