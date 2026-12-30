import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  adoptLaunchdPlist,
  bootstrapLaunchd,
  prepareActivatedExecutables,
  renderLaunchdPlist,
  renderLaunchdScript,
  writeLaunchdPlist,
} from './aspd-service/launchd.ts'
import { namespacePaths, serviceLogPaths } from './aspd-service/namespace.ts'
import { FIXED_EXECUTABLE_RELEASE_ROOT_CAPABILITY } from './aspd-service/release-compatibility.ts'

const dirs: string[] = []
const savedPath = process.env.PATH
const savedSigningIdentity = process.env.PRAESIDIUM_CODE_SIGNING_IDENTITY
// Keep the node's real signing keychain out of these tests: without it,
// activation falls back to ad hoc signing.
process.env.PRAESIDIUM_CODESIGN_KEYCHAIN = join(tmpdir(), 'aspd-test-no-signing-keychain')
afterEach(() => {
  process.env.PATH = savedPath
  if (savedSigningIdentity === undefined)
    Reflect.deleteProperty(process.env, 'PRAESIDIUM_CODE_SIGNING_IDENTITY')
  else process.env.PRAESIDIUM_CODE_SIGNING_IDENTITY = savedSigningIdentity
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A scratch dir whose bin/ holds only the stubs a test installs, ahead of system dirs. */
function scratchBin(stubs: Record<string, string>): { dir: string; bin: string } {
  const dir = mkdtempSync(join(tmpdir(), 'aspd-launchd-'))
  dirs.push(dir)
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), body)
    chmodSync(join(bin, name), 0o755)
  }
  process.env.PATH = `${bin}:/usr/bin:/bin`
  return { dir, bin }
}

function plistJson(path: string): Record<string, unknown> {
  return JSON.parse(
    Bun.spawnSync(['plutil', '-convert', 'json', '-o', '-', path]).stdout.toString()
  )
}

function writeScratchPlist(dir: string): string {
  const plistPath = join(dir, 'com.example.aspd.plist')
  writeFileSync(
    plistPath,
    renderLaunchdPlist({
      label: 'com.example.aspd',
      launchScript: '/ns/service/launchd-run.sh',
      logPath: '/ns/logs/aspd-launchd.log',
    })
  )
  return plistPath
}

const ADOPT_AGENT = join(import.meta.dir, '..', '..', 'macos', 'adopt-agent')

describe('aspd launchd supervision rendering', () => {
  test('the launch script records the daemon pid and execs the fixed binary with only the literal env', async () => {
    const ns = mkdtempSync(join(tmpdir(), "aspd-ns-it's-"))
    dirs.push(ns)
    const releasePath = join(ns, 'releases', 'asp-test')
    mkdirSync(releasePath, { recursive: true })
    mkdirSync(join(ns, 'run'))
    mkdirSync(join(ns, 'logs'))
    const fakeAspd = join(releasePath, 'aspd')
    writeFileSync(
      fakeAspd,
      `#!/bin/sh\nprintf 'pid=%s\\n' "$$" > "${join(ns, 'observed')}"\nenv | sort >> "${join(ns, 'observed')}"\nprintf 'argv=%s\\n' "$*" >> "${join(ns, 'observed')}"\n`
    )
    chmodSync(fakeAspd, 0o755)
    const script = renderLaunchdScript({
      ns,
      socketPath: join(ns, 'run', 'aspd.sock'),
      releaseId: 'asp-test',
      releasePath,
      executablePath: join(ns, 'bin', 'aspd'),
      env: { HOME: '/home/it', ASP_HOME: "/state/o'brien home", PATH: '/usr/bin:/bin' },
      logPath: join(ns, 'logs', 'aspd-launchd.log'),
      requestLogPath: join(ns, 'logs', 'aspd.log'),
    })
    const scriptPath = join(ns, 'launchd-run.sh')
    writeFileSync(scriptPath, script)

    mkdirSync(join(ns, 'bin'))
    writeFileSync(join(ns, 'bin', 'aspd'), readFileSync(fakeAspd))
    chmodSync(join(ns, 'bin', 'aspd'), 0o755)
    writeFileSync(fakeAspd, '#!/bin/sh\nexit 99\n')
    chmodSync(fakeAspd, 0o755)

    const proc = Bun.spawn(['/bin/sh', scriptPath], {
      env: { AMBIENT_SECRET: 'must-not-leak', PATH: '/usr/bin:/bin' },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(await proc.exited).toBe(0)
    const observed = readFileSync(join(ns, 'observed'), 'utf8')
    const record = JSON.parse(readFileSync(join(ns, 'run', 'aspd.json'), 'utf8'))

    expect(observed).toContain(`pid=${proc.pid}`)
    expect(record).toMatchObject({
      pid: proc.pid,
      releaseId: 'asp-test',
      releasePath,
      executablePath: join(ns, 'bin', 'aspd'),
    })
    expect(observed).toContain("ASP_HOME=/state/o'brien home")
    expect(observed).toContain('HOME=/home/it')
    expect(observed).not.toContain('AMBIENT_SECRET')
    expect(observed).toContain(
      `argv=serve --socket ${join(ns, 'run', 'aspd.sock')} --release-root ${releasePath} --log ${join(ns, 'logs', 'aspd.log')}`
    )
    expect(script).toContain('bin/aspd')
  })

  test('the plist lints and names the launch script under KeepAlive', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aspd-plist-'))
    dirs.push(dir)
    const plistPath = join(dir, 'com.example.aspd.plist')
    writeFileSync(
      plistPath,
      renderLaunchdPlist({
        label: 'com.example.aspd',
        launchScript: '/ns/service/launchd-run.sh',
        logPath: '/ns/logs/a&b.log',
      })
    )
    const lint = Bun.spawnSync(['plutil', '-lint', plistPath])
    expect(lint.exitCode).toBe(0)
    const json = JSON.parse(
      Bun.spawnSync(['plutil', '-convert', 'json', '-o', '-', plistPath]).stdout.toString()
    )
    expect(json).toEqual({
      Label: 'com.example.aspd',
      ProgramArguments: ['/bin/sh', '/ns/service/launchd-run.sh'],
      RunAtLoad: true,
      KeepAlive: true,
      ProcessType: 'Interactive',
      ExitTimeOut: 180,
      StandardOutPath: '/ns/logs/a&b.log',
      StandardErrorPath: '/ns/logs/a&b.log',
    })
  })
})

describe('activated stable daemon executables', () => {
  test('legacy releases keep their in-place launchers without copying or signing fixed executables', () => {
    const ns = mkdtempSync(join(tmpdir(), 'aspd-legacy-bin-'))
    dirs.push(ns)
    const release = releaseWithPayloads(ns, 'asp-legacy', '/usr/bin/true')
    const prepared = prepareActivatedExecutables(
      namespacePaths(ns),
      { releasePath: release },
      { capabilities: [] }
    )
    const script = renderLaunchdScript({
      ns,
      socketPath: join(ns, 'run', 'aspd.sock'),
      releaseId: 'asp-legacy',
      releasePath: release,
      executablePath: join(release, 'aspd'),
      explicitReleaseRoot: false,
      env: { PATH: '/usr/bin:/bin' },
      logPath: join(ns, 'logs', 'aspd.err.log'),
      requestLogPath: join(ns, 'logs', 'aspd.log'),
    })

    expect(prepared).toBeUndefined()
    expect(existsSync(join(ns, 'bin'))).toBeFalse()
    expect(script).toContain(join(release, 'aspd'))
    expect(script).not.toContain('--release-root')
  })

  function releaseWithPayloads(ns: string, id: string, payloadSource: string): string {
    const release = join(ns, 'releases', id)
    mkdirSync(join(release, 'libexec'), { recursive: true })
    for (const name of ['aspd', 'raspd']) {
      const payload = join(release, 'libexec', name)
      copyFileSync(payloadSource, payload)
      chmodSync(payload, 0o755)
    }
    return release
  }

  test('without a configured identity activation signs fixed executables ad hoc', () => {
    const ns = mkdtempSync(join(tmpdir(), 'aspd-fixed-bin-'))
    dirs.push(ns)
    Reflect.deleteProperty(process.env, 'PRAESIDIUM_CODE_SIGNING_IDENTITY')
    const release = releaseWithPayloads(ns, 'asp-new', '/usr/bin/true')

    const prepared = prepareActivatedExecutables(
      namespacePaths(ns),
      {
        schemaVersion: 'aspd-service-activation/v1',
        releaseId: 'asp-new',
        releasePath: release,
        activatedAt: new Date().toISOString(),
        previousReleaseId: null,
      },
      { capabilities: [FIXED_EXECUTABLE_RELEASE_ROOT_CAPABILITY] }
    )

    expect(prepared).toEqual({
      signingIdentity: '-',
      executables: {
        aspd: join(ns, 'bin', 'aspd'),
        raspd: join(ns, 'bin', 'raspd'),
      },
    })
    for (const name of ['aspd', 'raspd']) {
      const binary = join(ns, 'bin', name)
      expect(Bun.spawnSync(['codesign', '-dv', binary]).exitCode).toBe(0)
      expect(Bun.spawnSync([binary]).exitCode).toBe(0)
    }
  })

  test('activating an older release recopies both fixed executable paths', () => {
    const ns = mkdtempSync(join(tmpdir(), 'aspd-fixed-bin-'))
    dirs.push(ns)
    Reflect.deleteProperty(process.env, 'PRAESIDIUM_CODE_SIGNING_IDENTITY')
    const newer = releaseWithPayloads(ns, 'asp-newer', '/usr/bin/true')
    const older = releaseWithPayloads(ns, 'asp-older', '/usr/bin/false')
    const p = namespacePaths(ns)

    prepareActivatedExecutables(
      p,
      {
        schemaVersion: 'aspd-service-activation/v1',
        releaseId: 'asp-newer',
        releasePath: newer,
        activatedAt: new Date().toISOString(),
        previousReleaseId: null,
      },
      { capabilities: [FIXED_EXECUTABLE_RELEASE_ROOT_CAPABILITY] }
    )
    const activatedOlder = prepareActivatedExecutables(
      p,
      {
        schemaVersion: 'aspd-service-activation/v1',
        releaseId: 'asp-older',
        releasePath: older,
        activatedAt: new Date().toISOString(),
        previousReleaseId: 'asp-newer',
      },
      { capabilities: [FIXED_EXECUTABLE_RELEASE_ROOT_CAPABILITY] }
    )

    expect(activatedOlder.executables).toEqual({
      aspd: join(ns, 'bin', 'aspd'),
      raspd: join(ns, 'bin', 'raspd'),
    })
    for (const name of ['aspd', 'raspd']) {
      const binary = join(ns, 'bin', name)
      expect(Bun.spawnSync([binary]).exitCode).toBe(1)
    }
  })
})

describe('aspd log location', () => {
  test('a configured log dir holds the L1 request and supervisor logs, raspd beside aspd', () => {
    expect(serviceLogPaths('/ns', { logDir: '/var/logs/agent-spaces' })).toEqual({
      dir: '/var/logs/agent-spaces',
      request: '/var/logs/agent-spaces/aspd.log',
      supervisor: '/var/logs/agent-spaces/aspd.err.log',
      raspdRequest: '/var/logs/agent-spaces/raspd.log',
      raspdSupervisor: '/var/logs/agent-spaces/raspd.err.log',
    })
  })

  test('an isolated namespace without a log dir keeps its logs inside the namespace', () => {
    expect(serviceLogPaths('/ns', {})).toEqual({
      dir: '/ns/logs',
      request: '/ns/logs/aspd.log',
      supervisor: '/ns/logs/aspd.err.log',
      raspdRequest: '/ns/logs/raspd.log',
      raspdSupervisor: '/ns/logs/raspd.err.log',
    })
  })
})

describe('aspd launchd-jobs adoption and bootstrap', () => {
  test.skipIf(!existsSync(ADOPT_AGENT))(
    'a present adopter rewrites the plist onto the shim',
    () => {
      const { dir, bin } = scratchBin({
        'praesidium-launch': '#!/bin/sh\nexec "$@"\n',
        'praesidium-adopt': `#!/bin/sh\nPRAESIDIUM_LAUNCH_SHIM="$(dirname "$0")/praesidium-launch" exec ${ADOPT_AGENT} "$@"\n`,
      })
      const shim = join(bin, 'praesidium-launch')
      const plistPath = writeScratchPlist(dir)
      adoptLaunchdPlist(plistPath)
      adoptLaunchdPlist(plistPath)
      expect(Bun.spawnSync(['plutil', '-lint', plistPath]).exitCode).toBe(0)
      const json = plistJson(plistPath)
      expect(json.ProgramArguments).toEqual([shim, '/bin/sh', '/ns/service/launchd-run.sh'])
      expect(json.AssociatedBundleIdentifiers).toEqual(['com.praesidium.AgentHost'])
    }
  )

  test('an absent adopter leaves the plist untouched', () => {
    const { dir } = scratchBin({})
    const plistPath = writeScratchPlist(dir)
    const before = readFileSync(plistPath, 'utf8')
    adoptLaunchdPlist(plistPath)
    expect(readFileSync(plistPath, 'utf8')).toBe(before)
  })

  test('a failing adopter fails the operation', () => {
    const { dir } = scratchBin({
      'praesidium-adopt': '#!/bin/sh\necho "adopt broke on $1" >&2\nexit 3\n',
    })
    const plistPath = writeScratchPlist(dir)
    expect(() => adoptLaunchdPlist(plistPath)).toThrow(/praesidium-adopt failed .*adopt broke on/)
  })

  test("launchd's folder never holds an unadopted plist, even when adoption fails", () => {
    const { dir, bin } = scratchBin({
      'praesidium-adopt':
        '#!/bin/sh\nls -A "$(dirname "$0")/../LaunchAgents" > "$0.seen"\n[ -e "$0.fail" ] && exit 3\necho adopted > "$1"\n',
    })
    const agents = join(dir, 'LaunchAgents')
    const job = {
      kind: 'launchd' as const,
      label: 'com.example.aspd',
      plistPath: join(agents, 'com.example.aspd.plist'),
      launchScript: '/ns/service/launchd-run.sh',
    }
    writeLaunchdPlist(job, '/ns/logs/aspd.log')
    expect(readFileSync(join(bin, 'praesidium-adopt.seen'), 'utf8')).toBe('')
    expect(readFileSync(job.plistPath, 'utf8')).toBe('adopted\n')

    writeFileSync(join(bin, 'praesidium-adopt.fail'), '')
    expect(() => writeLaunchdPlist(job, '/ns/logs/aspd.log')).toThrow(/praesidium-adopt failed/)
    expect(readFileSync(job.plistPath, 'utf8')).toBe('adopted\n')
    expect(readdirSync(dir).sort()).toEqual(['LaunchAgents', 'bin'])
  })

  const flakyLaunchctl = (failures: number, output: string, code: number) =>
    `#!/bin/sh\nn=$(cat "$0.count" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$0.count"\necho "$*" >> "$0.calls"\nif [ $n -le ${failures} ]; then echo "${output}" >&2; exit ${code}; fi\nexit 0\n`

  test('bootstrap retries launchd error 5 and then succeeds', async () => {
    const { bin } = scratchBin({
      launchctl: flakyLaunchctl(2, 'Bootstrap failed: 5: Input/output error', 5),
    })
    expect(await bootstrapLaunchd('gui/501', '/la/x.plist', 1)).toEqual({ attempts: 3 })
    expect(readFileSync(join(bin, 'launchctl.calls'), 'utf8').trim().split('\n')).toEqual(
      Array(3).fill('bootstrap gui/501 /la/x.plist')
    )
  })

  test('bootstrap gives up after the retry budget on persistent error 5', async () => {
    const { bin } = scratchBin({
      launchctl: flakyLaunchctl(99, 'Bootstrap failed: 5: Input/output error', 5),
    })
    await expect(bootstrapLaunchd('gui/501', '/la/x.plist', 1)).rejects.toThrow(
      /after 4 attempt\(s\): Bootstrap failed: 5/
    )
    expect(readFileSync(join(bin, 'launchctl.count'), 'utf8').trim()).toBe('4')
  })

  test('bootstrap does not retry other launchd errors', async () => {
    const { bin } = scratchBin({
      launchctl: flakyLaunchctl(99, 'Bootstrap failed: 37: Operation already in progress', 37),
    })
    await expect(bootstrapLaunchd('gui/501', '/la/x.plist', 1)).rejects.toThrow(/after 1 attempt/)
    expect(readFileSync(join(bin, 'launchctl.count'), 'utf8').trim()).toBe('1')
  })
})
