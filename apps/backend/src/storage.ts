import {
  CreateBucketCommand, GetObjectCommand, HeadBucketCommand, PutObjectCommand, S3Client,
} from '@aws-sdk/client-s3'
import type { Config } from './config.js'
import type { Track } from './db.js'

export function storage(env: Config) {
  const client = new S3Client({
    region: env.S3_REGION,
    endpoint: env.S3_ENDPOINT,
    forcePathStyle: true,
    credentials: { accessKeyId: env.S3_ACCESS_KEY, secretAccessKey: env.S3_SECRET_KEY },
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    maxAttempts: 2,
  })
  const Bucket = env.S3_BUCKET
  const head = () => client.send(new HeadBucketCommand({ Bucket }), { abortSignal: AbortSignal.timeout(2000) })
  const key = (workspace: string, call: string, track: Track) => ({
    Bucket, Key: `${workspace}/${call}/${track}.wav`,
  })
  return {
    async initialize() {
      try {
        await head()
      } catch (error) {
        if (!(error instanceof Error) || error.name !== 'NotFound') throw error
        try {
          await client.send(new CreateBucketCommand({ Bucket }))
        } catch {
          // Another replica may have created it.
          await head()
        }
      }
    },
    ready: () => head().then(() => true, () => false),
    put: async (workspace: string, call: string, track: Track, Body: Buffer) => {
      await client.send(new PutObjectCommand({ ...key(workspace, call, track), Body, ContentType: 'audio/wav' }),
        { abortSignal: AbortSignal.timeout(30000) })
    },
    get: async (workspace: string, call: string, track: Track) => {
      const { Body } = await client.send(new GetObjectCommand(key(workspace, call, track)),
        { abortSignal: AbortSignal.timeout(30000) })
      if (!Body) throw new Error('missing recording')
      return Body
    },
    close: () => client.destroy(),
  }
}

export type Storage = ReturnType<typeof storage>
