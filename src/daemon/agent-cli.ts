import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { callAgentCli } from '@shared/agent-cli-ipc'
import { productName } from '../../package.json'
import type { AgentCommand } from './agent-args'
import { dataPath, type DataPathInput } from './paths'

function desktopDataPath({ platform, home, env, cwd }: DataPathInput): string {
  const override = env.KETTU_USER_DATA?.trim()
  if (override) return path.resolve(cwd, override)

  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', productName)
  if (platform === 'win32') {
    return path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), productName)
  }
  const config = env.XDG_CONFIG_HOME?.trim()
  return path.join(
    config && path.isAbsolute(config) ? config : path.join(home, '.config'),
    productName,
  )
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
}

function agentOutput(op: AgentCommand['op'], value: unknown, json: boolean): string {
  if (json) return `${JSON.stringify(value)}\n`

  const {
    id,
    status,
    last_reply: reply,
    turn,
    turns,
    mode,
    mode_lowered: modeLowered,
    requested_mode: requestedMode,
    error,
  } = asRecord(value)
  if (op === 'result' && typeof reply === 'string') return `${stripVTControlCharacters(reply)}\n`
  if (op === 'logs' && Array.isArray(turns)) {
    const history = turns.map((item: unknown) => asRecord(item).text)
    if (history.every((line) => typeof line === 'string')) {
      return history.length === 0 ? '' : `${stripVTControlCharacters(history.join('\n\n'))}\n`
    }
  }
  if ((op === 'run' || op === 'send' || op === 'wait') && typeof id === 'string') {
    const modeId = typeof mode === 'string' ? mode : asRecord(mode).id
    const modeText =
      typeof modeId === 'string'
        ? `mode ${modeId}${
            modeLowered
              ? typeof requestedMode === 'string'
                ? ` (requested ${requestedMode})`
                : ' (lowered)'
              : ''
          }`
        : null
    const details = [
      typeof status === 'string' ? status : null,
      typeof turn === 'string' ? `turn ${turn}` : null,
      modeText,
    ].filter(Boolean)
    const heading = details.length ? `${id} (${details.join(', ')})` : id
    const body = typeof error === 'string' ? error : reply
    return `${stripVTControlCharacters(typeof body === 'string' ? `${heading}\n${body}` : heading)}\n`
  }
  return `${JSON.stringify(value, null, 2)}\n`
}

export async function runAgentCommand(
  command: AgentCommand,
  input: DataPathInput,
  write: (text: string) => void,
): Promise<number> {
  const { op, promptFile } = command
  const args = { ...command.args }
  if (promptFile !== undefined) {
    const prompt = await readFile(path.resolve(input.cwd, promptFile), 'utf8')
    if (!prompt.trim()) throw new Error('The prompt file is blank')
    args[op === 'run' ? 'prompt' : 'text'] = prompt
  }
  if (op === 'run' || op === 'ls') args.project ??= input.cwd

  const dataDir = command.daemon ? dataPath(input) : desktopDataPath(input)
  const value = await callAgentCli(dataDir, { op, args })
  write(agentOutput(op, value, command.json))

  const { status } = asRecord(value)
  if (op !== 'wait' && args.wait !== true) return 0
  if (status === 'awaiting_permission') return 4
  if (status === 'timeout') return 124
  return status === 'completed' ? 0 : 1
}
