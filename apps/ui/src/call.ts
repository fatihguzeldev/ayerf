import type { Call, Detail } from './types'

const statuses: Record<string, string> = {
  requested: 'Başlatılıyor', ringing: 'Çalıyor', answered: 'Yanıtlandı', queued: 'Sırada', reserved: 'Bağlanıyor',
  connected: 'Görüşmede', recovering: 'Yeniden bağlanıyor', callback_offered: 'Geri arama önerildi',
  callback_requested: 'Geri arama istendi', transferring: 'Aktarılıyor', transferred: 'Aktarıldı',
  transfer_failed: 'Aktarılamadı', completed: 'Tamamlandı', busy: 'Meşgul', no_answer: 'Cevapsız',
  failed: 'Başarısız', abandoned: 'Sıradan ayrıldı', cancelled: 'İptal edildi',
}
export const statusName = (status: string) => statuses[status] ?? status
export const direction = (call: Call) => call.parentId ? 'Geri arama' : call.direction === 'inbound' ? 'Gelen' : 'Giden'

export function turnStatus(call: Pick<Detail, 'transcript' | 'epoch' | 'status' | 'endedAt'>, index: number) {
  const line = call.transcript[index]
  if (line.confirmed) return ''
  if (line.role !== 'assistant' || index !== call.transcript.length - 1 || call.endedAt || line.epoch < call.epoch) return 'kesildi'
  // A replacement's transcript can arrive before its connection event.
  if (line.epoch === call.epoch && ['recovering', 'transferred', 'callback_offered'].includes(call.status)) return 'kesildi'
  return 'konuşuyor'
}

export function duration(seconds: number) {
  const total = Math.floor(Math.max(0, seconds))
  const minutes = Math.floor(total / 60)
  return [minutes, total % 60].map(n => String(n).padStart(2, '0')).join(':')
}
export function matches(call: Call, term: string, filter: string) {
  if (filter && filter !== call.direction && !(filter === 'active' && !call.endedAt)) return false
  const text = [call.id, call.number, call.target, call.agentName, statusName(call.status)].join(' ')
  return text.toLocaleLowerCase('tr').includes(term.trim().toLocaleLowerCase('tr'))
}
export function time(date: string, seconds = false) {
  return new Date(date).toLocaleTimeString('tr-TR', {
    hour: '2-digit', minute: '2-digit', ...(seconds && { second: '2-digit' }),
  })
}
export function day(date: string) {
  const then = new Date(date)
  if (then.toDateString() === new Date().toDateString()) return 'Bugün'
  return then.toLocaleDateString('tr-TR', { day: 'numeric', month: 'short' })
}

export function appointmentTime(slot: string) {
  // The calendar stores İstanbul wall time in YYYY-MM-DDTHH:mm.
  return new Date(slot + ':00+03:00').toLocaleString('tr-TR', {
    timeZone: 'Europe/Istanbul', dateStyle: 'medium', timeStyle: 'short',
  })
}
