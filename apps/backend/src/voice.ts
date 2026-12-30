import type { FastifyInstance } from 'fastify'
import { sql } from 'kysely'
import { z } from 'zod'
import { HttpError, serviceAuth } from './auth.js'
import { callParams, transcripts } from './calls.js'
import type { Config } from './config.js'
import type { CallRow, DB } from './db.js'
import { notify } from './events.js'
import type { Phone } from './telephony.js'
import { availableTools, descriptor, invocation, prepare, runExternal } from './tools.js'

const identity = z.object({ worker_id: z.string().min(1).max(128), epoch: z.coerce.number().int().positive() })
const webhook = identity.extend({
  event_id: z.uuid(), metrics: z.record(z.string().regex(/^[a-z0-9_]{1,64}$/), z.number().finite()).optional(),
}).and(z.discriminatedUnion('type', [
  z.object({ type: z.literal('end') }),
  z.object({
    type: z.literal('transcript'), role: z.enum(['user', 'assistant']),
    text: z.string().min(1).max(16000), confirmed: z.boolean(),
  }),
]))

async function assigned(db: DB, phone: Phone, callId: string, input: unknown, allowFinal = false) {
  const { epoch, worker_id: workerId } = identity.parse(input)
  const call = await db.selectFrom('calls').selectAll().where('id', '=', callId).forUpdate().executeTakeFirst()
  if (!call) throw new HttpError(404, 'Görüşme bulunamadı.')
  // Telephony owns reservations. Its event outbox can lag behind the active assignment.
  if (call.epoch > epoch || (!allowFinal && call.endedAt && call.sequence > 0) ||
      !(await phone.validate({ callId, epoch, workerId, allowFinal })).valid) {
    throw new HttpError(409, 'Bu görev artık geçerli değil.')
  }
  return call
}

async function configuration(db: DB, call: CallRow) {
  const profile = await db.selectFrom('agents').select(['name', 'instructions', 'greeting', 'language'])
    .where('workspaceId', '=', call.workspaceId).where('id', '=', call.agentId).executeTakeFirstOrThrow()
  const tools = await availableTools(db, call).orderBy('name').execute()
  const transcript = await transcripts(db, call.id)
  const operations = (await db.selectFrom('operations').select(['operationId', 'name', 'arguments', 'result'])
    .where('callId', '=', call.id).orderBy('at').execute()).map(({ operationId, ...fields }) => ({
      operation_id: operationId, ...fields,
    }))
  const reminder = call.direction === 'outbound' && !call.parentId && tools.some(t => t.name === 'check_availability')
    ? await db.selectFrom('appointments').select('time')
      .where('workspaceId', '=', call.workspaceId).where('agentId', '=', call.agentId)
      .where('target', '=', call.target).where('time', '>', sql<string>`to_char(now() at time zone 'Europe/Istanbul','YYYY-MM-DD"T"HH24:MI')`)
      .orderBy('time').executeTakeFirst()
    : null
  return {
    agent_id: call.agentId, ...profile, number: call.number, target: call.target, direction: call.direction,
    tools: tools.map(descriptor), transcript, operations, appointment: reminder?.time ?? null,
  }
}

export function voiceRoutes(app: FastifyInstance, db: DB, env: Config, phone: Phone) {
  const onRequest = serviceAuth(env.SVC_VOICE_AGENT_KEY)
  app.get('/internal/calls/:id/config', { onRequest }, async req => {
    const { id } = callParams.parse(req.params)
    return db.transaction().execute(async tx => configuration(tx, await assigned(tx, phone, id, req.query)))
  })

  app.post('/internal/calls/:id/webhook', { onRequest: serviceAuth(env.WEBHOOK_SECRET) }, async req => {
    const { id: callId } = callParams.parse(req.params)
    const data = webhook.parse(req.body)
    await db.transaction().execute(async tx => {
      const call = await assigned(tx, phone, callId, data, data.type === 'end')
      const row = {
        callId, eventId: data.event_id, epoch: data.epoch, type: data.type, metrics: data.metrics ?? null,
        at: sql<Date>`clock_timestamp()`,
      }
      if (data.type === 'end') {
        await tx.insertInto('reports').values({ ...row, confirmed: true }).onConflict(oc => oc.doNothing()).execute()
      } else {
        const { text, role, confirmed } = data
        await tx.insertInto('reports').values({ ...row, text, role, confirmed })
          .onConflict(oc => oc.columns(['callId', 'eventId']).doUpdateSet({ confirmed, metrics: row.metrics })
            .where('reports.confirmed', '=', false).where('reports.epoch', '=', row.epoch)
            .where('reports.role', '=', role).where('reports.text', '=', text)).execute()
      }
      await notify(tx, call)
    })
    return { ok: true }
  })

  app.post('/internal/calls/:id/tools', { onRequest }, async req => {
    const { id } = callParams.parse(req.params)
    const args = invocation.extend(identity.shape).parse(req.body)
    const { call, action } = await db.transaction().execute(async tx => {
      const call = await assigned(tx, phone, id, args)
      return { call, action: await prepare(tx, call, args) }
    })
    const result = 'status' in action ? action : await runExternal(db, call, phone, env, args.epoch, args.operation_id, action)
    return { result }
  })
}
