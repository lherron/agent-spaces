/**
 * T-18118: `<projectRoot>/agent-skills/` and `[exclude_skills_by_project]`.
 * The frozen Bun compiler has neither, so each success case checks the skills
 * in raspd's own reply (`check`) instead of a recorded one.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { HarnessInvocationSpec } from 'spaces-harness-broker-protocol'
import type { Ctx, ProbeCase } from '../ctx.ts'

const PROJECT = 'assigned'
const SHARED = 'ps-shared'
const PROFILE = `version = 4\n\n[spaces]\nbase = ["space:agent:${SHARED}"]\n`
const excluding = (...skills: string[]) =>
  `${PROFILE}\n[exclude_skills_by_project]\n${PROJECT} = ${JSON.stringify(skills)}\nother = ["shared-only"]\n`
const skill = (name: string, text: string) =>
  `---\nname: ${name}\ndescription: ${text}\n---\n\n${text}\n`

/** Skill name to its text, as the compiled seat's harness will find them. */
function seatSkills(spec: HarnessInvocationSpec): Record<string, string> {
  const { args, lockedEnv } = spec.process
  if (args === undefined) throw new Error('Expected a child harness process')
  const roots =
    spec.harness.provider === 'openai'
      ? [lockedEnv?.CODEX_HOME]
      : args.flatMap((arg, i) => (arg === '--plugin-dir' ? [args[i + 1]] : []))
  const found: Record<string, string> = {}
  for (const root of roots) {
    if (root === undefined) throw new Error('Missing skill root in harness invocation')
    const dir = join(root, 'skills')
    if (!existsSync(dir)) continue
    for (const name of readdirSync(dir)) {
      const file = join(dir, name, 'SKILL.md')
      if (!existsSync(file)) continue
      if (name in found) return { [name]: 'listed twice' }
      found[name] = readFileSync(file, 'utf8').trim().split('\n').at(-1) as string
    }
  }
  return found
}

type Case = {
  id: string
  condition: string
  profile?: string
  /** Skills in agent-skills/, by name. None: no folder. */
  project?: Record<string, string>
  tools?: 'none'
  want: Record<string, string>
  warnings?: string[]
}

const OWN = { 'probe-skill': 'Loaded.' }
const SPACE = { 'shared-only': 'from space', both: 'from space' }

const CASES: Case[] = [
  { id: 'no-folder', condition: 'no agent-skills folder', want: { ...OWN, ...SPACE } },
  {
    id: 'folder',
    condition: 'a skill in agent-skills, beside a README and a directory without a SKILL.md',
    project: { blood: 'from project' },
    want: { ...OWN, ...SPACE, blood: 'from project' },
  },
  {
    id: 'same-name',
    condition: "project skills named like a space's and like the agent's own",
    project: { both: 'from project', 'probe-skill': 'from project' },
    want: { ...OWN, ...SPACE, both: 'from project' },
  },
  {
    id: 'excluded',
    condition:
      'exclusions of a project skill, a replaced shared one, an own one and an unknown one',
    profile: excluding('blood', 'both', 'probe-skill', 'nothing'),
    project: { blood: 'from project', both: 'from project' },
    want: { 'shared-only': 'from space' },
    warnings: [
      'exclude_skills_by_project names "nothing", but this seat has no skill with that name.',
    ],
  },
  {
    id: 'empty-composition',
    condition: 'an agent that composes no space keeps only its own skills',
    profile: 'version = 4\n\n[spaces]\nbase = []\n',
    project: { blood: 'from project' },
    want: OWN,
  },
  {
    id: 'tool-free',
    condition: 'a tool-free compile stages no project skill',
    project: { blood: 'from project' },
    tools: 'none',
    want: { ...OWN, ...SPACE },
  },
]

function probe(c: Case, harness: 'claude' | 'codex'): ProbeCase {
  const agent = `p-ps-${c.id}`
  return {
    reason: 'project_skills',
    id: `project_skills--${c.id}-${harness}`,
    method: 'aspc.compileHarnessInvocation',
    condition: c.condition,
    setup: (ctx) => {
      const root = ctx.agent(agent, c.profile ?? PROFILE)
      ctx.write(
        join(root, 'spaces', SHARED, 'space.toml'),
        `schema = 1\nid = "${SHARED}"\nversion = "1.0.0"\ndescription = "shared"\n\n[plugin]\nname = "${SHARED}"\n`
      )
      for (const [name, text] of Object.entries(SPACE))
        ctx.write(join(root, 'spaces', SHARED, 'skills', name, 'SKILL.md'), skill(name, text))
      ctx.write(join(ctx.dir, 'project', '.keep'), '')
      if (c.project === undefined) return
      const folder = join(ctx.dir, 'project', 'agent-skills')
      ctx.write(join(folder, 'README.md'), 'Not a skill.\n')
      ctx.write(join(folder, 'notes', 'NOTES.md'), 'Not a skill.\n')
      for (const [name, text] of Object.entries(c.project))
        ctx.write(join(folder, name, 'SKILL.md'), skill(name, text))
    },
    params: (ctx) => paramsFor(ctx, agent, harness, c.tools),
    check: (reply) => {
      const result = reply && 'result' in reply ? reply.result : undefined
      const spec = result?.ok ? result.plan.execution.dispatchRequest.startRequest.spec : undefined
      if (spec === undefined) return [`refused: ${JSON.stringify(reply)?.slice(0, 400)}`]
      const problems: string[] = []
      const got = seatSkills(spec)
      if (!Bun.deepEquals(got, c.want))
        problems.push(`skills ${JSON.stringify(got)}, want ${JSON.stringify(c.want)}`)
      const warnings =
        JSON.stringify(result).match(/exclude_skills_by_project names [^.]*\./g) ?? []
      const seen = [...new Set(warnings.map((w) => w.replaceAll('\\', '')))]
      if (!Bun.deepEquals(seen, c.warnings ?? []))
        problems.push(`warnings ${JSON.stringify(seen)}, want ${JSON.stringify(c.warnings ?? [])}`)
      return problems
    },
  }
}

function paramsFor(ctx: Ctx, agent: string, harness: 'claude' | 'codex', tools?: string) {
  const p = ctx.compileFor(
    agent,
    harness === 'codex' ? 'compile:codex-hrcpty:dev' : 'compile:claude-code:dev'
  )
  const placement = p.compileRequest.placement
  placement.projectRoot = join(ctx.dir, 'project')
  placement.cwd = placement.projectRoot
  if (placement.bundle?.projectRoot !== undefined)
    placement.bundle.projectRoot = placement.projectRoot
  placement.correlation.sessionRef.scopeRef = `agent:${agent}:project:${PROJECT}`
  if (tools !== undefined) p.compileRequest.selectionContext = { summonDirectives: { tools } }
  return p
}

const refused = (id: string, table: string): ProbeCase => ({
  reason: 'agent_profile_invalid',
  id: `agent_profile_invalid--${id}`,
  method: 'aspc.compileHarnessInvocation',
  condition: `exclude_skills_by_project: ${table}`,
  setup: (ctx) => {
    ctx.agent(`p-ps-${id}`, `version = 4\n\n${table}\n`)
  },
  params: (ctx) => ctx.compileFor(`p-ps-${id}`),
})

export default [
  ...CASES.map((c) => probe(c, 'claude')),
  ...CASES.filter((c) => c.tools === undefined).map((c) => probe(c, 'codex')),
  refused('exclude-not-list', '[exclude_skills_by_project]\nassigned = "blood"'),
  refused('exclude-bad-project', '[exclude_skills_by_project]\n"a b" = ["blood"]'),
] satisfies ProbeCase[]
