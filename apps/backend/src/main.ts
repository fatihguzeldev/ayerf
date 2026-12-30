import { createApp } from './app.js'
import { environment } from './config.js'
import { connect, migrate } from './db.js'
import { storage } from './storage.js'
import { telephony } from './telephony.js'

const parsed = environment.safeParse(process.env)
if (!parsed.success) {
  console.error('Invalid settings:', parsed.error.issues.map(issue => issue.path.join('.')).join(', '))
  process.exit(1)
}

const env = parsed.data
const db = connect(env.DATABASE_URL)
const phone = telephony(env)
const audio = storage(env)
const app = createApp(env, db, phone, audio, true)
app.addHook('onClose', async () => {
  phone.close()
  audio.close()
  await db.destroy()
})

async function stop() {
  const deadline = setTimeout(() => process.exit(1), 20000)
  deadline.unref()
  await app.close()
}

let step = 'PostgreSQL migration'
try {
  await migrate(db, env)
  step = 'S3 bucket initialization'
  await audio.initialize()
  step = 'HTTP server startup'
  await app.listen({ port: env.PORT, host: '0.0.0.0' })
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
} catch (error) {
  console.error(step + ' failed:', error instanceof Error ? error.name : 'unknown')
  process.exit(1)
}
