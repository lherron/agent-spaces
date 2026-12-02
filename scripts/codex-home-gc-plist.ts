// Generate the max3 maintenance LaunchAgent for operator review and activation.
import { homedir } from 'node:os'
import { join } from 'node:path'

const home = homedir()
const checkout = join(home, 'praesidium/agent-spaces')
const aspHome = join(home, 'praesidium/var/spaces-repo')
const log = join(home, 'praesidium/var/logs/agent-spaces/codex-home-gc.log')
const label = 'com.praesidium.codex-home-gc'
const xmlEscape = (value: string) =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const args = [
  '/bin/sh',
  join(checkout, 'scripts/codex-home-gc-run.sh'),
  join(home, '.bun/bin/bun'),
  join(home, '.bun/bin/asp'),
  aspHome,
]

process.stdout.write(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((arg) => `    <string>${xmlEscape(arg)}</string>`).join('\n')}
  </array>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key><integer>4</integer>
    <key>Minute</key><integer>20</integer>
  </dict>
  <key>StandardOutPath</key><string>${xmlEscape(log)}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(log)}</string>
</dict>
</plist>
`)
