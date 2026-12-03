import ruleFile from './display-command-rules.json' with { type: 'json' }

if (ruleFile.version !== 1) throw new Error('Unsupported display command rules version')
const rules = ruleFile.rules.map((rule) => ({ ...rule, prefix: new RegExp(rule.prefix) }))

// Adjacent quoted fragments and escaped quotes can form one shell argument,
// as in 'it'\''s'. Only horizontal whitespace may follow that argument.
const quotedPart = /'([^']*)'|"((?:[^"\\]|\\[\s\S])*)"|\\(['"])/g
const doubleQuoteEscape = /\\([\n$`"\\])/g

export function stripDisplayCommand(command: string | string[]): string | undefined {
  if (typeof command !== 'string') {
    const script = command.at(-1)
    const wrapper = command.slice(0, -1)
    if (script === undefined || wrapper.some((arg) => !arg || /[ \t\r\n]/.test(arg))) {
      return undefined
    }
    const prefix = `${wrapper.join(' ')} `
    if (rules.some((rule) => rule.prefix.exec(prefix)?.[0] === prefix)) return script
    return undefined
  }

  for (const rule of rules) {
    const prefix = rule.prefix.exec(command)?.[0]
    if (prefix === undefined) continue
    const rest = command.slice(prefix.length)
    const script = readQuotedArgument(rest, rule.unquote)
    if (script !== undefined) return script
  }
  return undefined
}

function readQuotedArgument(rest: string, unquote: boolean): string | undefined {
  const argument = rest.replace(/[ \t]+$/, '')
  if (argument[0] !== "'" && argument[0] !== '"') return undefined

  let end = 0
  let script = ''
  for (const part of argument.matchAll(quotedPart)) {
    const [full, single, double, escaped] = part
    if (part.index !== end || full === undefined) return undefined
    end += full.length
    script +=
      double === undefined
        ? (single ?? escaped ?? '')
        : double.replace(doubleQuoteEscape, (_, char: string) => (char === '\n' ? '' : char))
  }
  if (end !== argument.length) return undefined
  return unquote ? script : argument
}
