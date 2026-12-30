import { useState, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClientProvider, useQuery } from '@tanstack/react-query'
import { ArrowRight, Eye, EyeOff, PhoneCall, CalendarDays, Headset, Hash, Blocks, Activity, X, Building2, ChevronRight, LogOut, Menu, Phone, Plus } from 'lucide-react'
import { api, cache, login, signOut, signedIn, subscribe } from './api'
import { Calls } from './Calls'
import { Settings, System, EditDialog, healthy, type Page, type Editor } from './Settings'
import type { Workspace, Health } from './types'
import '@fontsource-variable/inter/index.css'
import './style.css'
import './dashboard.css'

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

const nav = [
  { id: 'calls', label: 'Görüşmeler', icon: PhoneCall, action: 'Yeni arama', editor: 'dial' },
  { id: 'appointments', label: 'Randevular', icon: CalendarDays },
  { id: 'agents', label: 'Temsilciler', icon: Headset, action: 'Temsilci ekle', editor: 'agents' },
  { id: 'numbers', label: 'Numaralar', icon: Hash, action: 'Numara ekle', editor: 'numbers' },
  { id: 'tools', label: 'Araçlar', icon: Blocks, action: 'API bağla', editor: 'tools' },
  { id: 'system', label: 'Sistem', icon: Activity },
] as const

function WorkspaceView({data}: {data: Workspace}) {
  const [page, setPage] = useState<Page>('calls')
  const [selected, select] = useState<string | null>(null)
  const [mobile, setMobile] = useState(false)
  const [editor, edit] = useState<Editor | null>(null)
  const current = nav.find(item => item.id === page)!
  const status = useQuery({ queryKey: ['status'], queryFn: () => api<Health>('/status'), refetchInterval: 4000 })
  const info = status.isError ? undefined : status.data
  const ready = info && healthy(info)
  function go(id: Page) {
    setPage(id)
    setMobile(false)
    select(null)
    if (id === 'appointments') void cache.invalidateQueries({ queryKey: ['workspace'] })
  }
  function open(id: string) {
    go('calls')
    select(id)
  }
  return <div className="shell">
    {mobile && <button className="shade" onClick={() => setMobile(false)} aria-label="Menüyü kapat"/>}
    <aside className={mobile ? 'shown' : ''}>
      <div className="flex items-center justify-between"><Brand/>
        <button className="icon narrow" aria-label="Kapat" onClick={() => setMobile(false)}><X/></button>
      </div>
      <div className="space"><span><Building2/></span><div><small>Çalışma alanı</small><strong>{data.workspace.name}</strong></div></div>
      <nav>
        {nav.map(({ id, label, icon: Icon }) => <button key={id} aria-current={id === page ? 'page' : undefined}
          onClick={() => go(id)}><Icon/>{label}
          {id === 'calls' && !!info?.active && <b>{info.active}</b>}
        </button>)}
      </nav>
      <div className="side-end">
        <button className="connection" onClick={() => go('system')}>
          <span className={'dot ' + (ready ? '' : 'warn')}/>
          {ready ? 'Sistem çevrimiçi' : status.isPending ? 'Bağlanıyor…' : 'Sistemi kontrol et'}
          <ChevronRight/>
        </button>
        <div className="user"><span className="avatar">A</span><div><strong>Yönetici</strong><small>{data.email}</small></div>
          <button className="icon" onClick={signOut} aria-label="Çıkış yap" title="Çıkış yap"><LogOut/></button></div>
      </div>
    </aside>
    <main className={'content ' + page + '-view'}>
      <header className="page-head">
        <button className="icon narrow" aria-label="Menüyü aç" onClick={() => setMobile(true)}><Menu/></button>
        <h1>{current.label}</h1>
        {'action' in current && <button className="primary ml-auto" onClick={() => edit({kind: current.editor})}>
          {page === 'calls' ? <Phone/> : <Plus/>}{current.action}</button>}
      </header>
      {page === 'calls' ? <Calls health={info} selected={selected} select={select}/> :
        page === 'system' ? <System health={info} data={data} edit={edit}/> :
          <Settings page={page} data={data} edit={edit} open={open}/>}
    </main>
    {editor && <EditDialog editor={editor} data={data} close={() => edit(null)} open={open}/>}
  </div>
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
