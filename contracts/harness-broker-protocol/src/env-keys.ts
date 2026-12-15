/**
 * Environment-key classification policy.
 *
 * These are env POLICY (which keys are ambient / credential / reserved), not
 * wire-DTO validation. They are consumed both by this package's DTO validators
 * (schemas.ts) and cross-package by the harness broker runtime env builder.
 *
 * Extracted from schemas.ts (behavior-preserving). Re-exported from schemas.ts
 * so the public package surface is unchanged.
 */

export const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/
const WINDOWS_AMBIENT_ENV_KEYS = [
  'SYSTEMROOT',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'PATHEXT',
  'COMSPEC',
  'SYSTEMDRIVE',
  'WINDIR',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'PROGRAMW6432',
  'COMMONPROGRAMFILES',
  'COMMONPROGRAMFILES(X86)',
  'COMMONPROGRAMW6432',
  'PROGRAMDATA',
  'ALLUSERSPROFILE',
  'PUBLIC',
  'HOMEDRIVE',
  'HOMEPATH',
  'COMPUTERNAME',
  'USERDOMAIN',
  'OS',
  'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_IDENTIFIER',
  'PROCESSOR_LEVEL',
  'PROCESSOR_REVISION',
  'NUMBER_OF_PROCESSORS',
]
export const AMBIENT_ENV_KEYS = new Set([
  'HOME',
  'PATH',
  'SHELL',
  'TMPDIR',
  'TEMP',
  'TMP',
  'USER',
  'USERNAME',
  'TERM',
  'LANG',
  'TZ',
  // Windows system variables: without them MSVC discovery (vswhere under
  // ProgramFiles(x86)), installers and %windir% lookups fail in a seat.
  ...(process.platform === 'win32' ? WINDOWS_AMBIENT_ENV_KEYS : []),
])
export const CREDENTIAL_ENV_KEYS = new Set([
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'GITHUB_TOKEN',
])
export const RESERVED_ENV_KEY_PREFIXES = ['NODE_', 'npm_', 'NPM_', 'XDG_']
export const RESERVED_ENV_KEYS = new Set([
  'SSH_AUTH_SOCK',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
])

export function isAmbientEnvKey(key: string): boolean {
  const name = process.platform === 'win32' ? key.toUpperCase() : key
  return AMBIENT_ENV_KEYS.has(name) || name.startsWith('LC_')
}

export function isCredentialEnvKey(key: string): boolean {
  return CREDENTIAL_ENV_KEYS.has(key) || key.endsWith('_TOKEN') || key.endsWith('_PASSWORD')
}

export function isReservedEnvKey(key: string): boolean {
  return (
    RESERVED_ENV_KEYS.has(key) || RESERVED_ENV_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))
  )
}
