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

export function telephony(env: Pick<Config, 'TELEPHONY_ADDR' | 'SVC_VOICE_AGENT_KEY'>) {
  const connect = () => ({
    client: new Telephony(env.TELEPHONY_ADDR, grpc.credentials.createInsecure(), {
      'grpc.use_local_subchannel_pool': 1,
      'grpc.max_reconnect_backoff_ms': 2000,
    }),
    active: 0,
  })
  let connection = connect()
  const auth = new grpc.Metadata()
  auth.set('authorization', 'Bearer ' + env.SVC_VOICE_AGENT_KEY)
  const timeout = (ms = 5000) => ({ deadline: Date.now() + ms })

  function rpc<T>(invoke: (done: grpc.requestCallback<T>) => void) {
    const current = connection
    current.active++
    return new Promise<T>((resolve, reject) => invoke((error, value) => {
      current.active--
      // An RPC deadline does not cancel a TCP handshake with a retired pod.
      // Use a fresh socket for future commands without replaying this one.
      if (error?.code === grpc.status.DEADLINE_EXCEEDED && current === connection &&
          current.client.getChannel().getConnectivityState(false) === grpc.connectivityState.CONNECTING) {
        connection = connect()
      }
      if (current !== connection && !current.active) current.client.close()
      if (!error && value !== undefined) return resolve(value)
      if (error?.code === grpc.status.FAILED_PRECONDITION || error?.code === grpc.status.INVALID_ARGUMENT) {
        reject(new HttpError(409, 'Santral bu işlem için hazır değil. Ayarları ve etkin çağrıları kontrol edin.'))
      } else {
        reject(new HttpError(503, 'Santralden yanıt alınamadı.'))
      }
    }))
  }

  return {
    status: () => rpc<GetStatusResponse__Output>(cb => connection.client.getStatus({}, auth, timeout(1800), cb)),
    configure: (params: ServerSettings) => rpc(cb => connection.client.configure(params, auth, timeout(), cb)),
    dial: (params: Call & { number: string; target: string }) =>
      rpc<{ status: string }>(cb => connection.client.dial(params, auth, timeout(), cb)),
    hangup: (params: Call) => rpc(cb => connection.client.hangup(params, auth, timeout(), cb)),
    transfer: (params: Call & { epoch: number; operationId: string; target: string }) =>
      rpc<{ status: string }>(cb => connection.client.transfer(params, auth, timeout(27000), cb)),
    validate: (params: { callId: string; epoch: number; workerId: string; allowFinal: boolean }) =>
      rpc<{ valid: boolean }>(cb => connection.client.validate(params, auth, timeout(), cb)),
    close: () => connection.client.close(),
  }
}

export type Phone = ReturnType<typeof telephony>
