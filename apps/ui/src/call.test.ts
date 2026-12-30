import { describe, expect, it } from 'vitest'
import { appointmentTime, direction, duration, matches, statusName, turnStatus } from './call'
import type { Call } from './types'

const call: Call = {
  id: '5bb505ec-3d8f-46fc-917c-4af4047fee0c', direction: 'outbound', status: 'ringing',
  target: '1001', number: '101', agentName: 'İpek', agentId: 'a', startedAt: '2026-01-02T10:00:00Z',
  answeredAt: null, connectedAt: null, endedAt: null, epoch: 1, workerId: null, parentId: null, duration: 0, recordings: [],
}

describe('call history', () => {
  it('keeps the latest reply in progress until playback is confirmed or interrupted', () => {
    const line = { role: 'assistant' as const, text: 'Merhaba', at: call.startedAt, confirmed: false, epoch: 1 }
    const live = { ...call, status: 'connected', transcript: [line] }
    expect(turnStatus(live, 0)).toBe('konuşuyor')
    expect(turnStatus({ ...live, transcript: [{ ...line, confirmed: true }] }, 0)).toBe('')
    expect(turnStatus({ ...live, transcript: [line, { ...line, role: 'user' }] }, 0)).toBe('kesildi')
    expect(turnStatus({ ...live, endedAt: call.startedAt }, 0)).toBe('kesildi')
    expect(turnStatus({ ...live, epoch: 2 }, 0)).toBe('kesildi')
    const recovering = { ...live, status: 'recovering' }
    expect(turnStatus(recovering, 0)).toBe('kesildi')
    expect(turnStatus({ ...recovering, transcript: [{ ...line, epoch: 2 }] }, 0)).toBe('konuşuyor')
  })
  it('filters Turkish names, phone numbers and status by direction', () => {
    expect(matches(call, 'ipek', 'outbound')).toBe(true)
    expect(matches(call, '1001', 'inbound')).toBe(false)
    expect(matches(call, ' ÇALIYOR ', '')).toBe(true)
    expect(matches(call, '101', '')).toBe(true)
  })
  it('keeps a ringing callback in the live list until hangup', () => {
    const callback = { ...call, parentId: 'original' }
    expect(direction(callback)).toBe('Geri arama')
    expect(matches(callback, '', 'active')).toBe(true)
    expect(matches({ ...callback, endedAt: call.startedAt }, '', 'active')).toBe(false)
  })
  it('preserves new events and long recording offsets', () => {
    expect(statusName('new_event')).toBe('new_event')
    expect(duration(3601.4)).toBe('60:01')
    expect(duration(-1)).toBe('00:00')
  })
})

it('shows the booked İstanbul hour from a browser in any time zone', () => {
  expect(appointmentTime('2027-01-02T15:00')).toContain('15:00')
})
