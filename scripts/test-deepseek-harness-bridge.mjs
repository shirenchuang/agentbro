import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

test('the installed Harness endpoint carries activity and withdraws only the ended approval', { timeout: 8_000 }, async (t) => {
  const windows = process.platform === 'win32'
  const directory = await mkdtemp(join(windows ? tmpdir() : '/tmp', 'ab-dsh-'))
  const connections = new Set()
  const messages = new EventEmitter()
  const endpoint = join(directory, 'hook.sock')
  const oldEndpoint = process.env.AGENTBRO_HOOK_SOCKET
  let dispose = () => {}
  const server = createServer(socket => {
    connections.add(socket)
    socket.once('close', () => connections.delete(socket))
    createInterface({ input: socket }).once('line', line => {
      const payload = JSON.parse(line)
      messages.emit(payload.session_id + ':' + payload.event, socket)
      if (payload.event !== 'permission_request') socket.end()
    })
  })
  t.after(async () => {
    dispose()
    for (const socket of connections) socket.destroy()
    await new Promise(resolve => server.close(resolve))
    if (oldEndpoint === undefined) delete process.env.AGENTBRO_HOOK_SOCKET
    else process.env.AGENTBRO_HOOK_SOCKET = oldEndpoint
    await rm(directory, { recursive: true, force: true })
  })

  server.listen(windows ? { host: '127.0.0.1', port: 0 } : endpoint)
  await once(server, 'listening')
  process.env.AGENTBRO_HOOK_SOCKET = join(directory, 'other.sock')
  await writeFile(join(directory, 'package.json'), JSON.stringify({
    type: 'module',
    ...(windows ? { agentbroHookPort: server.address().port } : { agentbroHookSocket: endpoint }),
  }))
  const plugin = join(directory, 'index.js')
  await copyFile(new URL('../src-tauri/src/agents/deepseek_harness_bridge.js', import.meta.url), plugin)
  const { apply } = await import(pathToFileURL(plugin).href)
  const handlers = new Map()
  apply({
    on: (event, handler) => handlers.set(event, handler),
    effect: setup => { dispose = setup() },
  })

  const event = (id, type) =>
    once(messages, 'deepseek-harness:' + id + ':' + type, { signal: AbortSignal.timeout(2_000) })
  const turn = (session, type, data) => handlers.get('session/event')(session, { type, data })
  const request = (session, next) => handlers.get('approval/request')({
    agent: { session }, toolName: 'test', reason: 'Test approval',
  }, next)
  const fallback = () => 'unavailable'
  const first = { id: 'first' }
  const second = { id: 'second' }

  const firstEvent = event(first.id, 'permission_request')
  const secondEvent = event(second.id, 'permission_request')
  const firstResult = request(first, fallback)
  const secondResult = request(second, fallback)
  const [[firstSocket], [secondSocket]] = await Promise.all([firstEvent, secondEvent])
  assert.equal(await request(first, fallback), 'unavailable')

  const disconnected = once(firstSocket, 'close', {
    signal: AbortSignal.timeout(2_000),
  })
  const finished = event(first.id, 'turn_end')
  const nextEvent = event(first.id, 'permission_request')
  turn(first, 'turn/end', { reason: { kind: 'aborted' } })
  turn(first, 'turn/start')
  const nextResult = request(first, fallback)
  secondSocket.end('{"decision":"deny"}\n')
  assert.equal(await secondResult, 'rejected')
  const [[nextSocket]] = await Promise.all([nextEvent, disconnected, finished])
  assert.equal(await firstResult, 'cancelled')
  assert.equal(await request(first, fallback), 'unavailable')
  nextSocket.end('{"decision":"allow"}\n')
  assert.equal(await nextResult, 'allowed-once')
})
