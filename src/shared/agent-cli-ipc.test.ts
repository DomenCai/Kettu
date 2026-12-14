import { chmod, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { connect } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { callAgentCli, startAgentCliServer, type AgentCliRequest } from './agent-cli-ipc'

const cleanup: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop()
})

async function setup(
  handler = vi.fn<(request: AgentCliRequest, signal: AbortSignal) => Promise<{ id: string }>>(
    async () => ({ id: 'session-id' }),
  ),
) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-cli-test-'))
  cleanup.push(() => rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'agent-cli.json')
  const stop = await startAgentCliServer(dir, handler)
  cleanup.push(stop)
  const discovery = JSON.parse(await readFile(file, 'utf8')) as { socket: string; token: string }
  return { dir, file, discovery, stop, handler }
}

function raw(socketPath: string, message: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath)
    let response = ''
    socket.once('connect', () => socket.write(message))
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => (response += chunk))
    socket.on('error', reject)
    socket.on('close', () => resolve(response))
  })
}

describe('agent CLI IPC', () => {
  it('dispatches the request to the selected host and removes its discovery on stop', async () => {
    const { dir, file, stop, handler } = await setup()
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600)
    const request = { op: 'run', args: { prompt: 'one\ntwo' } }
    await expect(callAgentCli(dir, request)).resolves.toEqual({ id: 'session-id' })
    expect(handler).toHaveBeenCalledExactlyOnceWith(request, expect.any(AbortSignal))
    await stop()
    await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(callAgentCli(dir, request)).rejects.toThrow('endpoint is unavailable')
  })

  it('rejects an invalid token, arbitrary methods and oversized messages before dispatch', async () => {
    const { dir, discovery, handler } = await setup()
    const unauthenticated = JSON.stringify({ token: 'a'.repeat(43), op: 'run', args: {} })
    await expect(raw(discovery.socket, unauthenticated + '\n')).resolves.toContain(
      'authentication failed',
    )
    await expect(callAgentCli(dir, { op: 'sessions.prompt', args: {} })).rejects.toThrow(
      'Unknown or invalid Kettu agent request',
    )
    await expect(raw(discovery.socket, 'x'.repeat(1024 * 1024 + 1) + '\n')).resolves.toContain(
      'Invalid Kettu agent message',
    )
    expect(handler).not.toHaveBeenCalled()
  })

  it.skipIf(process.platform === 'win32')('refuses discovery readable by other users', async () => {
    const { dir, file, handler } = await setup()
    try {
      await chmod(file, 0o644)
      await expect(callAgentCli(dir, { op: 'ls', args: {} })).rejects.toThrow('inaccessible')
    } finally {
      await chmod(file, 0o600)
    }
    expect(handler).not.toHaveBeenCalled()
  })

  it('aborts ongoing work on client disconnect', async () => {
    const ready = Promise.withResolvers<void>()
    const aborted = Promise.withResolvers<void>()
    const stop = vi.fn(async (_request: AgentCliRequest, signal: AbortSignal) => {
      ready.resolve()
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()))
      aborted.resolve()
      return { id: 'session-id' }
    })
    const { discovery } = await setup(stop)
    const socket = connect(discovery.socket)
    try {
      socket.write(JSON.stringify({ token: discovery.token, op: 'wait', args: {} }) + '\n')
      await ready.promise
    } finally {
      socket.destroy()
    }
    await aborted.promise
  })
})
