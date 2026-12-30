import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useMutation } from '@tanstack/react-query'
import { ArrowDownLeft, ArrowUpRight, Check, ChevronRight, CircleDot, Clock, Code2, Headphones, Pencil, Phone, Plus, Server, Wrench, X } from 'lucide-react'
import { api, cache } from './api'
import type { Agent, Call, Health, Line, Tool, Workspace } from './types'

export type Page = 'calls' | 'agents' | 'numbers' | 'tools' | 'system' | 'appointments'
export type Editor = { kind: 'agents'; item?: Agent } | { kind: 'numbers'; item?: Line } |
  { kind: 'tools'; item?: Tool } | { kind: 'server' } | { kind: 'dial' }
export const serviceNames = {
  asterisk: 'Asterisk', telephony: 'Çağrı kontrolü', voice: 'Ses servisi',
  stt: 'Ses tanıma', llm: 'Dil modeli', tts: 'Ses sentezi', storage: 'Kayıt deposu',
} as const
const healthKeys = Object.keys(serviceNames) as (keyof typeof serviceNames)[]
export const healthy = (status: Health) => healthKeys.every(key => status[key])
const builtins: Record<string, string> = {
  transfer: 'Temsilciye aktar', book_appointment: 'Randevu oluştur', check_availability: 'Uygunluğu kontrol et',
}
function toolTitle(t: Tool) { return builtins[t.name] || t.name }
function AgentOptions({ agents }: { agents: Agent[] }) {
  return agents.map(a => <option value={a.id} key={a.id}>{a.name}</option>)
}

function AgentFields({ item, tools }: { item?: Agent; tools: Tool[] }) {
  return <>
    <label>Temsilci adı<input name="name" placeholder="Ece" required maxLength={80} defaultValue={item?.name}/></label>
    <label>İlk cümle<textarea rows={2} name="greeting" required maxLength={500} defaultValue={item?.greeting}
      placeholder="Merhaba, nasıl yardımcı olabilirim?"/></label>
    <label>Talimatlar<textarea rows={5} name="instructions" required maxLength={8000} defaultValue={item?.instructions}
      placeholder="Temsilcinin görevini, çalışma saatlerini ve sınırlarını yaz."/></label>
    <fieldset><legend>Araç izinleri</legend>
      {tools.map(t => <label className="check" key={t.id}>
        <input type="checkbox" name="toolIds" value={t.id} defaultChecked={item?.toolIds.includes(t.id)}/>
        <span>{toolTitle(t)}<small>{t.description}</small></span>
      </label>)}
    </fieldset>
  </>
}

function ToolFields({ item, origins }: { item?: Tool; origins: string[] }) {
  const [method, setMethod] = useState(item?.method ?? 'GET')
  const [remove, setRemove] = useState(false)
  return <>
    <label>Fonksiyon adı<input name="name" pattern="[a-z][a-z0-9_]{0,47}" required defaultValue={item?.name} placeholder="lookup_shipment"/></label>
    <label>Temsilci bu aracı ne zaman kullanmalı?
      <textarea rows={2} name="description" required maxLength={500} defaultValue={item?.description}
        placeholder="Müşteri gönderi numarasını verdiğinde sipariş durumunu sorgula."/></label>
    <div className="grid gap-3 grid-cols-[94px_1fr]">
      <label>Yöntem<select name="method" value={method} onChange={e => setMethod(e.target.value as 'GET' | 'POST')}><option>GET</option><option>POST</option></select></label>
      <label>API adresi<input name="url" type="url" required maxLength={1024} defaultValue={item?.url ?? ''}
        placeholder="http://backend:3000/demo/shipments/{id}"/></label>
    </div>
    <p className="hint">{method === 'GET' ? 'Numaranın yerine {id} yaz.' : 'Onay alındığında gövdede {"id":"…"} gönderilir.'} İzin verilen adresler: {origins.join(', ')}</p>
    <label>Yanıttan okunacak alan<input name="resultField" pattern="[a-zA-Z][a-zA-Z0-9_]{0,63}" required defaultValue={item?.resultField ?? ''} placeholder="status"/></label>
    <label>Bearer token<input type="password" autoComplete="new-password" name="token" disabled={remove}
      placeholder={item?.hasToken ? 'Değiştirmek için yeni değer gir' : 'İsteğe bağlı'}/></label>
    {item?.hasToken && <label className="check"><input name="remove" type="checkbox" checked={remove} onChange={e => setRemove(e.target.checked)}/>Kayıtlı token’ı kaldır</label>}
  </>
}

function Dial({ data }: { data: Workspace }) {
  const [number, setNumber] = useState(data.numbers[0]?.number)
  const route = data.numbers.find(n => n.number === number)
  const agent = data.agents.find(a => a.id === route?.outboundAgentId)
  return <>
    <label>Arayan hat<select required name="number" value={number} onChange={e => setNumber(e.target.value)}>
      {data.numbers.map(n => <option key={n.number}>{n.number}</option>)}
    </select></label>
    <label>Aranacak dahili<select name="target"><option value="1001">1001 · Linphone</option></select></label>
    {agent && <div className="quote"><h3>{agent.name}</h3><p>{agent.greeting}</p></div>}
  </>
}

function Fields({ editor, data }: { editor: Editor; data: Workspace }) {
  const server = data.server
  switch (editor.kind) {
    case 'dial': return <Dial data={data}/>
    case 'agents': return <AgentFields item={editor.item} tools={data.tools}/>
    case 'tools': return <ToolFields item={editor.item} origins={data.toolOrigins}/>
    case 'numbers': return <>
      <label>Numara<input name="number" required inputMode="numeric" pattern="[0-9]{1,15}" readOnly={!!editor.item}
        defaultValue={editor.item?.number} placeholder="103"/></label>
      <label>Gelen aramaları yanıtlar<select required name="inboundAgentId" defaultValue={editor.item?.inboundAgentId}><AgentOptions agents={data.agents}/></select></label>
      <label>Giden aramaları başlatır<select required name="outboundAgentId" defaultValue={editor.item?.outboundAgentId}><AgentOptions agents={data.agents}/></select></label>
    </>
    case 'server': return <>
      <label>ARI adresi<input type="url" name="ariUrl" required defaultValue={server.ariUrl}/></label>
      <label>Kullanıcı adı<input name="ariUser" required defaultValue={server.ariUser}/></label>
      <label>ARI parolası<input name="ariPassword" type="password" autoComplete="new-password" required={!server.hasPassword} placeholder="Korumak için boş bırak"/></label>
      <label>Stasis uygulaması<input name="stasisApp" required defaultValue={server.stasisApp}/></label>
      <label>WebSocket bağlantı adı<input name="wsConnectionId" required defaultValue={server.wsConnectionId}/></label>
    </>
  }
}

const titles = {
  agents: ['Temsilci ekle', 'Temsilciyi düzenle'], numbers: ['Numara ekle', 'Numarayı düzenle'],
  tools: ['API bağla', 'API’yi düzenle'], server: ['Asterisk ayarları'], dial: ['Yeni arama'],
}
export function EditDialog({ editor, data, close, open }: {
  editor: Editor; data: Workspace; close: () => void; open: (id: string) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [callId] = useState(() => crypto.randomUUID())
  const existing = 'item' in editor && !!editor.item
  useEffect(() => {
    const node = dialog.current!
    node.showModal()
    return () => node.close()
  }, [])
  const save = useMutation({
    mutationFn: async (form: FormData) => {
      const values = Object.fromEntries(form)
      const kind = editor.kind
      if (kind === 'dial') return api<Call>('/calls','POST',{ ...values, id: callId })
      if (kind === 'server') {
        if (!values.ariPassword) delete values.ariPassword
        await api('/server','PUT',values)
      } else if (kind === 'numbers') {
        if (!existing && data.numbers.some(n => n.number === values.number)) throw Error('Bu numara zaten kayıtlı.')
        await api('/numbers/' + values.number,'PUT',values)
      } else {
        const id = editor.item?.id
        if (!values.token) delete values.token
        if (values.remove) values.token = ''
        await api('/' + kind + (id ? '/' + id : ''), id ? 'PUT' : 'POST',
          kind === 'agents' ? { ...values, toolIds: form.getAll('toolIds') } : values)
      }
    },
    onSuccess: call => {
      if (call) open(call.id)
      else void cache.invalidateQueries({queryKey:['workspace']})
      close()
    },
    onSettled: () => { void cache.invalidateQueries({queryKey:['calls']}) },
  })
  return <dialog ref={dialog} aria-labelledby="dialog-heading" onCancel={event => {
    event.preventDefault()
    if (!save.isPending) close()
  }}>
    <form onSubmit={e => { e.preventDefault(); save.mutate(new FormData(e.currentTarget)) }}>
      <header><h2 id="dialog-heading">{titles[editor.kind][existing ? 1 : 0]}</h2>
        <button className="icon" aria-label="Kapat" disabled={save.isPending} type="button" onClick={close}><X/></button></header>
      <div className="fields"><Fields editor={editor} data={data}/></div>
      {save.error && <p role="alert" className="px-6 pb-4">{save.error.message}</p>}
      <footer>
        <button type="button" className="secondary" disabled={save.isPending} onClick={close}>Vazgeç</button>
        <button type="submit" disabled={save.isPending} className="primary">
          {editor.kind === 'dial' ? <><Phone/>Aramayı başlat</> : <><Check/>Kaydet</>}
        </button>
      </footer>
    </form>
  </dialog>
}

export function System({ health, data, edit }: { health?: Health; data: Workspace; edit: (e: Editor) => void }) {
  return <div className="tiles">
    <section className="panel setting">
      <h2>Servisler</h2>
      {healthKeys.map(s => <div className="property" key={s}>{serviceNames[s]}
        <span className={'badge ' + (!health?.[s] ? 'down' : '')}><CircleDot/>{!health ? 'Bilinmiyor' : health[s] ? 'Çalışıyor' : 'Bağlantı yok'}</span>
      </div>)}
    </section>
    <div className="grid gap-5 content-start">
      <section className="panel setting"><div className="flex items-center justify-between">
        <h2>Asterisk</h2><button className="secondary" onClick={() => edit({kind:'server'})}><Pencil/>Düzenle</button>
      </div>
        {Object.entries({ 'ARI adresi': data.server.ariUrl, 'Kullanıcı': data.server.ariUser, 'Stasis': data.server.stasisApp, 'WebSocket': data.server.wsConnectionId }).map(([title, text]) =>
          <div className="property" key={title}>{title}<code>{text}</code></div>)}
      </section>
      <section className="panel setting"><h2 className="flex items-center gap-3"><Server/>Ses kapasitesi</h2>
        {health && <>
          <div className="property">Hazır worker <strong>{health.workers}</strong></div>
          <div className="property">Ayrılmış yer <strong>{health.reserved}</strong></div>
          <div className="property">Aktif görüşme <strong>{health.active} / {health.capacity}</strong></div>
        </>}
      </section>
    </div>
  </div>
}

function Tile({ title, children, click, icon }: { title: string; children: ReactNode; click?: () => void; icon: ReactNode }) {
  const content = <><div className="flex items-center gap-4">
    {icon}<h2 className="grow">{title}</h2>{click && <ChevronRight className="muted"/>}</div>{children}</>
  return click ? <button onClick={click} className="panel tile">{content}</button> : <div className="panel tile">{content}</div>
}
export function Settings({ page, data, edit, open }: {
  page: Page; data: Workspace; edit: (e: Editor) => void; open: (id: string) => void
}) {
  const agent = (id: string) => data.agents.find(a => a.id === id)?.name
  return <div className="tiles">
    {page === 'agents' && data.agents.map(a => <Tile key={a.id} title={a.name} click={() => edit({kind: 'agents', item: a})}
      icon={<span className="avatar">{a.name[0]}</span>}>
      <p className="line-clamp-3">{a.greeting}</p><div className="tags"><span><Headphones/>Türkçe</span>
        <span><Wrench/>{a.toolIds.length} araç</span>
        {data.numbers.filter(n => [n.inboundAgentId,n.outboundAgentId].includes(a.id)).map(n => <span key={n.number}><Phone/>{n.number}</span>)}
      </div>
    </Tile>)}
    {page === 'numbers' && data.numbers.map(n => <Tile key={n.number} title={n.number} click={() => edit({kind:'numbers',item:n})} icon={<Phone/>}>
      <div className="property"><span><ArrowDownLeft/>Gelen</span>{agent(n.inboundAgentId)}</div>
      <div className="property"><span><ArrowUpRight/>Giden</span>{agent(n.outboundAgentId)}</div>
    </Tile>)}
    {page === 'tools' && data.tools.map(t => <Tile key={t.id} title={toolTitle(t)} icon={t.kind === 'http' ? <Code2/> : <Wrench/>}
      click={t.kind === 'http' ? () => edit({kind:'tools', item:t}) : undefined}>
      <p>{t.description}</p>
      <div className="tags"><span>{t.method || 'Hazır'}</span>{data.agents.filter(a => a.toolIds.includes(t.id)).map(a => <span key={a.id}>{a.name}</span>)}</div>
    </Tile>)}
    {page === 'appointments' && (!data.appointments.length ? <p className="muted">Henüz randevu yok.</p> :
      data.appointments.map(a => <Tile key={a.id} title={new Date(a.time).toLocaleString('tr-TR',{timeZone:'Europe/Istanbul',dateStyle:'medium',timeStyle:'short'})} icon={<Clock/>}
        click={() => open(a.callId)}>
        <p>{agent(a.agentId)} · {a.target} · İstanbul</p><span className="link">Görüşmeye git <ArrowUpRight/></span>
      </Tile>))}
    {page === 'tools' && <button onClick={() => edit({ kind: 'tools' })} className="add"><Plus/>API bağla</button>}
  </div>
}
