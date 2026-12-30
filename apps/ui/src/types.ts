export type Agent = { id: string; name: string; instructions: string; greeting: string; language: 'tr-TR'; toolIds: string[] }
export type Line = { number: string; inboundAgentId: string; outboundAgentId: string }
export type Tool = {
  id: string; name: string; description: string; kind: 'builtin' | 'http'
  method: 'GET' | 'POST' | null; url: string | null; resultField: string | null; hasToken: boolean
}
export type Workspace = {
  workspace: { id: string; name: string }; email: string
  server: { ariUrl: string; ariUser: string; stasisApp: string; wsConnectionId: string; hasPassword: boolean }
  agents: Agent[]; numbers: Line[]; tools: Tool[]; toolOrigins: string[]
  appointments: { id: string; agentId: string; target: string; time: string; callId: string }[]
}
export type Health = {
  asterisk: boolean; telephony: boolean; voice: boolean; stt: boolean; llm: boolean; tts: boolean; storage: boolean
  workers: number; capacity: number; active: number; reserved: number; queued: number; callbacks: number
}
export type Track = 'caller' | 'agent'
export type Call = {
  id: string; number: string; target: string; direction: 'inbound' | 'outbound'
  agentId: string; agentName: string; status: string; startedAt: string; answeredAt: string | null
  connectedAt: string | null; endedAt: string | null; duration: number; epoch: number
  workerId: string | null; parentId: string | null; recordings: Track[]
}
export type Detail = Call & {
  transcript: { role: 'user' | 'assistant'; text: string; confirmed: boolean; at: string; epoch: number }[]
  events: { status: string; epoch: number; workerId: string | null; at: string; detail: string | null }[]
  operations: { name: string; result: unknown; at: string }[]
  callbackId: string | null
}
