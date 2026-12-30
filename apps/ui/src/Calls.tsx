import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { ArrowDownLeft, ArrowUpRight, ArrowLeft, Clock3, PhoneCall, PhoneOff, AudioLines, Search, ListOrdered, PhoneForwarded, Users, X, FileText, History } from 'lucide-react'
import { api, cache, watchCalls } from './api'
import { duration, day, time, direction, matches, statusName, turnStatus } from './call'
import { Player } from './Player'
import type { Call, Detail, Health } from './types'

function State({ call }: { call: Call }) {
  const tone = !call.endedAt ? 'live' : ['failed','busy','no_answer','transfer_failed','cancelled','abandoned'].includes(call.status) ? 'missed' : ''
  return <span className={'state ' + tone}>{statusName(call.status)}</span>
}
function Clock({ call }: { call: Call }) {
  const [, tick] = useState(0)
  useEffect(() => {
    if (call.endedAt || !call.answeredAt) return
    const clock = setInterval(() => tick(v => v + 1), 1000)
    return () => clearInterval(clock)
  }, [call.endedAt, call.answeredAt])
  return <span className="tabular-nums">{duration(call.endedAt || !call.answeredAt ? call.duration
    : (Date.now() - Date.parse(call.answeredAt)) / 1000)}</span>
}
function Dir({ call }: { call: Call }) {
  return <span className={'direction ' + call.direction} title={direction(call)}>
    {call.direction === 'inbound' ? <ArrowDownLeft/> : <ArrowUpRight/>}
  </span>
}
function Inspector({ id, open, close }: { id: string; open: (id: string) => void; close: () => void }) {
  const [timeline, setTimeline] = useState(false)
  const { data: call, error } = useQuery({
    queryKey: ['calls', id], queryFn: () => api<Detail>('/calls/' + id),
    refetchInterval: query => query.state.data?.endedAt && query.state.data.recordings.length === 2 ? false : 3500,
  })
  const scroll = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const node = scroll.current
    if (node && !call?.endedAt) node.scrollTop = node.scrollHeight
  }, [call?.transcript.length, call?.endedAt])
  const stop = useMutation({
    mutationFn: () => api('/calls/' + id + '/hangup', 'POST'),
    onSuccess: () => cache.invalidateQueries({queryKey:['calls']}),
  })
  const back = <button className="icon back" aria-label="Listeye dön" onClick={close}><ArrowLeft/></button>
  if (!call) return <div className="panel p-6">{back}{error ? <p role="alert">{error.message}</p> : 'Görüşme yükleniyor…'}</div>
  const linked = call.parentId || call.callbackId
  return <section className="panel inspector">
    <div className="detail-head">
      <div className="flex flex-wrap items-center gap-3">
        {back}<Dir call={call}/>
        <div className="grow">
          <h2>{call.target}</h2>
          <p className="muted text-sm">{direction(call)} · {call.number} · {call.agentName}</p>
        </div>
        <State call={call}/>
        {!call.endedAt && <button className="danger" disabled={stop.isPending} onClick={() => stop.mutate()}><PhoneOff/>Bitir</button>}
      </div>
      {stop.error && <p role="alert">{stop.error.message}</p>}
      <div className="meta">
        <span>{day(call.startedAt)} · {time(call.startedAt, true)}</span>
        <span><Clock3/><Clock call={call}/></span>
        <code title={id}>#{id.slice(0, 8)}</code>
      </div>
      {linked && <button className="link" onClick={() => open(linked)}>{call.parentId ? 'İlk aramayı gör' : 'Geri aramayı gör'} ↗</button>}
      {call.recordings.length > 0 ? <Player key={call.recordings.join()} id={id} agent={call.events.some(e => e.status === 'transferred') ? call.agentName + ' + yetkili' : call.agentName} tracks={call.recordings}/> :
        <p className="notice"><AudioLines/>{!call.endedAt ? 'Kayıt görüşme sonunda hazır olacak.' :
          call.connectedAt ? 'Ses kaydı henüz hazır değil.' : 'Bu aramada ses kaydı yok.'}</p>}
    </div>
    <div className="tabs">
      <button aria-pressed={!timeline} onClick={() => setTimeline(false)}><FileText/>Konuşma <small>{call.transcript.length}</small></button>
      <button aria-pressed={timeline} onClick={() => setTimeline(true)}><History/>Olaylar</button>
    </div>
    <div className="messages" ref={scroll}>
      {timeline ? <>
        <ol className="timeline">{call.events.map((e, i) => <li key={i}>
          <time>{time(e.at, true)}</time>
          <div><strong>{statusName(e.status)}</strong>
            {e.workerId && <p>{e.workerId} · atama {e.epoch}</p>}
            {e.detail && <p>{e.detail}</p>}</div>
        </li>)}</ol>
        {call.operations.map((op, i) => <details key={i} className="operation">
          <summary>{time(op.at, true)} · {op.name}</summary>
          <pre>{JSON.stringify(op.result, null, 2)}</pre>
        </details>)}
      </> : <>
        {!call.transcript.length && <p className="muted">{call.endedAt ? 'Bu aramada konuşma yok.' : 'İlk konuşma bekleniyor…'}</p>}
        {call.transcript.map((line, i) => {
          const agent = line.role === 'assistant'
          const name = agent ? call.agentName : 'Müşteri'
          const status = turnStatus(call, i)
          return <div key={i} className={'turn ' + (agent ? 'agent' : 'caller')}>
            <span className="avatar">{name[0]}</span>
            <div><h3>{name}<time>{time(line.at, true)}</time></h3>
              <p>{line.text} {status && <em>· {status}</em>}</p>
            </div>
          </div>
        })}
      </>}
    </div>
  </section>
}

export function Calls({ health, selected, select }: {
  health?: Health; selected: string | null; select: (id: string | null) => void
}) {
  const [filter, setFilter] = useState('')
  const [term, setTerm] = useState('')
  const {data: calls, error} = useQuery({
    queryKey: ['calls'], queryFn: () => api<Call[]>('/calls'), refetchInterval: 12000,
  })
  useEffect(watchCalls, [])
  const visible = calls?.filter(c => matches(c, term, filter)) ?? []
  const active = selected || visible[0]?.id
  return <div className={'calls ' + (selected ? 'with-selection' : '')}>
    <section className="stats" aria-label="Canlı kapasite">
      {[
        { icon: PhoneCall, label: 'Aktif görüşme', value: health?.active },
        { icon: ListOrdered, label: 'Kuyrukta', value: health?.queued },
        { icon: PhoneForwarded, label: 'Geri arama', value: health?.callbacks },
        { icon: Users, label: 'Boş kapasite', value: health && Math.max(0, health.capacity - health.active - health.reserved), total: health?.capacity },
      ].map(({icon: Icon, label, value, total}) =>
        <div key={label}><span><Icon/></span><div><p>{label}</p><b>{value ?? '—'}{total !== undefined && <small> / {total}</small>}</b></div></div>)}
    </section>
    <div className="call-grid">
      <section className="panel history">
        <div className="filters">
          <div className="search">
            <Search/><input aria-label="Görüşme ara" value={term} placeholder="Numara veya temsilci ara" onChange={e => { select(null); setTerm(e.target.value) }}/>
            {term && <button className="icon" aria-label="Aramayı temizle" onClick={() => setTerm('')}><X/></button>}
          </div>
          <div className="segmented">
            {[['','Tümü'],['inbound','Gelen'],['outbound','Giden'],['active','Devam eden']].map(([id,title]) =>
              <button key={id} aria-pressed={filter === id} onClick={() => { setFilter(id); select(null) }}>{title}</button>)}
          </div>
        </div>
        <div className="list">
          {error && <p className="p-5" role="alert">{error.message}</p>}
          {!calls && !error && <p className="p-5 muted">Görüşmeler yükleniyor…</p>}
          {calls && !visible.length && <div className="empty"><PhoneCall/>{calls.length ? 'Eşleşen görüşme yok.' : 'Henüz bir arama yok.'}</div>}
          {visible.map(c => <button key={c.id} className="call" aria-current={active === c.id} onClick={() => select(c.id)}>
            <Dir call={c}/>
            <div className="min-w-0"><strong>{c.target}</strong><p>{direction(c)} · {c.number} · {c.agentName}</p></div>
            <div className="ml-auto text-right">
              <time>{day(c.startedAt)} · {time(c.startedAt)}</time>
              <div className="flex items-center justify-end gap-2"><State call={c}/><Clock call={c}/></div>
            </div>
          </button>)}
        </div>
      </section>
      {active ? <Inspector key={active} id={active} open={select} close={() => select(null)}/> :
        <div className="panel empty"><AudioLines/><h2>{calls?.length ? 'Bir görüşme seç' : 'İlk görüşmeni başlat'}</h2>
          <p>{calls?.length ? 'Konuşma ve ses kaydı burada görünür.' : 'Linphone’dan 101’i ara veya sağ üstten yeni bir arama başlat.'}</p></div>}
    </div>
  </div>
}
