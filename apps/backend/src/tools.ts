import { isDeepStrictEqual } from 'node:util'
import { sql } from 'kysely'
import { z } from 'zod'
import { HttpError } from './auth.js'
import { secrets, type Config } from './config.js'
import type { CallRow, DB, Inputs, Result, ToolRow } from './db.js'
import { notify } from './events.js'
import { invokeHttp } from './http-tools.js'
import type { Phone } from './telephony.js'

export function availableTools(db: DB, call: CallRow) {
  return db.selectFrom('tools').innerJoin('permissions', 'permissions.toolId', 'tools.id')
    .selectAll('tools').where('tools.workspaceId', '=', call.workspaceId)
    .where('permissions.agentId', '=', call.agentId)
}

function needsConfirmation(tool: ToolRow) {
  return tool.name === 'book_appointment' || tool.method === 'POST'
}

export function descriptor(tool: ToolRow) {
  const properties = tool.kind === 'http' ? {
    id: { type: 'string', description: 'Harf, rakam, kısa çizgi veya alt çizgi içeren işlem numarası.' },
  } : tool.name === 'transfer' ? {} : {
    time: { type: 'string', description: 'Türkiye saatiyle YYYY-MM-DDTHH:mm biçiminde gelecek tarih ve saat.' },
  }
  return {
    type: 'function', requires_confirmation: needsConfirmation(tool),
    function: {
      name: tool.name, description: tool.description,
      parameters: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false },
    },
  }
}

const appointment = z.strictObject({
  time: z.iso.datetime({ local: true, precision: -1 }).length(16),
})
const company = z.strictObject({ id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) })
export const invocation = z.object({
  operation_id: z.uuid(), name: z.string().max(48), arguments: z.unknown(), confirmed: z.boolean().default(false),
})

async function calendar(db: DB, call: CallRow, name: string, time: string): Promise<Result> {
  const { workspaceId, agentId } = call
  const future = Date.parse(time + ':00+03:00') > Date.now()
  if (name === 'check_availability') {
    const existing = await db.selectFrom('appointments').select('id').where('workspaceId', '=', workspaceId)
      .where('agentId', '=', agentId).where('time', '=', time).executeTakeFirst()
    return { status: 'ok', time, available: future && !existing }
  }
  const checked = await db.selectFrom('operations').select(['result', 'at'])
    .where('callId', '=', call.id).where('name', '=', 'check_availability').orderBy('at', 'desc').executeTakeFirst()
  if (!checked || checked.result.time !== time || checked.result.available !== true) return { status: 'check_required' }
  const consent = await db.selectFrom('reports').select('eventId').where('callId', '=', call.id)
    .where('role', '=', 'user').where('confirmed', '=', true).where('at', '>', checked.at).executeTakeFirst()
  if (!consent) return { status: 'confirmation_required' }
  const booked = future && await db.insertInto('appointments')
    .values({ callId: call.id, workspaceId, agentId, time, target: call.target })
    .onConflict(oc => oc.columns(['workspaceId', 'agentId', 'time']).doNothing()).returning('id').executeTakeFirst()
  return { status: booked ? 'booked' : 'unavailable', time }
}

type External = { tool: ToolRow; args: Inputs }
type Action = z.infer<typeof invocation>

// The caller holds the call row lock. Calendar writes and their results commit together.
export async function prepare(db: DB, call: CallRow, action: Action): Promise<Result | External> {
  const { operation_id: operationId, name } = action
  const tool = await availableTools(db, call).where('tools.name', '=', name).executeTakeFirst()
  if (!tool) throw new HttpError(403, 'Temsilci bu aracı kullanamaz.')
  const schema = tool.kind === 'http' ? company : name === 'transfer' ? z.strictObject({}) : appointment
  const args: Inputs = schema.parse(action.arguments)
  const previous = await db.selectFrom('operations').selectAll().where('callId', '=', call.id)
    .where('operationId', '=', operationId).executeTakeFirst()
  if (previous) {
    if (previous.name !== name || !isDeepStrictEqual(previous.arguments, args)) {
      throw new HttpError(409, 'İşlem kimliği farklı bir istek için kullanıldı.')
    }
    return previous.result
  }
  if (needsConfirmation(tool) && !action.confirmed) return { status: 'confirmation_required' }
  const result = args.time ? await calendar(db, call, name, args.time) : { status: 'pending' }
  await db.insertInto('operations').values({
    callId: call.id, operationId, name, arguments: args, result, at: sql`clock_timestamp()`,
  }).execute()
  await notify(db, call)
  if (result.status === 'pending') return { tool, args }
  return result
}

// No automatic retry after an ambiguous response. The worker can query the same operation ID.
export async function runExternal(db: DB, call: CallRow, phone: Phone, env: Config,
  epoch: number, operationId: string, external: External) {
  const { tool, args } = external
  let result: Result
  try {
    result = tool.name === 'transfer'
      ? await phone.transfer({ callId: call.id, workspaceId: call.workspaceId, epoch, operationId, target: '1002' })
      : await invokeHttp(env.TOOL_ORIGINS, secrets(env.KEK), tool, args.id!, operationId)
  } catch {
    result = { status: tool.method === 'GET' ? 'failed' : 'unknown' }
  }
  await db.updateTable('operations').set({ result }).where('callId', '=', call.id).where('operationId', '=', operationId).execute()
  await notify(db, call)
  return result
}
