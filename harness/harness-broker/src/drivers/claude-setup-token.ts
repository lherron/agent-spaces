import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export async function addClaudeSetupToken(env: Record<string, string | undefined>): Promise<void> {
  const path = join(homedir(), '.config', 'praesidium', 'claude-oauth-token')
  let contents: string
  try {
    contents = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw new Error(`Cannot read Claude setup token file: ${path}`)
  }
  const token = contents.trim()
  if (!token || /[\0\r\n]/.test(token)) {
    throw new Error(`Invalid Claude setup token file: ${path}`)
  }
  env['CLAUDE_CODE_OAUTH_TOKEN'] = token
}
