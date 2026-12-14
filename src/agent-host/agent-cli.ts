import { randomUUID } from 'node:crypto'
import type { AgentCliRequest } from '@shared/agent-cli-ipc'
import { AGENT_CLI_STARTER } from '@shared/external-mcp'
import type { Caller } from './artifacts/tools'
import type { SessionTools } from './session-tools'
import type { SessionManager } from './sessions'

type Fields = Record<string, unknown>

const commands = {
  providers: ['agent'],
  roles: [],
  run: [
    'project',
    'prompt',
    'agent',
    'model',
    'role',
    'effort',
    'service_tier',
    'mode',
    'title',
    'worktree',
    'wait',
    'timeout',
  ],
  ls: ['project', 'include_archived'],
  inspect: ['id'],
  send: ['id', 'text', 'wait', 'timeout'],
  result: ['id', 'turn'],
  wait: ['id', 'turn', 'timeout', 'wait'],
  logs: ['id', 'before_turn', 'limit'],
  stop: ['id'],
  archive: ['id'],
} satisfies Record<string, string[]>

type Sessions = Pick<
  SessionManager,
  'sessionInfo' | 'summary' | 'cliTurn' | 'firstHeld' | 'pendingInterSessionOf' | 'lastReply'
>

function validate({ op, args }: AgentCliRequest): void {
  if (!Object.hasOwn(commands, op)) throw new Error('Unknown agent command')
  const allowed: string[] = commands[op as keyof typeof commands]
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) throw new Error('Unexpected agent command argument: ' + key)
  }
  if (allowed.includes('id') && (typeof args.id !== 'string' || !args.id.trim())) {
    throw new Error('A full session ID is required')
  }
  if ('turn' in args && (typeof args.turn !== 'string' || !args.turn.trim()))
    throw new Error('Invalid turn')
  if ('wait' in args && typeof args.wait !== 'boolean') throw new Error('Invalid wait flag')
  if (
    'timeout' in args &&
    (typeof args.timeout !== 'number' ||
      !Number.isSafeInteger(args.timeout) ||
      args.timeout < 1 ||
      args.timeout > 2147483)
  ) {
    throw new Error('Invalid wait timeout')
  }
}

export class AgentCli {
  private readonly waiters = new Map<string, Set<() => void>>()

  constructor(
    private readonly sessions: Sessions,
    private readonly tools: Pick<SessionTools, 'call'>,
  ) {}

  changed(id: string): void {
    for (const wake of this.waiters.get(id) ?? []) wake()
  }

  private visible(id: string) {
    const session = this.sessions.sessionInfo(id)
    if (session?.origin !== 'user') throw new Error('No visible session with this ID')
    return session
  }

  async call(request: AgentCliRequest, signal: AbortSignal): Promise<Fields> {
    validate(request)
    const { op, args } = request
    const { wait, timeout, turn, ...input } = args
    const id = input.id as string
    if (id) {
      const session = this.visible(id)
      if (['send', 'stop', 'archive'].includes(op) && session.startedBy !== AGENT_CLI_STARTER) {
        throw new Error('Only sessions created by the CLI can be changed')
      }
    }
    const caller: Caller = {
      sessionId: randomUUID(),
      project: '',
      external: { starterId: AGENT_CLI_STARTER, label: 'Kettu CLI', transport: 'cli' },
    }
    const invoke = async (name: string, values = input): Promise<Fields> => {
      const reply = await this.tools.call(caller, name, values)
      const data = reply.structuredContent
      if (reply.isError || !data) throw new Error(String(data?.message ?? 'Session command failed'))
      return data
    }
    const seconds = typeof timeout === 'number' ? timeout : 540
    switch (op) {
      case 'providers':
      case 'roles': {
        const catalog = await invoke('list_agents')
        return op === 'roles' ? { roles: catalog.roles } : { agents: catalog.agents }
      }
      case 'ls': {
        const data = await invoke('list_sessions')
        const sessions = (data.sessions as { id: string }[]).filter(
          (s) => this.sessions.sessionInfo(s.id)?.origin === 'user',
        )
        return { sessions }
      }
      case 'inspect':
        return invoke('get_session')
      case 'logs':
        return invoke('read_session_history')
      case 'stop':
        return invoke('stop_session', { id, cascade: false })
      case 'archive':
        return invoke('archive_session')
      case 'run':
      case 'send': {
        const issued = await invoke(op === 'run' ? 'start_session' : 'send_message')
        if (typeof issued.id !== 'string') throw new Error('No session was created')
        const submitted = { ...issued, turn: caller.sessionId }
        if (!wait) return submitted
        return { ...submitted, ...(await this.wait(issued.id, caller.sessionId, seconds, signal)) }
      }
      case 'wait':
        return this.wait(id, turn as string | undefined, seconds, signal)
      case 'result':
        return this.outcome(id, turn as string | undefined)
      default:
        throw new Error('Unknown agent command')
    }
  }

  private async outcome(id: string, requested?: string): Promise<Fields> {
    const info = this.visible(id)
    const summary = this.sessions.summary(id)
    const pending = this.sessions.pendingInterSessionOf(id)
    const turn = requested ?? pending.at(-1)?.from?.cliTurn
    const result = (status: string, fields?: Fields) => ({ id, turn, status, ...fields })
    const blocked =
      this.sessions.firstHeld(id) ||
      info.status === 'awaiting_permission' ||
      summary.permissionCount > 0
    const worktree = summary.worktree
    const active =
      info.status === 'running' ||
      info.status === 'starting' ||
      (!summary.lastTurn && (worktree?.state === 'setup' || worktree?.state === 'creating'))
    const waiting = () => result(blocked ? 'awaiting_permission' : 'running')
    if (turn && pending.some((item) => item.from?.cliTurn === turn)) {
      const last = summary.lastTurn
      if (
        !active &&
        !blocked &&
        (info.status === 'failed' ||
          info.status === 'auth_required' ||
          last?.reason === 'failed' ||
          last?.reason === 'limit' ||
          summary.interrupted)
      ) {
        return result('blocked', {
          queued: true,
          error: info.error ?? last?.error ?? 'Resume the session in Kettu to deliver this prompt.',
        })
      }
      return waiting()
    }
    if (!turn && (blocked || active)) return waiting()
    if (turn) {
      const match = await this.sessions.cliTurn(id, turn)
      if (!match) {
        if (blocked || info.status === 'starting') return waiting()
        if (info.status === 'failed' || info.status === 'auth_required')
          return result('failed', { error: info.error ?? info.status })
        return result('cancelled', { error: 'Turn not found or no longer queued' })
      }
      if (match.reason === 'cancelled') return result('cancelled')
      if (match.reason && match.reason !== 'end_turn')
        return result('failed', { error: match.error ?? match.reason })
      if (!match.settled && match.latest && (blocked || active)) return waiting()
      if (match.reason === 'end_turn') return result('completed', { last_reply: match.reply })
      if (!match.latest)
        return result('failed', { error: 'Turn ended without a completion record' })
    }
    const last = summary.lastTurn
    if (last?.reason === 'cancelled' || summary.interrupted) return result('cancelled')
    if (
      info.status === 'failed' ||
      info.status === 'auth_required' ||
      (last && last.reason !== 'end_turn')
    ) {
      return result('failed', { error: info.error ?? last?.error ?? last?.reason ?? info.status })
    }
    if (!last) return result('failed', { error: worktree?.failure?.message ?? 'No finished turn' })
    return result('completed', { last_reply: await this.sessions.lastReply(id) })
  }

  private async wait(
    id: string,
    turn: string | undefined,
    seconds: number,
    signal: AbortSignal,
  ): Promise<Fields> {
    turn ??= this.sessions.pendingInterSessionOf(id).at(-1)?.from?.cliTurn
    const listeners = this.waiters.get(id) ?? new Set<() => void>()
    this.waiters.set(id, listeners)
    let next = Promise.withResolvers<void>()
    const wake = () => next.resolve()
    listeners.add(wake)
    signal.addEventListener('abort', wake)
    const deadline = AbortSignal.timeout(seconds * 1000)
    deadline.addEventListener('abort', wake)
    try {
      for (;;) {
        signal.throwIfAborted()
        if (deadline.aborted) return { id, turn, status: 'timeout' }
        // Subscribe before reading so a turn ending during a store read cannot be missed.
        const state = await this.outcome(id, turn)
        if (state.status !== 'running') return state
        await next.promise
        next = Promise.withResolvers<void>()
      }
    } finally {
      signal.removeEventListener('abort', wake)
      deadline.removeEventListener('abort', wake)
      listeners.delete(wake)
      if (!listeners.size) this.waiters.delete(id)
    }
  }
}
