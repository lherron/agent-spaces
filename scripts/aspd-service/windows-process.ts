import { spawnSync } from 'node:child_process'

/** Include the image path even if the command used a junction or a bare name. */
export function windowsProcesses(
  pid?: number
): { ProcessId: number; ExecutablePath: string | null; CommandLine: string | null }[] {
  if (pid !== undefined && (!Number.isSafeInteger(pid) || pid <= 0)) return []
  const filter = pid === undefined ? '' : `-Filter "ProcessId = ${pid}"`
  const result = spawnSync(
    'pwsh',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `$ErrorActionPreference='Stop'; ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process ${filter} | Select-Object ProcessId,ExecutablePath,CommandLine)`,
    ],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
  )
  if (result.status !== 0)
    throw result.error ?? new Error(result.stderr || 'Windows process scan failed')
  return JSON.parse(result.stdout)
}
