import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createTcpServer } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'

const answer = 'AgentBro native fixture answer'
const password = 'isolated-agentbro-fixture'
const authorization = 'Basic ' + Buffer.from('opencode:' + password).toString('base64')

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}

async function waitFor(read, description, timeout = 30_000) {
  const deadline = Date.now() + timeout
  do {
    const value = read()
    if (value) return value
    await delay(35)
  } while (Date.now() < deadline)
  throw new Error('Timed out waiting for ' + description)
}

function completionProvider(waitForTurn, reply) {
  return createHttpServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks))
    if (request.url !== '/v1/chat/completions' || body.model !== 'echo'
      || request.headers.authorization !== 'Bearer local-fixture') {
      response.writeHead(400).end('Unexpected fixture model request')
      return
    }
    await waitForTurn()
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    for (const [delta, finish] of [[{ role: 'assistant', content: reply }, null], [{}, 'stop']]) {
      const frame = {
        id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'echo',
        choices: [{ index: 0, delta, finish_reason: finish }],
      }
      response.write('data: ' + JSON.stringify(frame) + '\n\n')
    }
    response.end('data: [DONE]\n\n')
  })
}

export async function testOpenCodeHook(binary, profile, fixtureEnv, modern, bridge, configure) {
  const observed = []
  const sockets = new Set()
  const hook = createTcpServer((socket) => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.once('close', () => sockets.delete(socket))
    socket.setEncoding('utf8')
    let message = ''
    function readHook(data) {
      message += data
      const end = message.indexOf('\n')
      if (end < 0) return
      socket.off('data', readHook)
      observed.push({ payload: JSON.parse(message.slice(0, end)), socket })
    }
    socket.on('data', readHook)
  })
  let releaseProvider
  let paused
  const pauseProvider = () => { paused = new Promise((resolve) => { releaseProvider = resolve }) }
  if (modern) pauseProvider()
  const provider = completionProvider(() => paused, answer)
  const previousProvider = completionProvider(() => paused, 'Reply from the previous provider')
  const portReservation = createTcpServer()
  const stream = new AbortController()
  let processExited
  let child
  let logs = ''
  try {
    const hookPort = await listen(hook)
    const providerPort = await listen(provider)
    const previousProviderPort = await listen(previousProvider)
    const serverPort = await listen(portReservation)
    await new Promise((resolve) => portReservation.close(resolve))
    const directories = ['Project 一', 'Project 二'].map((name) => {
      const directory = join(profile, name)
      mkdirSync(directory)
      return realpathSync.native(directory)
    })
    const isolatedHome = join(profile, 'home')
    mkdirSync(isolatedHome)
    const env = {
      ...fixtureEnv,
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      AGENTBRO_HOOK_SOCKET: join(isolatedHome, 'no-live-socket'),
      AGENTBRO_HOOK_PORT: String(hookPort),
      AGENTBRO_OPENCODE_TEST_BRIDGE: bridge,
      AGENTBRO_OPENCODE_SWITCH_ENDPOINT: 'http://127.0.0.1:' + providerPort + '/v1',
      OPENCODE_PASSWORD: password,
      OPENCODE_SERVER_PASSWORD: password,
      OPENCODE_DISABLE_AUTOUPDATE: 'true',
      OPENCODE_DISABLE_MODELS_FETCH: 'true',
      OPENCODE_DISABLE_DEFAULT_PLUGINS: 'true',
      AGENTBRO_FIXTURE_KEY: 'local-fixture',
    }
    const config = join(env.XDG_CONFIG_HOME, 'opencode')
    mkdirSync(config, { recursive: true })
    if (!modern) {
      // V1 waits for the config directory's dependencies even for plugins without imports from npm.
      mkdirSync(join(config, 'node_modules'))
      writeFileSync(join(config, 'package-lock.json'), JSON.stringify({
        packages: { '': { dependencies: { '@opencode-ai/plugin': '1.19.6' } } },
      }))
    }
    const baseURL = 'http://127.0.0.1:' + previousProviderPort + '/v1'
    const models = { echo: { name: 'Fixture Echo' } }
    const settings = { provider: { fixture: { npm: '@ai-sdk/openai-compatible', name: 'Fixture', options: { baseURL, apiKey: 'local-fixture' }, models } } }
    if (modern) {
      settings.providers = { fixture: { env: ['AGENTBRO_FIXTURE_KEY'], package: '@opencode/ai/providers/openai-compatible', settings: { baseURL }, models } }
    }
    writeFileSync(join(config, 'opencode.json'), JSON.stringify(settings))
    writeFileSync(join(config, 'opencode.jsonc'), '{\n  // Preserve higher-priority user settings.\n  "model": "fixture/echo",\n}\n')
    configure(env)

    child = spawn(binary, ['--print-logs', 'serve', '--hostname', '127.0.0.1', '--port', String(serverPort)], {
      cwd: directories[0], env, windowsHide: true,
    })
    child.stdout.setEncoding('utf8').on('data', (data) => { logs += data })
    child.stderr.setEncoding('utf8').on('data', (data) => { logs += data })
    processExited = once(child, 'exit').catch(() => {})
    await waitFor(() => {
      if (child.exitCode !== null) throw new Error('OpenCode exited early')
      return logs.includes('127.0.0.1:' + serverPort)
    }, 'OpenCode server to listen')

    const base = 'http://127.0.0.1:' + serverPort
    async function rpc(directory, route, body) {
      const location = new URLSearchParams({ [modern ? 'location[directory]' : 'directory']: directory })
      const response = await fetch(base + route + '?' + location, {
        headers: { 'Content-Type': 'application/json', Authorization: authorization },
        body: body === undefined ? undefined : JSON.stringify(body),
        method: body === undefined ? 'GET' : 'POST',
        signal: AbortSignal.timeout(60_000),
      })
      const text = await response.text()
      assert.ok(response.ok, route + ' returned ' + response.status + ' ' + text)
      return text ? JSON.parse(text) : undefined
    }
    const prefix = modern ? '/api/session' : '/session'
    async function createSession(directory) {
      const created = await rpc(directory, prefix, modern ? {
        title: 'AgentBro Hook fixture',
        location: { directory },
        model: { providerID: 'fixture', id: 'echo' },
        permissions: [{ action: 'agentbro_fixture', resource: 'demo', effect: 'ask' }],
      } : { title: 'AgentBro Hook fixture' })
      return modern ? created.data.id : created.id
    }
    const eventsFor = (id) => observed.filter(({ payload }) => payload.session_id === 'opencode-' + id)
    const hooksFor = (id) => eventsFor(id).map(({ payload }) => payload)
    async function prompt(directory, id, message) {
      return rpc(directory, prefix + '/' + id + (modern ? '/prompt' : '/message'), modern
        ? { text: message }
        : { parts: [{ type: 'text', text: message }], model: { providerID: 'fixture', modelID: 'echo' } })
    }

    const [workspace, otherWorkspace] = directories
    if (modern) {
      await rpc(workspace, '/api/plugin')
      await rpc(otherWorkspace, '/api/plugin')
    }
    const id = await createSession(workspace)
    const initial = prompt(workspace, id, 'AgentBro fixture first prompt')
    if (modern) {
      await initial
      const replies = new Map()
      const connection = await fetch(base + '/api/event?types=permission.replied', {
        headers: { Authorization: authorization },
        signal: stream.signal,
      })
      assert.ok(connection.ok)
      const lines = createInterface({ input: Readable.fromWeb(connection.body) })
      let streamReady = false
      const pendingStream = (async () => {
        for await (const line of lines) {
          if (!line.startsWith('data:')) continue
          const event = JSON.parse(line.slice(5))
          if (event.type === 'server.connected') streamReady = true
          if (event.type === 'permission.replied') replies.set(event.data.requestID, event.data)
        }
      })().catch((error) => {
        if (!stream.signal.aborted) logs += String(error)
      })
      void pendingStream
      await waitFor(() => streamReady, 'OpenCode event subscription')
      for (const decision of ['allow', 'deny', 'native']) {
        const permissionPath = prefix + '/' + id + '/permission'
        const { data } = await rpc(workspace, permissionPath, { action: 'agentbro_fixture', resources: ['demo'] })
        const request = await waitFor(() => eventsFor(id).find(({ payload }) =>
          payload.event === 'PermissionRequest' && payload.tool_use_id === data.id
        ), 'matching AgentBro permission ' + decision)
        assert.equal(request.payload.keep_write_open, true)
        if (decision === 'native') {
          await rpc(workspace, permissionPath + '/' + data.id + '/reply', { decision: 'once' })
          await waitFor(() => !sockets.has(request.socket), 'withdrawn AgentBro permission connection')
        } else {
          request.socket.write(JSON.stringify({ decision }) + '\n')
        }
        const reply = await waitFor(() => replies.get(data.id), 'OpenCode permission result ' + decision)
        assert.equal(reply.sessionID, id)
        assert.equal(reply.reply, decision === 'deny' ? 'reject' : 'once')
      }
      releaseProvider()
    }
    await initial
    await waitFor(() => hooksFor(id).find((event) => event.event === 'Stop' && event.summary === answer), 'first turn completion')
    await prompt(workspace, id, 'AgentBro fixture resumed prompt')
    await waitFor(() => hooksFor(id).filter((event) => event.event === 'Stop' && event.summary === answer).length === 2, 'resumed turn completion')
    const sessionEvents = hooksFor(id)
    assert.equal(sessionEvents.filter((event) => event.event === 'SessionStart').length, 1)
    const sent = sessionEvents.filter((event) => event.event === 'UserPromptSubmit')
    assert.deepEqual(sent.map((event) => event.prompt), ['AgentBro fixture first prompt', 'AgentBro fixture resumed prompt'])
    assert.ok(sessionEvents.every((event) => event.cwd === workspace))
    if (modern) {
      assert.equal(sessionEvents.filter((event) => event.event === 'PermissionRequest').length, 3)
      const otherId = await createSession(otherWorkspace)
      await prompt(otherWorkspace, otherId, 'AgentBro fixture in another project')
      await waitFor(() => hooksFor(otherId).find((event) => event.event === 'Stop' && event.summary === answer), 'other project turn')
      assert.equal(hooksFor(otherId).filter((event) => event.event === 'SessionStart').length, 1)
      assert.ok(hooksFor(otherId).every((event) => event.cwd === otherWorkspace))
      await rpc(workspace, prefix + '/' + id + '/move', { directory: otherWorkspace })
      await prompt(otherWorkspace, id, 'AgentBro fixture moved prompt')
      await waitFor(() => hooksFor(id).find((event) => event.event === 'Stop' && event.cwd === otherWorkspace), 'moved project turn')
      assert.equal(hooksFor(id).filter((event) => event.event === 'Stop').length, 3)
      pauseProvider()
      await prompt(otherWorkspace, otherId, 'AgentBro fixture interrupted prompt')
      await waitFor(() => hooksFor(otherId).find((event) => event.prompt === 'AgentBro fixture interrupted prompt'), 'interrupted turn to start')
      const result = await rpc(otherWorkspace, prefix + '/' + otherId + '/interrupt', {})
      assert.equal(result.interrupted, true)
      await waitFor(() => hooksFor(otherId).find((event) => event.event === 'Interrupt'), 'turn interruption')
      assert.equal(hooksFor(otherId).filter((event) => event.event === 'Stop').length, 1)
    }
    console.log('Verified OpenCode provider switch and installed ' + (modern ? '2.x turns, projects and decisions' : '1.x turns'))
  } catch (error) {
    console.error(logs.trim().split(/\r?\n/).slice(-60).join('\n'))
    console.error(observed.map(({ payload }) => [payload.event, payload.session_id, payload.cwd]))
    throw error
  } finally {
    stream.abort()
    releaseProvider?.()
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill()
      await Promise.race([processExited, delay(2_000)])
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL')
        await processExited
      }
    }
    for (const socket of sockets) socket.destroy()
    hook.close()
    provider.closeAllConnections()
    provider.close()
    previousProvider.closeAllConnections()
    previousProvider.close()
    portReservation.close()
  }
}
