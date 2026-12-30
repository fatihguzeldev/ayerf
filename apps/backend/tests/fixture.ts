import { randomBytes, randomUUID } from 'node:crypto'
import type { TestContext } from 'node:test'
import { SignJWT } from 'jose'
import { sql } from 'kysely'
import { environment, type Config } from '../src/config.js'
import { connect } from '../src/db.js'

export const database = process.env.BACKEND_TEST_DATABASE_URL
const secret = () => randomBytes(32).toString('hex')

export async function fixture(t: TestContext) {
  const schema = 'test_' + randomBytes(10).toString('hex')
  const uri = new URL(database!)
  uri.searchParams.set('options', '-c search_path=' + schema)
  const db = connect(uri.href)
  await sql`create schema ${sql.id(schema)}`.execute(db)
  t.after(async () => {
    await sql`drop schema ${sql.id(schema)} cascade`.execute(db)
    await db.destroy()
  })
  const env = environment.parse({
    DATABASE_URL: uri.href, GOTRUE_JWT_SECRET: secret(), SVC_VOICE_AGENT_KEY: secret(),
    WEBHOOK_SECRET: secret(), S3_ENDPOINT: 'http://localhost', S3_BUCKET: 'test',
    S3_ACCESS_KEY: secret(), S3_SECRET_KEY: secret(), KEK: secret(), ARI_PASSWORD: secret(),
  })
  return { db, env }
}

export async function login(env: Config, email = env.DEMO_EMAIL, subject = randomUUID()) {
  const token = await new SignJWT({ role: 'authenticated', email })
    .setProtectedHeader({ alg: 'HS256' }).setAudience('authenticated')
    .setSubject(subject).setExpirationTime('1h').sign(Buffer.from(env.GOTRUE_JWT_SECRET))
  return { authorization: `Bearer ${token}` }
}
