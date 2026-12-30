import { QueryClient } from '@tanstack/react-query'

export const cache = new QueryClient({
  defaultOptions: { queries: { retry: 1, staleTime: 1500 } },
})
type Session = { access_token: string; refresh_token: string; expires_at: number }
const sessionKey = 'ayerf-session'
let current: Session | null = JSON.parse(sessionStorage.getItem(sessionKey) ?? 'null')
let refreshing: Promise<void> | undefined
const changes = new EventTarget()
export function subscribe(fn: () => void) {
  changes.addEventListener('change', fn)
  return () => changes.removeEventListener('change', fn)
}
export const signedIn = () => !!current

function save(session: Session | null) {
  current = session
  if (session) sessionStorage.setItem(sessionKey, JSON.stringify(session))
  else {
    sessionStorage.removeItem(sessionKey)
    cache.clear()
  }
  changes.dispatchEvent(new Event('change'))
}

export async function login(email: string, password: string) {
  const res = await token('password', { email, password })
  save(res)
}
async function token(grant: string, body: object): Promise<Session> {
  const response = await fetch('/auth/token?grant_type=' + grant, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  if (!response.ok) throw Error(response.status < 500
    ? 'E-posta veya parola hatalı.' : 'Oturum servisine ulaşılamadı.')
  return response.json()
}

export function signOut() {
  const session = current
  save(null)
  if (session) void fetch('/auth/logout', {
    method: 'POST', headers: { Authorization: 'Bearer ' + session.access_token },
  }).catch(() => {})
}
async function renew(session: Session) {
  try {
    const fresh = await token('refresh_token', { refresh_token: session.refresh_token })
    if (current === session) save(fresh)
  } catch {
    if (current === session) save(null)
  } finally {
    refreshing = undefined
  }
}
export async function request(path: string, init: RequestInit = {}) {
  if (current && current.expires_at * 1000 < Date.now() + 30000) {
    refreshing ??= renew(current)
    await refreshing
  }
  if (!current) throw Error('Oturum süresi doldu.')
  const session = current
  const response = await fetch('/api' + path, {
    ...init,
    headers: { Authorization: 'Bearer ' + session.access_token, ...init.headers },
  })
  if (response.status === 401 && session === current) save(null)
  if (!response.ok) {
    const problem = await response.json().catch(() => ({}))
    throw Error(problem.error || 'Sunucuya ulaşılamadı.')
  }
  return response
}
export async function api<T>(path: string, method = 'GET', data?: object): Promise<T> {
  const response = await request(path, {
    method, ...(data && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }),
  })
  return response.json()
}

export function watchCalls() {
  const stop = new AbortController()
  let retry: number, flush: number | undefined
  const invalidate = () => {
    flush = undefined
    void cache.invalidateQueries({ queryKey: ['calls'] })
    void cache.invalidateQueries({ queryKey: ['status'] })
  }
  async function stream() {
    try {
      const response = await request('/events', { signal: stop.signal })
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
      let buffer = ''
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        const rows = (buffer + value).split('\n')
        buffer = rows.pop()!
        if (rows.some(row => row.startsWith('data:'))) flush ??= window.setTimeout(invalidate, 200)
      }
    } catch { /* The list also polls during a reconnect. */ }
    if (!stop.signal.aborted) retry = window.setTimeout(stream, 3000)
  }
  void stream()
  return () => {
    stop.abort()
    clearTimeout(retry)
    clearTimeout(flush)
  }
}
