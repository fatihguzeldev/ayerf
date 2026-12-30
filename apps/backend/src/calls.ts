import type { FastifyInstance } from 'fastify'
import { sql } from 'kysely'
import { z } from 'zod'
import { HttpError, serviceAuth } from './auth.js'
import type { Config } from './config.js'
import type { CallRow, DB, Track } from './db.js'
import { notify } from './events.js'
import type { Storage } from './storage.js'
import type { Phone } from './telephony.js'
import { extension } from './workspace.js'

export const callParams = z.object({ id: z.uuid() })
const recordingParams = callParams.extend({ track: z.enum(['caller', 'agent']) })
const outbound = callParams.extend({ number: extension, target: z.literal('1001') })
const registration = z.object({
  call_id: z.uuid(), number: extension, target: extension, direction: z.enum(['inbound', 'outbound']),
  parent_id: z.uuid().nullish(),
})
const terminal = ['completed', 'busy', 'no_answer', 'failed', 'abandoned', 'cancelled', 'callback_requested'] as const
const eventSchema = z.object({
  event_id: z.uuid(), sequence: z.int().positive(), at: z.iso.datetime({ offset: true }).transform(v => new Date(v)),
  status: z.enum(['requested', 'ringing', 'answered', 'queued', 'reserved', 'connected', 'recovering', 'callback_offered',
    'transferring', 'transferred', 'transfer_failed', ...terminal]),
  epoch: z.int().nonnegative().default(0), worker_id: z.string().max(128).nullish(),
  detail: z.string().max(1024).nullish(),
})

export async function requireCall(db: DB, id: string, workspaceId?: string) {
  let query = db.selectFrom('calls').selectAll().where('id', '=', id)
  if (workspaceId) query = query.where('workspaceId', '=', workspaceId)
  const call = await query.executeTakeFirst()
  if (!call) throw new HttpError(404, 'Görüşme bulunamadı.')
  return call
}

async function register(db: DB, request: z.infer<typeof registration>, owner?: string) {
  const { call_id: id, number, target, direction, parent_id: parentId } = request
  const agentColumn = direction === 'inbound' ? 'numbers.inboundAgentId' : 'numbers.outboundAgentId'
  const line = await db.selectFrom('numbers').innerJoin('agents', 'agents.id', agentColumn)
    .select(['numbers.workspaceId', 'agents.id as agentId', 'agents.name as agentName'])
    .where('numbers.number', '=', number).executeTakeFirst()
  if (!line || (owner && line.workspaceId !== owner)) throw new HttpError(404, 'Numara bulunamadı.')
  if (parentId) {
    const parent = await requireCall(db, parentId, line.workspaceId)
    if (direction !== 'outbound' || parent.parentId !== null || parent.number !== number ||
        target !== parent.target || target !== '1001') throw new HttpError(400, 'Geçersiz geri arama.')
  } else if (!owner && direction !== 'inbound') {
    throw new HttpError(400, 'Geri arama için ilk çağrı gerekli.')
  }
  const created = await db.insertInto('calls')
    .values({ ...line, id, number, target, direction, parentId: parentId ?? null })
    .onConflict(oc => oc.column('id').doNothing()).returningAll().executeTakeFirst()
  if (created) {
    await notify(db, created)
    return { call: created, created: true }
  }
  const call = await requireCall(db, id, line.workspaceId)
  if (call.number !== number || call.target !== target || call.direction !== direction ||
      call.parentId !== (parentId ?? null)) throw new HttpError(409, 'Çağrı kimliği zaten kullanılıyor.')
  return { call, created: false }
}

async function recordEvent(db: DB, callId: string, event: z.infer<typeof eventSchema>) {
  const { status, sequence, epoch, at } = event
  await db.transaction().execute(async tx => {
    const call = await tx.selectFrom('calls').selectAll().where('id', '=', callId).forUpdate().executeTakeFirst()
    if (!call) throw new HttpError(404, 'Görüşme bulunamadı.')
    const inserted = await tx.insertInto('events').values({
      callId, status, sequence, at, epoch, eventId: event.event_id,
      detail: event.detail || null, workerId: event.worker_id || null,
    }).onConflict(oc => oc.doNothing()).returning('eventId').executeTakeFirst()
    if (!inserted) return
    // Older deliveries can fill in timing gaps, but cannot roll the call back.
    const next = { ...call }
    // A failed Dial RPC at sequence zero can be a lost acknowledgment.
    if (sequence > call.sequence && (!call.endedAt || call.sequence === 0)) {
      next.status = status
      next.sequence = sequence
      next.endedAt = terminal.some(s => s === status) ? at : null
    }
    if (epoch >= call.epoch && event.worker_id) {
      next.epoch = epoch
      next.workerId = event.worker_id
    }
    if (['answered', 'connected', 'queued'].includes(status) && (!call.answeredAt || at < call.answeredAt)) {
      next.answeredAt = at
    }
    if (status === 'connected' && (!call.connectedAt || at < call.connectedAt)) next.connectedAt = at
    await tx.updateTable('calls').set({
      status: next.status, sequence: next.sequence, epoch: next.epoch, workerId: next.workerId,
      answeredAt: next.answeredAt, connectedAt: next.connectedAt, endedAt: next.endedAt,
    }).where('id', '=', callId).execute()
    await notify(tx, call)
  })
}

export function internalCalls(app: FastifyInstance, db: DB, env: Config, audio: Storage) {
  const onRequest = serviceAuth(env.SVC_VOICE_AGENT_KEY)
  app.post('/internal/calls', { onRequest }, async req => {
    const { call } = await register(db, registration.parse(req.body))
    return { workspace_id: call.workspaceId, agent_id: call.agentId }
  })
  app.post('/internal/calls/:id/events', { onRequest }, async req => {
    await recordEvent(db, callParams.parse(req.params).id, eventSchema.parse(req.body))
    return { ok: true }
  })
  app.addContentTypeParser('audio/wav', { parseAs: 'buffer' }, (_req, body, done) => done(null, body))
  app.put('/internal/calls/:id/recordings/:track', { onRequest, bodyLimit: 64 * 1024 * 1024 }, async req => {
    const { id, track } = recordingParams.parse(req.params)
    const call = await requireCall(db, id)
    const body = req.body
    if (!Buffer.isBuffer(body) || body.length <= 44 || body.toString('ascii', 0, 4) !== 'RIFF' ||
        body.toString('ascii', 8, 12) !== 'WAVE') throw new HttpError(400, 'Geçersiz ses dosyası.')
    await audio.put(call.workspaceId, call.id, track, body)
    await db.insertInto('recordings').values({ callId: id, track }).onConflict(oc => oc.doNothing()).execute()
    await notify(db, call)
    return { ok: true }
  })
}

function summary({ workspaceId: _, sequence: __, ...call }: CallRow & { recordings: Track[] }) {
  const duration = call.answeredAt
    ? Math.max(0, Math.floor(((call.endedAt?.getTime() ?? Date.now()) - call.answeredAt.getTime()) / 1000)) : 0
  return { ...call, duration }
}

function calls(db: DB, owner: string) {
  return db.selectFrom('calls').where('workspaceId', '=', owner).selectAll().select(
    sql<Track[]>`array(select track from recordings where call_id = calls.id order by track desc)`.as('recordings'))
}

export function transcripts(db: DB, id: string) {
  return db.selectFrom('reports').where('callId', '=', id).where('type', '=', 'transcript')
    .select(['role', 'text', 'confirmed', 'at', 'epoch']).orderBy('at').execute()
}

async function claimRetry(db: DB, call: CallRow) {
  if (call.sequence !== 0 || call.status !== 'failed' || !call.endedAt) return false
  // Only one replica may retry this failed attempt. Telephony deduplicates by call ID.
  const claimed = await db.updateTable('calls').set({ status: 'requested', endedAt: null })
    .where('id', '=', call.id).where('sequence', '=', 0).where('status', '=', 'failed')
    .where('endedAt', '=', call.endedAt).returning('id').executeTakeFirst()
  return Boolean(claimed)
}

export function callRoutes(app: FastifyInstance, db: DB, phone: Phone, audio: Storage) {
  app.get('/calls', async req => (await calls(db, req.workspaceId).orderBy('startedAt', 'desc').limit(200).execute()).map(summary))
  app.get('/calls/:id', async req => {
    const { id } = callParams.parse(req.params)
    const call = await calls(db, req.workspaceId).where('id', '=', id).executeTakeFirst()
    if (!call) throw new HttpError(404, 'Görüşme bulunamadı.')
    const [transcript, events, operations, callback] = await Promise.all([
      transcripts(db, id),
      db.selectFrom('events').select(['status', 'epoch', 'workerId', 'at', 'detail'])
        .where('callId', '=', id).orderBy('sequence').execute(),
      db.selectFrom('operations').select(['name', 'result', 'at']).where('callId', '=', id).orderBy('at').execute(),
      db.selectFrom('calls').select('id').where('workspaceId', '=', req.workspaceId)
        .where('parentId', '=', id).executeTakeFirst(),
    ])
    return { ...summary(call), transcript, events, operations, callbackId: callback?.id ?? null }
  })
  app.get('/calls/:id/recordings/:track', async (req, reply) => {
    const { id, track } = recordingParams.parse(req.params)
    const recording = await db.selectFrom('recordings').innerJoin('calls', 'calls.id', 'recordings.callId')
      .select('track').where('calls.workspaceId', '=', req.workspaceId).where('callId', '=', id)
      .where('track', '=', track).executeTakeFirst()
    if (!recording) throw new HttpError(404, 'Ses kaydı bulunamadı.')
    const body = await audio.get(req.workspaceId, id, track)
    return reply.type('audio/wav').header('Cache-Control', 'private, no-store').send(body)
  })
  app.post('/calls', async req => {
    const { id, number, target } = outbound.parse(req.body)
    const { workspaceId } = req
    const { created, call } = await register(db, { call_id: id, number, target, direction: 'outbound' }, workspaceId)
    if (created || await claimRetry(db, call)) {
      try {
        const { status } = await phone.dial({ callId: id, workspaceId, number, target })
        if (status) await db.updateTable('calls').set({ status }).where('id', '=', id).where('sequence', '=', 0).execute()
      } catch (error) {
        if (error instanceof HttpError) {
          await db.updateTable('calls').set({ status: 'failed', endedAt: new Date() })
            .where('id', '=', id).where('sequence', '=', 0).execute()
        }
        throw error
      } finally {
        await notify(db, { workspaceId, id })
      }
    }
    return summary(await calls(db, workspaceId).where('id', '=', id).executeTakeFirstOrThrow())
  })
  app.post('/calls/:id/hangup', async req => {
    const call = await requireCall(db, callParams.parse(req.params).id, req.workspaceId)
    if (!call.endedAt) await phone.hangup({ callId: call.id, workspaceId: req.workspaceId })
    return { ok: true }
  })
}
