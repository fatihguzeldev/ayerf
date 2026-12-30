import { useState, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClientProvider, useQuery } from '@tanstack/react-query'
import { ArrowRight, Eye, EyeOff } from 'lucide-react'
import { api, cache, login, signOut, signedIn, subscribe } from './api'
import type { Workspace } from './types'
import '@fontsource-variable/inter/index.css'
import './style.css'

function Brand() {
  return <span className="brand">
    <svg width="36" height="36" viewBox="0 0 36 36" aria-hidden="true">
      <rect width="36" height="36" rx="11" fill="#007865"/>
      <path d="M8 16v5m5-10v14m5-18v22m5-17v12m5-9v5" fill="none" stroke="#eefff9" strokeWidth="2.9" strokeLinecap="round"/>
    </svg>ayerf
  </span>
}

function Login() {
  const [show, setShow] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  return <main className="login">
    <form onSubmit={async event => {
      event.preventDefault()
      const data = new FormData(event.currentTarget)
      setError('')
      setPending(true)
      try { await login(String(data.get('email')), String(data.get('password'))) }
      catch (e) { setError((e as Error).message) }
      finally { setPending(false) }
    }}>
      <Brand/>
      <h1>Oturum aç</h1>
      <p className="muted">Çağrı merkezine erişmek için giriş yap.</p>
      <label>E-posta<input type="email" autoComplete="username" name="email" defaultValue="admin@ayerf.test" required/></label>
      <label>Parola
        <span className="relative block">
          <input type={show ? 'text' : 'password'} name="password" autoComplete="current-password" required/>
          <button type="button" className="icon absolute right-1 top-1" aria-label={show ? 'Parolayı gizle' : 'Parolayı göster'} onClick={() => setShow(!show)}>
            {show ? <EyeOff/> : <Eye/>}
          </button>
        </span>
      </label>
      {error && <p role="alert">{error}</p>}
      <button disabled={pending} className="primary w-full">{pending ? 'Giriş yapılıyor…' : 'Giriş yap'} <ArrowRight/></button>
    </form>
  </main>
}

function WorkspaceView({data}: {data: Workspace}) {
  return <main><Brand/><h1>{data.workspace.name}</h1><button onClick={signOut}>Çıkış yap</button></main>
}

function App() {
  const active = useSyncExternalStore(subscribe, signedIn)
  const ws = useQuery({ queryKey: ['workspace'], queryFn: () => api<Workspace>('/workspace'), enabled: active })
  if (!active) return <Login/>
  if (!ws.data) return <main className="login"><div><Brand/>
    {ws.error ? <><p role="alert">{ws.error.message}</p><button onClick={() => ws.refetch()}>Tekrar dene</button> · <button onClick={signOut}>Çıkış yap</button></> : <p>Çalışma alanı açılıyor…</p>}
  </div></main>
  return <WorkspaceView data={ws.data}/>
}

createRoot(document.getElementById('root')!).render(<QueryClientProvider client={cache}><App/></QueryClientProvider>)
