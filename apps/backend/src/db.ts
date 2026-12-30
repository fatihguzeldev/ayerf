import { randomUUID } from 'node:crypto'
import { CamelCasePlugin, Kysely, PostgresDialect, sql, type Generated, type Selectable } from 'kysely'
import pg from 'pg'
import { secrets, type Config } from './config.js'

type Workspace = { id: string; name: string; owner: string | null; demo: Generated<boolean> }
type Server = {
  workspaceId: string
  ariUrl: string
  ariUser: string
  password: string
  stasisApp: string
  wsConnectionId: string
}
type Agent = {
  id: string
  workspaceId: string
  name: string
  instructions: string
  greeting: string
  language: Generated<'tr-TR'>
}
type Tool = {
  id: string
  workspaceId: string
  name: string
  description: string
  kind: 'builtin' | 'http'
  method: 'GET' | 'POST' | null
  url: string | null
  token: string | null
  resultField: string | null
}
type Call = {
  id: string
  workspaceId: string
  agentId: string
  agentName: string
  number: string
  target: string
  direction: 'inbound' | 'outbound'
  parentId: string | null
  status: Generated<string>
  sequence: Generated<number>
  startedAt: Generated<Date>
  answeredAt: Date | null
  connectedAt: Date | null
  endedAt: Date | null
  workerId: string | null
  epoch: Generated<number>
}
export type Inputs = { time?: string; id?: string }
export type Result = { status: string; [key: string]: unknown }
export type Track = 'caller' | 'agent'

interface Tables {
  workspaces: Workspace
  servers: Server
  agents: Agent
  numbers: { workspaceId: string; number: string; inboundAgentId: string; outboundAgentId: string }
  tools: Tool
  permissions: { workspaceId: string; agentId: string; toolId: string }
  calls: Call
  events: {
    callId: string; eventId: string; sequence: number; status: string; at: Date
    workerId: string | null; epoch: number; detail: string | null
  }
  reports: {
    callId: string; eventId: string; epoch: number; at: Generated<Date>; type: 'transcript' | 'end'
    role: 'user' | 'assistant' | null; text: string | null; confirmed: boolean
    metrics: Record<string, number> | null
  }
  recordings: { callId: string; track: Track }
  operations: {
    callId: string; operationId: string; name: string; at: Generated<Date>
    arguments: Inputs; result: Result
  }
  appointments: {
    id: Generated<string>; workspaceId: string; callId: string; agentId: string; target: string; time: string
  }
}

export type DB = Kysely<Tables>
export type AgentRow = Selectable<Agent>
export type ToolRow = Selectable<Tool>
export type CallRow = Selectable<Call>
export type ServerRow = Selectable<Server>

export function connect(url: string) {
  return new Kysely<Tables>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({ connectionString: url, max: 16, connectionTimeoutMillis: 5000 }),
    }),
    plugins: [new CamelCasePlugin({ maintainNestedObjectKeys: true })],
  })
}

export async function migrate(db: DB, env: Config) {
  await db.transaction().execute(async tx => {
    await sql`select pg_advisory_xact_lock(hashtext('ayerf.backend'))`.execute(tx)
    await sql`create table if not exists backend_migrations(version integer primary key)`.execute(tx)
    const { rows } = await sql`select 1 from backend_migrations where version = 1`.execute(tx)
    if (rows.length) return
    await sql`
      create table workspaces (
        id uuid primary key, name text not null, owner uuid unique, demo boolean not null default false
      );
      create unique index one_demo on workspaces(demo) where demo;
      create table servers (
        workspace_id uuid primary key references workspaces, ari_url text not null,
        ari_user text not null, password text not null, stasis_app text not null, ws_connection_id text not null
      );
      create table agents (
        id uuid primary key, workspace_id uuid not null references workspaces,
        name text not null, instructions text not null, greeting text not null,
        language text not null default 'tr-TR', unique(workspace_id,id)
      );
      create table numbers (
        number text primary key, workspace_id uuid not null references workspaces,
        inbound_agent_id uuid not null, outbound_agent_id uuid not null,
        foreign key (workspace_id,inbound_agent_id) references agents(workspace_id,id),
        foreign key (workspace_id,outbound_agent_id) references agents(workspace_id,id)
      );
      create table tools (
        id uuid primary key, workspace_id uuid not null references workspaces, name text not null,
        kind text not null, description text not null, method text, url text, result_field text, token text,
        unique(workspace_id,name), unique(workspace_id,id)
      );
      create table permissions (
        workspace_id uuid not null, agent_id uuid not null, tool_id uuid not null,
        foreign key (workspace_id,agent_id) references agents(workspace_id,id),
        foreign key (workspace_id,tool_id) references tools(workspace_id,id),
        primary key(agent_id,tool_id)
      );
      create table calls (
        id uuid primary key, workspace_id uuid not null, agent_id uuid not null, agent_name text not null,
        number text not null, target text not null, direction text not null, parent_id uuid unique references calls,
        status text not null default 'requested', sequence integer not null default 0,
        started_at timestamptz not null default now(), answered_at timestamptz, connected_at timestamptz,
        ended_at timestamptz, worker_id text, epoch integer not null default 0,
        foreign key (workspace_id,agent_id) references agents(workspace_id,id)
      );
      create index recent_calls on calls(workspace_id,started_at desc);
      create table events (
        call_id uuid not null references calls, event_id uuid not null, sequence integer not null,
        status text not null, at timestamptz not null, worker_id text, epoch integer not null, detail text,
        primary key(call_id,event_id), unique(call_id,sequence)
      );
      create table reports (
        call_id uuid not null references calls, event_id uuid not null, epoch integer not null,
        at timestamptz not null default now(), type text not null, role text, text text,
        confirmed boolean not null, metrics jsonb, primary key(call_id,event_id)
      );
      create unique index one_end_report on reports(call_id,epoch) where type='end';
      create table recordings (
        call_id uuid not null references calls, track text not null, primary key(call_id,track)
      );
      create table operations (
        call_id uuid not null references calls, operation_id uuid not null, name text not null,
        at timestamptz not null default now(), arguments jsonb not null, result jsonb not null,
        primary key(call_id,operation_id)
      );
      create table appointments (
        id uuid primary key default gen_random_uuid(), workspace_id uuid not null,
        call_id uuid not null references calls, agent_id uuid not null, target text not null, time text not null,
        foreign key(workspace_id,agent_id) references agents(workspace_id,id), unique(workspace_id,agent_id,time)
      );
      insert into backend_migrations values (1)
    `.execute(tx)
    await seed(tx, env)
  })
}

async function seed(db: DB, env: Config) {
  const workspaceId = randomUUID()
  await db.insertInto('workspaces').values({ id: workspaceId, name: 'Ayerf', demo: true }).execute()
  await db.insertInto('servers').values({
    workspaceId, ariUrl: env.ARI_URL, ariUser: env.ARI_USER, stasisApp: env.STASIS_APP,
    wsConnectionId: env.WS_CONNECTION_ID, password: secrets(env.KEK).encrypt(workspaceId, env.ARI_PASSWORD),
  }).execute()
  const tools = [
    ['check_availability', 'Servis randevusu için uygunluğu kontrol et.'],
    ['book_appointment', 'Uygunluğu kontrol edilmiş ve müşteri tarafından açıkça onaylanmış randevuyu kaydet.'],
    ['transfer', 'Müşteri biriyle görüşmek istediğinde insan temsilciye aktar.'],
  ] as const
  const builtins = tools.map(([name, description]) => ({
    workspaceId, id: randomUUID(), name, description, kind: 'builtin' as const,
  }))
  await db.insertInto('tools').values(builtins).execute()
  const agents = [
    {
      name: 'Ece', number: '101', greeting: 'Merhaba, ben Ece. Oto servisine hoş geldiniz. Size nasıl yardımcı olabilirim?',
      instructions: 'Oto servisinde çalışıyorsun. Çalışma saatleri sorulunca o güne ait cümleyi aynen söyle.\nHafta içi sabah dokuzdan akşam altıya kadar açığız.\nPazar günü kapalıyız.\nCumartesi sabah dokuzdan akşam beşe kadar açığız.\n Randevu için önce uygunluğu kontrol et. Tarihi ve saati açıkça söyle, onay aldıktan sonra kaydet. Başarılı kayıt olmadan randevu sözü verme.',
    },
    {
      name: 'Deniz', number: '102', greeting: 'Mağazamıza hoş geldiniz. Ben Deniz. Size nasıl yardımcı olabilirim?',
      instructions: 'Mağaza danışmanısın. Her gün sabah ondan akşam sekize kadar açığız. Randevu hizmeti vermiyoruz. Kargo durumunu yalnızca kargo aracından doğrulayabildiğinde söyle.',
    },
  ]
  for (const { number, ...profile } of agents) {
    const agentId = randomUUID()
    await db.insertInto('agents').values({ ...profile, workspaceId, id: agentId }).execute()
    await db.insertInto('numbers').values({
      number, workspaceId, inboundAgentId: agentId, outboundAgentId: agentId,
    }).execute()
    await db.insertInto('permissions').values(builtins
      .filter(tool => number === '101' || tool.name === 'transfer')
      .map(tool => ({ workspaceId, agentId, toolId: tool.id }))).execute()
  }
}
