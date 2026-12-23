/**
 * Release retention (R-00600, T-15402). `pruneReleases` keeps the active
 * release, the rollback, the newest few and every release a live process runs
 * from. `reclaimReleases`, the step after an activation, also keeps what HRC
 * says it needs: a finished seat's old release can be the only reader of its
 * unread evidence, and no process shows that.
 */
import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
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
import { initNamespace } from './aspd-service/namespace.ts'
import { pruneReleases, reclaimReleases } from './aspd-service/release-retention.ts'

const dirs: string[] = []
const children: { kill(): void }[] = []
const servers: { stop(force: boolean): unknown }[] = []

afterEach(() => {
  for (const child of children.splice(0)) child.kill()
  for (const server of servers.splice(0)) server.stop(true)
  for (const dir of dirs.splice(0)) {
    chmodTree(dir)
    rmSync(dir, { recursive: true, force: true })
  }
})

function chmodTree(dir: string): void {
  if (!existsSync(dir)) return
  chmodSync(dir, 0o755)
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) chmodTree(join(dir, entry.name))
  }
}

/** A release dir shaped like an installed one: read-only, with a nested read-only dir. */
function installRelease(releases: string, id: string): void {
  const root = join(releases, id)
  mkdirSync(join(root, 'libexec'), { recursive: true })
  writeFileSync(join(root, 'libexec', 'harness-broker'), '#!/bin/sh\n')
  writeFileSync(join(root, 'release.json'), '{}')
  chmodSync(join(root, 'libexec'), 0o555)
  chmodSync(root, 0o555)
}

const IDS = [
  'asp-000000000001-20261020T100000Z-aaaaaa',
  'asp-000000000002-20261022T100000Z-bbbbbb',
  'asp-000000000003-20261024T100000Z-cccccc',
  'asp-000000000004-20261026T100000Z-dddddd',
  'asp-000000000005-20261028T100000Z-eeeeee',
  'asp-000000000006-20261030T100000Z-ffffff',
  'asp-000000000007-20261101T100000Z-111111',
  'asp-000000000008-20261103T100000Z-222222',
]

describe('aspd release retention', () => {
  test('keeps active, rollback, releases a live process runs from, and the newest three', async () => {
    const releases = mkdtempSync(join(tmpdir(), 'aspd-retention-'))
    dirs.push(releases)
    for (const id of IDS) installRelease(releases, id)

    // A real process still running from an old release, as a long-lived seat's
    // broker does after a newer activation.
    const inUse = IDS[1] as string
    const child = Bun.spawn([
      '/bin/sh',
      '-c',
      // `; :` keeps sh alive (no exec into sleep), so its argv names the release.
      'sleep 30; :',
      join(releases, inUse, 'libexec', 'harness-broker'),
    ])
    children.push(child)
    await Bun.sleep(100)

    const result = pruneReleases(releases, {
      activeReleaseId: IDS[6] as string,
      previousReleaseId: IDS[3] as string,
    })

    const remaining = readdirSync(releases).sort()
    // Newest three (6, 7, 8 by timestamp) + active (7) + rollback (4) + in-use (2).
    expect(remaining).toEqual([IDS[1], IDS[3], IDS[5], IDS[6], IDS[7]].sort())
    expect(result.removed.sort()).toEqual([IDS[0], IDS[2], IDS[4]].sort())
    expect(result.inUse).toContain(inUse)
    expect(result.failed).toEqual([])
  })

  test('ignores entries that are not release dirs', () => {
    const releases = mkdtempSync(join(tmpdir(), 'aspd-retention-other-'))
    dirs.push(releases)
    for (const id of IDS.slice(0, 5)) installRelease(releases, id)
    writeFileSync(join(releases, 'README'), 'not a release')
    mkdirSync(join(releases, 'scratch'))

    const result = pruneReleases(releases, {
      activeReleaseId: IDS[4] as string,
      previousReleaseId: IDS[3] as string,
    })

    expect(result.removed.sort()).toEqual([IDS[0], IDS[1]].sort())
    expect(readdirSync(releases).sort()).toEqual(
      ['README', 'scratch', IDS[2], IDS[3], IDS[4]].sort()
    )
  })
})

/** `<root>/aspd` beside `<root>/run/hrc/hrc.sock`, as on a node. */
function installedNamespace(hrc?: () => Response) {
  // A Unix socket path must stay short; macOS's per-user tmpdir is already long.
  const root = mkdtempSync('/tmp/asp-reclaim-')
  dirs.push(root)
  const ns = join(root, 'aspd')
  initNamespace(ns)
  const releases = join(ns, 'releases')
  for (const id of IDS) installRelease(releases, id)
  writeFileSync(
    join(ns, 'service', 'active.json'),
    JSON.stringify({ releaseId: IDS[6], previousReleaseId: IDS[3] })
  )
  if (hrc !== undefined) {
    mkdirSync(join(root, 'run', 'hrc'), { recursive: true })
    servers.push(
      Bun.serve({
        unix: join(root, 'run', 'hrc', 'hrc.sock'),
        fetch: (request) =>
          new URL(request.url).pathname === '/v1/broker-releases'
            ? hrc()
            : new Response('wrong route', { status: 404 }),
      })
    )
  }
  const log = () =>
    readFileSync(join(ns, 'service', 'activations.ndjson'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
  return { ns, releases, log, installed: () => readdirSync(releases).sort() }
}

const needs = (...ids: (string | undefined)[]) =>
  Response.json({
    nodeId: 'test',
    observedAt: '2026-12-23T15:37:38.000Z',
    releases: ids.map((releaseId) => ({ releaseId, reasons: { projection_halted: 1 } })),
  })

describe('release reclamation after activation', () => {
  test('keeps a finished seat release HRC still needs and removes one nobody needs', async () => {
    const { ns, log, installed } = installedNamespace(() => needs(IDS[0], 'asp-already-gone'))
    await reclaimReleases(ns)
    // HRC (1) + rollback (4) + newest three (6, 7, 8), with 7 active.
    expect(installed()).toEqual([IDS[0], IDS[3], IDS[5], IDS[6], IDS[7]].sort())
    expect(log().at(-1)).toMatchObject({
      event: 'releases.reclaimed',
      removed: [IDS[4], IDS[2], IDS[1]],
      failed: [],
    })
  })

  test('an empty list is an answer', async () => {
    const { ns, installed } = installedNamespace(() => needs())
    await reclaimReleases(ns)
    expect(installed()).toEqual([IDS[3], IDS[5], IDS[6], IDS[7]].sort())
  })

  test('keeps a release a process only holds open', async () => {
    const { ns, releases, installed } = installedNamespace(() => needs())
    const child = Bun.spawn(['/bin/sleep', '30'], {
      stdin: Bun.file(join(releases, IDS[1] as string, 'release.json')),
    })
    children.push(child)
    await Bun.sleep(100)
    await reclaimReleases(ns)
    expect(installed()).toContain(IDS[1] as string)
    expect(installed()).not.toContain(IDS[0] as string)
  })

  test.each<[string, (() => Response) | undefined]>([
    ['HRC is not there', undefined],
    ['HRC predates the read', () => new Response('not found', { status: 404 })],
    ['HRC cannot read a row', () => Response.json({ releases: [] }, { status: 500 })],
    ['the answer has no list', () => Response.json({ nodeId: 'test' })],
    ['an entry has no release id', () => Response.json({ releases: [{ reasons: {} }] })],
    ['the answer is not JSON', () => new Response('ok')],
  ])('removes nothing and does not throw when %s', async (_name, hrc) => {
    const { ns, log, installed } = installedNamespace(hrc)
    await reclaimReleases(ns)
    expect(installed()).toEqual([...IDS].sort())
    expect(log().at(-1)).toMatchObject({ event: 'releases.reclaim-skipped' })
  })
})
