import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Pause, Play, RotateCcw, Volume2, VolumeX } from 'lucide-react'
import { request } from './api'
import { duration } from './call'
import type { Track } from './types'

type Channel = { name: Track; buffer: AudioBuffer; peaks: number[] }

function peaks(audio: AudioBuffer, buckets = 96) {
  const samples = audio.getChannelData(0)
  const width = Math.ceil(samples.length / buckets)
  const levels = Array.from({ length: buckets }, (_, i) => {
    let peak = 0
    for (let j = i * width; j < Math.min(samples.length, (i + 1) * width); j++) {
      peak = Math.max(peak, Math.abs(samples[j]))
    }
    return peak
  })
  const max = Math.max(0.01, ...levels)
  return levels.map(level => Math.sqrt(level / max))
}

async function load(id: string, tracks: Track[], signal: AbortSignal): Promise<Channel[]> {
  const decoder = new OfflineAudioContext(1, 1, 8000)
  return Promise.all(tracks.map(async name => {
    const res = await request('/calls/' + id + '/recordings/' + name, { signal })
    const buffer = await decoder.decodeAudioData(await res.arrayBuffer())
    return { name, buffer, peaks: peaks(buffer) }
  }))
}

export function Player({ id, agent, tracks }: { id: string; agent: string; tracks: Track[] }) {
  const { data, error, refetch } = useQuery({
    queryKey: ['audio', id, tracks], queryFn: ({ signal }) => load(id, tracks, signal),
    staleTime: Infinity, gcTime: 0,
  })
  const [position, setPosition] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [mute, setMute] = useState<Partial<Record<Track, boolean>>>({})
  const [failure, setFailure] = useState(false)
  const audio = useRef<AudioContext | null>(null)
  const nodes = useRef<AudioBufferSourceNode[]>([])
  const origin = useRef(0)
  const total = Math.max(0, ...(data ?? []).map(ch => ch.buffer.duration))

  useEffect(() => () => { void audio.current?.close() }, [])
  useEffect(() => {
    if (!playing) return
    let frame: number
    const sync = () => {
      const seconds = audio.current!.currentTime - origin.current
      if (seconds >= total) { setPosition(total); setPlaying(false); return }
      setPosition(Math.max(0, seconds))
      frame = requestAnimationFrame(sync)
    }
    frame = requestAnimationFrame(sync)
    return () => cancelAnimationFrame(frame)
  }, [playing, total])

  async function seek(offset: number, play: boolean) {
    for (const node of nodes.current) node.stop()
    nodes.current = []
    setPosition(offset)
    setPlaying(false)
    if (!play || !data) return
    try {
      const ctx = audio.current ??= new AudioContext()
      await ctx.resume()
      const when = ctx.currentTime + .025
      origin.current = when - offset
      for (const channel of data) {
        if (offset >= channel.buffer.duration) continue
        const node = ctx.createBufferSource()
        node.buffer = channel.buffer
        if (!mute[channel.name]) node.connect(ctx.destination)
        node.start(when, offset)
        nodes.current.push(node)
      }
      setPlaying(true)
    } catch { setFailure(true) }
  }
  if (failure || error) return <p role="alert">Ses kaydı açılamadı. <button onClick={() => { setFailure(false); void refetch() }}>Tekrar dene</button></p>
  if (!data) return <p className="muted">Kayıt yükleniyor…</p>
  return <div className="player">
    <div className="flex items-center gap-3">
      <button className="play" aria-label={playing ? 'Duraklat' : 'Kaydı oynat'}
        onClick={() => void seek(position >= total ? 0 : position, !playing)}>
        {playing ? <Pause fill="currentColor"/> : <Play fill="currentColor"/>}
      </button>
      <div className="grow"><h3>Ses kaydı</h3>
        <div className="text-xs muted tabular-nums">{duration(position)} / {duration(total)}</div>
      </div>
      <button className="icon" aria-label="Başa sar" onClick={() => void seek(0, playing)}><RotateCcw/></button>
    </div>
    {data.map(({ name, buffer, peaks }) => <div className={'wave ' + name} key={name}>
      <button type="button" aria-pressed={!mute[name]} onClick={() => {
        const muted = !mute[name]
        setMute({ ...mute, [name]: muted })
        for (const node of nodes.current) {
          if (node.buffer !== buffer) continue
          if (muted) node.disconnect()
          else node.connect(audio.current!.destination)
        }
      }}>
        {mute[name] ? <VolumeX/> : <Volume2/>}
        <span>{name === 'caller' ? 'Müşteri' : agent}</span>
      </button>
      <div className="waveform" style={{opacity: mute[name] ? .35 : 1}}>
        <svg viewBox="0 0 288 30" preserveAspectRatio="none" aria-hidden="true" width={buffer.duration / total * 100 + '%'} height="30">
          {peaks.map((amplitude, i) => {
            const h = 2 + 27 * amplitude
            return <rect key={i} x={3*i} y={(30-h)/2} width="2" height={h} rx="1" fill="currentColor" opacity={i / peaks.length <= position / buffer.duration ? 1 : .4}/>
          })}
        </svg>
        <i style={{left: Math.min(100, 100 * position / total) + '%'}} />
        <input type="range" min="0" max={total} step=".01" value={position} aria-label="Kayıtta ilerle"
          onChange={e => void seek(Number(e.target.value), playing)}/>
      </div>
    </div>)}
  </div>
}
