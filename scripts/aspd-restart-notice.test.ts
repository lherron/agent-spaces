import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { restartNotice } from './aspd-service/restart-notice.ts'

test('the restart warning passes its name on, and never throws when the command is missing, refuses or hangs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aspd-notice-'))
  const kernel = join(dir, 'kernel')
  const script = (body: string) => writeFileSync(kernel, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  try {
    expect(restartNotice(kernel)).toContain('skipped')
    script('echo "$@"')
    expect(restartNotice(kernel)).toBe('notice --what ASPD')
    script('echo "unknown argument" >&2; exit 2')
    expect(restartNotice(kernel)).toBe('skipped: unknown argument')
    script('exec sleep 30')
    expect(restartNotice(kernel, 200)).toContain('skipped')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
