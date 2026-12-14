import { randomBytes, timingSafeEqual } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, rename, rm, writeFile } from 'node:fs/promises'
import { connect, createServer, type Socket } from 'node:net'
import path from 'node:path'
import { privateSocketPath } from './socket-port'

const CONNECT_FILE = 'agent-cli.json'
const MAX_DISCOVERY_BYTES = 1024
const MAX_REQUEST_BYTES = 1024 * 1024
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024
const HANDSHAKE_TIMEOUT_MS = 5000
const OPERATIONS = new Set([
  'providers',
  'roles',
  'ls',
  'run',
  'send',
  'inspect',
  'result',
  'wait',
  'logs',
  'stop',
  'archive',
])

export interface AgentCliRequest {
  op: string
  args: Record<string, unknown>
}

interface Discovery {
  version: 1
  socket: string
  token: string
}

type Handler = (request: AgentCliRequest, signal: AbortSignal) => Promise<unknown>

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validSocket(value: unknown): value is string {
  if (typeof value !== 'string' || value.includes('\0')) return false
  if (process.platform === 'win32') {
    const prefix = '\\\\.\\pipe\\kettu-agent-cli-'
    return value.startsWith(prefix) && /^[a-f0-9]{32}$/.test(value.slice(prefix.length))
  }
  return path.isAbsolute(value) && path.basename(value) === 'agent-cli.sock'
}

async function readDiscovery(file: string): Promise<Discovery> {
  const windows = process.platform === 'win32'
  const flags = constants.O_RDONLY | (windows ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK)
  const fd = await open(file, flags)
  try {
    const stat = await fd.stat()
    if (
      !stat.isFile() ||
      (!windows && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()))
    ) {
      throw new Error('Kettu agent connection file is not private.')
    }
    const buffer = Buffer.alloc(MAX_DISCOVERY_BYTES + 1)
    const { bytesRead } = await fd.read(buffer)
    if (bytesRead > MAX_DISCOVERY_BYTES) {
      throw new Error('Invalid Kettu agent connection file.')
    }
    let value: unknown
    try {
      value = JSON.parse(buffer.toString('utf8', 0, bytesRead))
    } catch {
      // JSON parser errors can contain text from the discovery file.
      throw new Error('Invalid Kettu agent connection file.')
    }
    if (
      !record(value) ||
      value.version !== 1 ||
      !validSocket(value.socket) ||
      typeof value.token !== 'string' ||
      !/^[A-Za-z0-9_-]{43}$/.test(value.token)
    ) {
      throw new Error('Invalid Kettu agent connection file.')
    }
    return { version: 1, socket: value.socket, token: value.token }
  } finally {
    await fd.close()
  }
}

function frame(value: unknown, maxBytes: number): Buffer {
  const bytes = Buffer.from(`${JSON.stringify(value)}\n`, 'utf8')
  if (bytes.length > maxBytes) throw new Error('Kettu agent message is too large.')
  return bytes
}

/** One newline-terminated JSON message per direction. JSON escapes newlines inside strings. */
function receive(socket: Socket, maxBytes: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let bytes = 0
    const cleanup = (): void => {
      socket.off('data', data)
      socket.off('error', closed)
      socket.off('close', closed)
    }
    const closed = (): void => {
      cleanup()
      reject(new Error('Kettu agent connection closed.'))
    }
    const data = (chunk: Buffer): void => {
      bytes += chunk.length
      const newline = chunk.indexOf(10)
      if (bytes > maxBytes || (newline !== -1 && newline !== chunk.length - 1)) {
        cleanup()
        reject(new Error('Invalid Kettu agent message.'))
        return
      }
      chunks.push(chunk)
      if (newline === -1) return
      cleanup()
      try {
        resolve(JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')))
      } catch {
        reject(new Error('Invalid Kettu agent message.'))
      }
    }
    socket.on('data', data)
    socket.on('error', closed)
    socket.on('close', closed)
  })
}

/** Connects a CLI invocation to the host whose data directory published the endpoint. */
export async function callAgentCli(dataDir: string, request: AgentCliRequest): Promise<unknown> {
  let target: Discovery
  try {
    target = await readDiscovery(path.join(dataDir, CONNECT_FILE))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error('Kettu agent endpoint is unavailable. Start the selected Kettu host.', {
        cause: error,
      })
    }
    throw new Error('Kettu agent connection file is invalid or inaccessible.', { cause: error })
  }
  const message = frame({ ...request, token: target.token }, MAX_REQUEST_BYTES)
  const socket = connect(target.socket)
  socket.on('error', () => {})
  const timeout = setTimeout(() => socket.destroy(), HANDSHAKE_TIMEOUT_MS)
  socket.once('connect', () => {
    clearTimeout(timeout)
    socket.write(message)
  })
  try {
    const response = await receive(socket, MAX_RESPONSE_BYTES)
    if (record(response)) {
      if (response.ok === true && Object.hasOwn(response, 'result')) return response.result
      if (response.ok === false && typeof response.error === 'string') {
        throw new Error(response.error)
      }
    }
    throw new Error('Invalid Kettu agent response.')
  } finally {
    clearTimeout(timeout)
    socket.destroy()
  }
}

/** A restricted, OS-local endpoint for the CLI. The desktop window port stays separate. */
export async function startAgentCliServer(
  dataDir: string,
  handler: Handler,
): Promise<() => Promise<void>> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const endpoint = await privateSocketPath('agent-cli')
  const token = randomBytes(32).toString('base64url')
  const key = Buffer.from(token, 'utf8')
  const file = path.join(dataDir, CONNECT_FILE)
  const temp = `${file}.${randomBytes(8).toString('hex')}.tmp`
  const sockets = new Set<Socket>()
  const server = createServer((socket) => {
    sockets.add(socket)
    const abort = new AbortController()
    const timeout = setTimeout(() => socket.destroy(), HANDSHAKE_TIMEOUT_MS)
    socket.on('error', () => {})
    socket.once('close', () => {
      clearTimeout(timeout)
      sockets.delete(socket)
      abort.abort()
    })
    const send = (response: unknown): void => {
      if (!socket.destroyed) socket.end(frame(response, MAX_RESPONSE_BYTES))
    }
    const serve = async (): Promise<void> => {
      const input = await receive(socket, MAX_REQUEST_BYTES)
      clearTimeout(timeout)
      const supplied =
        record(input) && typeof input.token === 'string' && input.token.length === token.length
          ? Buffer.from(input.token, 'utf8')
          : null
      if (!supplied || supplied.length !== key.length || !timingSafeEqual(supplied, key)) {
        throw new Error('Kettu agent authentication failed.')
      }
      if (
        !record(input) ||
        Object.keys(input).length !== 3 ||
        typeof input.op !== 'string' ||
        !OPERATIONS.has(input.op) ||
        !record(input.args)
      ) {
        throw new Error('Unknown or invalid Kettu agent request.')
      }
      if (abort.signal.aborted || socket.destroyed) return
      const result = await handler({ op: input.op, args: input.args }, abort.signal)
      send({ ok: true, result: result ?? null })
    }
    void serve().catch((error: unknown) => {
      clearTimeout(timeout)
      const message = error instanceof Error ? error.message : 'Kettu agent request failed.'
      send({ ok: false, error: message.replaceAll(token, '[redacted]').slice(0, 8192) })
    })
  })
  // A stalled client holds one connection, including while waiting for an agent turn.
  server.maxConnections = 32
  let stopping: Promise<void> | undefined
  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()))
      for (const socket of sockets) socket.destroy()
      await closed
      try {
        if ((await readDiscovery(file).catch(() => null))?.token === token) {
          await rm(file, { force: true })
        }
      } finally {
        await endpoint.remove()
      }
    })()
    return stopping
  }
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(endpoint.path, () => {
        server.off('error', reject)
        resolve()
      })
    })
    server.on('error', () => void stop().catch(() => {}))
    const published: Discovery = { version: 1, socket: endpoint.path, token }
    await writeFile(temp, JSON.stringify(published), { mode: 0o600, flag: 'wx' })
    await rename(temp, file)
    return stop
  } catch (error) {
    await Promise.allSettled([rm(temp, { force: true }), stop()])
    throw error
  }
}
