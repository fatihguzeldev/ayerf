import { fileURLToPath } from 'node:url'
import * as grpc from '@grpc/grpc-js'
import { loadSync } from '@grpc/proto-loader'
import type { ProtoGrpcType } from './generated/telephony.js'
import type { GetStatusResponse__Output } from './generated/telephony/v1/GetStatusResponse.js'
import type { Config } from './config.js'
import { HttpError } from './auth.js'

const file = fileURLToPath(new URL('../../../../proto/telephony/v1/telephony.proto', import.meta.url))
const definition = loadSync(file, { defaults: true, oneofs: true })
const services = grpc.loadPackageDefinition(definition) as unknown as ProtoGrpcType
export const { Telephony } = services.telephony.v1

type Call = { callId: string; workspaceId: string }
type ServerSettings = { ariUrl: string; ariUser: string; ariPassword: string; stasisApp: string; wsConnectionId: string }

function rpc<T>(invoke: (done: grpc.requestCallback<T>) => void) {
  return new Promise<T>((resolve, reject) => invoke((error, value) => {
    if (!error && value !== undefined) return resolve(value)
    if (error?.code === grpc.status.FAILED_PRECONDITION || error?.code === grpc.status.INVALID_ARGUMENT) {
      reject(new HttpError(409, 'Santral bu işlem için hazır değil. Ayarları ve etkin çağrıları kontrol edin.'))
    } else {
      reject(new HttpError(503, 'Santralden yanıt alınamadı.'))
    }
  }))
}

export function telephony(env: Config) {
  const client = new Telephony(env.TELEPHONY_ADDR, grpc.credentials.createInsecure())
  const auth = new grpc.Metadata()
  auth.set('authorization', 'Bearer ' + env.SVC_VOICE_AGENT_KEY)
  const timeout = (ms = 5000) => ({ deadline: Date.now() + ms })
  return {
    status: () => rpc<GetStatusResponse__Output>(cb => client.getStatus({}, auth, timeout(1800), cb)),
    configure: (params: ServerSettings) => rpc(cb => client.configure(params, auth, timeout(), cb)),
    dial: (params: Call & { number: string; target: string }) =>
      rpc<{ status: string }>(cb => client.dial(params, auth, timeout(), cb)),
    hangup: (params: Call) => rpc(cb => client.hangup(params, auth, timeout(), cb)),
    transfer: (params: Call & { epoch: number; operationId: string; target: string }) =>
      rpc<{ status: string }>(cb => client.transfer(params, auth, timeout(27000), cb)),
    validate: (params: { callId: string; epoch: number; workerId: string; allowFinal: boolean }) =>
      rpc<{ valid: boolean }>(cb => client.validate(params, auth, timeout(), cb)),
    close: () => client.close(),
  }
}

export type Phone = ReturnType<typeof telephony>
