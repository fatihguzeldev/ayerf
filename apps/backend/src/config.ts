import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { z } from 'zod'

const required = z.string().min(1)
const secret = z.string().min(32)

export const environment = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: required,
  DEMO_EMAIL: z.email().toLowerCase().default('admin@ayerf.test'),
  GOTRUE_JWT_SECRET: secret,
  SVC_VOICE_AGENT_KEY: secret,
  WEBHOOK_SECRET: secret,
  KEK: z.string().regex(/^[a-f0-9]{64}$/i),
  S3_ENDPOINT: z.url(),
  S3_BUCKET: required,
  S3_ACCESS_KEY: required,
  S3_SECRET_KEY: required,
  S3_REGION: required.default('us-east-1'),
  TELEPHONY_ADDR: required.default('telephony:50051'),
  ARI_URL: z.url().default('http://asterisk:8088/ari'),
  ARI_USER: required.default('ayerf'),
  ARI_PASSWORD: required,
  STASIS_APP: required.default('ayerf'),
  WS_CONNECTION_ID: required.default('voice'),
  PIPECAT_BASE_URL: z.url().default('http://media-router:7860'),
  STT_URL: z.url().default('http://stt:8000'),
  LLM_URL: z.url().default('http://llm:8000'),
  TTS_URL: z.url().default('http://tts:8000'),
  TOOL_ORIGINS: z.string().default('http://backend:3000')
    .transform(value => value.split(',').map(s => new URL(s.trim()).origin)),
})

export type Config = z.infer<typeof environment>

// Bind ciphertext to its owning record, so exchanging two stored tokens fails.
export function secrets(hexKey: string) {
  const key = Buffer.from(hexKey, 'hex')
  return {
    encrypt(owner: string, value: string) {
      const nonce = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, nonce)
      cipher.setAAD(Buffer.from(owner))
      const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
      return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64')
    },
    decrypt(owner: string, value: string) {
      const data = Buffer.from(value, 'base64')
      const cipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12))
      cipher.setAAD(Buffer.from(owner))
      cipher.setAuthTag(data.subarray(12, 28))
      return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString()
    },
  }
}

export type Vault = ReturnType<typeof secrets>
