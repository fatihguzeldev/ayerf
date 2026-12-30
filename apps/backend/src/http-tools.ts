import { z } from 'zod'
import { HttpError } from './auth.js'
import type { Vault } from './config.js'
import type { Result, ToolRow } from './db.js'

export const customTool = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_]{0,47}$/),
  description: z.string().trim().min(1).max(500),
  method: z.enum(['GET', 'POST']),
  url: z.url().max(1024),
  resultField: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/),
  token: z.string().max(2048).regex(/^[!-~]*$/).optional(),
})

type Endpoint = Pick<z.infer<typeof customTool>, 'url' | 'method'>

export function destination(origins: string[], { url, method }: Endpoint, id = 'sample') {
  const parsed = new URL(url)
  const path = url.slice(parsed.origin.length)
  const validPath = method === 'GET'
    ? /^\/(?:[a-zA-Z0-9_-]+\/)*\{id\}(?:\/[a-zA-Z0-9_-]+)*$/.test(path)
    : /^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(path)
  if (!origins.includes(parsed.origin) || !url.startsWith(parsed.origin + '/') ||
      !['http:', 'https:'].includes(parsed.protocol) || !validPath ||
      (parsed.origin === 'http://backend:3000' && path !== '/demo/shipments/{id}')) {
    throw new HttpError(400, 'İzin verilen bir API adresi girin. GET adresinde {id} alanı bulunmalıdır.')
  }
  return url.replace('{id}', encodeURIComponent(id))
}

async function readField(response: Response, field: string) {
  if (!response.ok || !response.body || !response.headers.get('content-type')?.includes('application/json')) {
    await response.body?.cancel()
    throw new Error('invalid tool response')
  }
  let bytes = 0
  const chunks: Uint8Array[] = []
  for await (const chunk of response.body) {
    bytes += chunk.length
    if (bytes > 65536) throw new Error('tool response too large')
    chunks.push(chunk)
  }
  const data = JSON.parse(Buffer.concat(chunks).toString())
  if (!data || !Object.hasOwn(data, field)) throw new Error('missing field')
  return z.union([z.string().max(500), z.number(), z.boolean()]).parse(data[field])
}

export async function invokeHttp(origins: string[], vault: Vault, tool: ToolRow, id: string, operationId: string): Promise<Result> {
  if (!tool.url || !tool.method || !tool.resultField) throw new Error('invalid tool')
  const url = destination(origins, { method: tool.method, url: tool.url }, id)
  const headers = new Headers({ accept: 'application/json', 'idempotency-key': operationId })
  const token = tool.token && vault.decrypt(tool.id, tool.token)
  if (token) headers.set('authorization', 'Bearer ' + token)
  if (tool.method === 'POST') headers.set('content-type', 'application/json')
  const response = await fetch(url, {
    method: tool.method, headers, redirect: 'error', signal: AbortSignal.timeout(4000),
    body: tool.method === 'POST' ? JSON.stringify({ id }) : undefined,
  })
  const value = String(await readField(response, tool.resultField))
  if (token && value.includes(token)) throw new Error('credential in tool result')
  return { status: 'ok', value }
}
