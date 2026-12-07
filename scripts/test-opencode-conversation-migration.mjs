import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { testOpenCodeHook } from './test-opencode-hook.mjs'

const builds = {
  'darwin-arm64': [
    ['opencode-darwin-arm64/-/opencode-darwin-arm64-1.19.6.tgz', 'GZjEsOTlr/e8fUF+lsFtTJGNIyHfUZcN9+iN6uXAbsH6t1PJABZrWE+5Lu2raX7g/EUXXCCB9NJ9L0AyMcWkKA=='],
    ['@opencode/cli-darwin-arm64/-/cli-darwin-arm64-2.4.3.tgz', 'KFNPhfu4arZQU2wbR0pSfXzzuMuwXHp0WyVnsxAk/RPiVtkDxFbtJFGmBa7+TREyvpCER3on0W/US7eqo4HZEw=='],
  ],
  'win32-x64': [
    ['opencode-windows-x64/-/opencode-windows-x64-1.19.6.tgz', 'qCh34hNhX4yaNmOfXZXjxbai5Y/HXgTgWKaTk/5TfDEAs+0QWr9OFiebJU/J3tvZnCLktjsEMAXJsoYwKI2mxg=='],
    ['@opencode/cli-windows-x64/-/cli-windows-x64-2.4.3.tgz', '18f6x+ctqn/1Dc6KZugqzbTqImPX4sF1pfJGPZMv8KN7N/IfDsUa4luefvJPzdL0KbBwBKsLlw48T4D7gCLQeQ=='],
  ],
}
const platform = process.platform + '-' + process.arch
const fixtures = builds[platform]
if (!fixtures) throw new Error('No pinned OpenCode test fixtures for ' + platform)

const root = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), 'agentbro-opencode-ci-'))
function buildExecutable(command, flags, name) {
  const output = execFileSync('cargo', [
    command, '--locked', '--manifest-path', 'src-tauri/Cargo.toml', '--message-format=json', ...flags,
  ], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  const executable = output.trim().split(/\r?\n/).map((line) => JSON.parse(line)).find((row) =>
    row.reason === 'compiler-artifact' && row.target.name === name && row.executable)?.executable
  if (!executable) throw new Error('Could not locate ' + name)
  return executable
}

try {
  const bridge = buildExecutable('build', ['--bin', 'agentbro-bridge'], 'agentbro-bridge')
  const testExecutable = process.env.AGENTBRO_WINDOWS_AGENT_TEST_EXE
    || buildExecutable('test', ['--lib', '--no-run'], 'agentbro_lib')
  const rustTest = (testName, env) =>
    execFileSync(testExecutable, ['--ignored', '--exact', testName], { env, stdio: 'inherit' })
  const baseEnv = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !key.toUpperCase().startsWith('OPENCODE_')))
  for (const [archivePath, digest] of fixtures) {
    const fixture = mkdtempSync(join(root, 'fixture-'))
    const response = await fetch('https://registry.npmjs.org/' + archivePath, { signal: AbortSignal.timeout(120_000) })
    if (!response.ok) throw new Error('Could not download OpenCode fixture ' + archivePath)
    const archive = Buffer.from(await response.arrayBuffer())
    if (createHash('sha512').update(archive).digest('base64') !== digest) {
      throw new Error('OpenCode fixture integrity mismatch for ' + archivePath)
    }
    const archiveFile = join(fixture, 'opencode.tgz')
    writeFileSync(archiveFile, archive)
    const executableName = process.platform === 'win32' ? 'opencode.exe' : 'opencode'
    const members = execFileSync('tar', ['-tf', archiveFile], { encoding: 'utf8' }).trim().split(/\r?\n/)
    const member = members.find((name) => name === 'package/bin/' + executableName || name === 'package/' + executableName)
    if (!member) throw new Error('OpenCode binary missing from ' + archivePath)
    execFileSync('tar', ['-xf', archiveFile, '-C', fixture, member])
    const binary = join(fixture, member)
    const profile = join(fixture, 'profile')
    mkdirSync(profile)
    const env = {
      ...baseEnv,
      AGENTBRO_OPENCODE_TEST_BINARY: binary,
      AGENTBRO_OPENCODE_TEST_PROFILE: profile,
      OPENCODE_DB: join(profile, 'history.db'),
      XDG_CONFIG_HOME: join(profile, '配置 space'),
      XDG_CACHE_HOME: join(profile, 'cache'),
      XDG_DATA_HOME: join(profile, 'data'),
      XDG_STATE_HOME: join(profile, 'state'),
    }
    execFileSync(binary, ['--version'], { env, stdio: 'inherit' })
    rustTest('skills::v2::session_migration::opencode::tests::native_open_code_migration_round_trip', env)
    await testOpenCodeHook(binary, profile, env, archivePath.startsWith('@opencode/'), bridge, (hookEnv) => {
      rustTest('agents::profiles::tests::install_opencode_hook_for_native_fixture', hookEnv)
      rustTest('switch::live_writer::tests::switch_opencode_provider_for_native_fixture', hookEnv)
    })
  }
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 })
}
