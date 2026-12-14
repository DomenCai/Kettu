import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { callAgentCli } from '@shared/agent-cli-ipc'
import { startTestHost, type TestHost } from '../testing/harness'
import { USER_ROLES_DIR } from '../roles/service'

let host: TestHost

beforeEach(async () => {
  host = await startTestHost()
})

afterEach(async () => {
  await host.stop()
})

async function call(op: string, args: Record<string, unknown>) {
  return (await callAgentCli(host.dir, { op, args })) as Record<string, unknown>
}

function run(prompt: string) {
  return call('run', { agent: 'fake-agent', project: host.project, prompt, wait: true, timeout: 8 })
}

it('uses local roles without exposing the role body or substituting unsupported permissions', async () => {
  const dir = path.join(host.dir, USER_ROLES_DIR)
  await mkdir(dir, { recursive: true })
  await writeFile(
    path.join(dir, 'reviewer.md'),
    '---\nagent: fake-agent\nmode: read-only\n---\nPrivate instructions.',
  )
  const catalog = await call('roles', {})
  expect(catalog.roles).toContainEqual(
    expect.objectContaining({ id: 'reviewer', mode: 'read-only' }),
  )
  expect(JSON.stringify(catalog)).not.toContain('Private instructions.')
  await expect(
    call('run', { project: host.project, role: 'reviewer', prompt: 'hello' }),
  ).rejects.toThrow(/read-only/)
  expect(await call('ls', { project: host.project })).toEqual({ sessions: [] })
})

it('separates CLI ownership from the desktop and rejects caller-supplied identities', async () => {
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')
  expect(await call('inspect', { id })).toMatchObject({ id, started_by_you: false })
  for (const op of ['send', 'stop', 'archive']) {
    await expect(call(op, op === 'send' ? { id, text: 'hello' } : { id })).rejects.toThrow(
      /Only sessions/,
    )
  }
  await expect(call('run', { prompt: 'test', startedBy: id })).rejects.toThrow(/Unexpected/)
  await expect(call('ls', { host: 'other' })).rejects.toThrow(/Unexpected/)
})

it('refuses to archive a CLI session containing a desktop-owned sub-session', async () => {
  const window = host.connect()
  const parent = await run('Start a project')
  const id = String(parent.id)
  const child = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: host.project,
    parentId: id,
  })
  await window.open(child.id)
  await window.untilStatus(child.id, 'ready')
  await expect(call('archive', { id })).rejects.toThrow(/sub-session/)
  expect(await call('inspect', { id })).toMatchObject({ archived: false })
  expect(await call('inspect', { id: child.id })).toMatchObject({
    parent_id: id,
    archived: false,
    started_by_you: false,
    status: 'ready',
  })
}, 15000)

it('waits for the requested submission and keeps prior replies separate', async () => {
  const window = host.connect()
  const first = await run('Hello')
  expect(first).toMatchObject({ status: 'completed', last_reply: expect.any(String) })
  const { id, turn } = first
  expect(await window.request('sessions.list', {})).toContainEqual(expect.objectContaining({ id }))
  const sent = await call('send', { id, text: '/error' })
  expect(sent.turn).not.toEqual(turn)
  const failed = await call('wait', { id, turn: sent.turn, timeout: 8 })
  expect(failed.status).toBe('failed')
  expect(failed.last_reply).toBeUndefined()
  expect(await call('result', { id, turn })).toMatchObject({
    status: 'completed',
    last_reply: first.last_reply,
  })
}, 20000)

it('surfaces a pending approval without answering it', async () => {
  const pending = await run('/permission')
  expect(pending.status).toBe('awaiting_permission')
  expect(await call('stop', { id: pending.id })).toMatchObject({ id: pending.id })
}, 15000)

it('rejects a prepared child when its CLI parent has already been archived', async () => {
  const window = host.connect()
  const { id } = await run('Start here')
  await call('archive', { id })
  const params = { agentId: 'fake-agent' as const, projectPath: host.project, parentId: String(id) }
  const prepared = await window.request('sessions.prepare', params)
  await expect(
    window.request('sessions.create', {
      ...params,
      preparedId: prepared.id,
      prompt: [{ type: 'text', text: 'Start' }],
    }),
  ).rejects.toThrow(/parent session/)
}, 15000)

it.each([
  ['/out-of-credit', 'Topped up'],
  ['/auth-required', 'Signed in again'],
])(
  'updates the original CLI outcome on retry after %s',
  async (scenario, answer) => {
    const window = host.connect()
    const { id, turn, status } = await run(scenario)
    expect(status).toBe('failed')
    if (scenario === '/auth-required') {
      await window.request('agents.authenticate', { agentId: 'fake-agent', methodId: 'fake-login' })
    }
    await window.request('sessions.retry', { sessionId: String(id) })
    expect(await call('wait', { id, turn, timeout: 5 })).toMatchObject({
      status: 'completed',
      last_reply: expect.stringContaining(answer),
    })
  },
  15000,
)

it('keeps queued prompts separate and leaves timed out work running', async () => {
  const { id, turn } = await call('run', {
    agent: 'fake-agent',
    project: host.project,
    prompt: '/cancel',
  })
  const second = await call('send', { id, text: 'next' })
  expect(second.delivered).toBe('queued')
  expect(await call('wait', { id, turn: second.turn, timeout: 1 })).toMatchObject({
    status: 'timeout',
  })
  expect(await call('inspect', { id })).toMatchObject({ status: 'running' })
  await call('stop', { id })
  expect(await call('wait', { id, turn, timeout: 5 })).toMatchObject({ status: 'cancelled' })
}, 15000)

it('preserves a completed CLI reply after an agent reports separate background work', async () => {
  const { id, turn, last_reply } = await run('/requests --then 600')
  expect(last_reply).toContain('One request answers this')
  await expect
    .poll(async () => (await call('inspect', { id })).last_reply)
    .toContain('The background task finished')
  expect(await call('result', { id, turn })).toMatchObject({
    status: 'completed',
    last_reply,
  })
}, 15000)

it('reports that a queued CLI prompt is blocked when the preceding turn fails', async () => {
  const { id, turn } = await call('run', {
    agent: 'fake-agent',
    project: host.project,
    prompt: '/error --hold 800',
  })
  if (typeof id !== 'string') throw new Error('Expected a CLI session ID')
  const pending = await call('send', { id, text: 'Next prompt' })
  expect(pending.delivered).toBe('queued')
  expect(await call('wait', { id, turn, timeout: 4 })).toMatchObject({ status: 'failed' })
  expect(await call('wait', { id, turn: pending.turn, timeout: 2 })).toMatchObject({
    status: 'blocked',
    queued: true,
    error: expect.any(String),
  })
  const window = host.connect()
  await window.request('sessions.resumeQueue', { sessionId: id })
  expect(await call('wait', { id, turn: pending.turn, timeout: 5 })).toMatchObject({
    status: 'completed',
    last_reply: expect.any(String),
  })
}, 15000)
