/**
 * Init command - Create a new project-agents.toml project file.
 *
 * WHY: Provides a quick way to initialize a project with a default
 * target so users can start adding spaces immediately.
 */

import { existsSync } from 'node:fs'
import { basename } from 'node:path'
import chalk from 'chalk'
import type { Command } from 'commander'

import { projectTargetsPath } from 'spaces-config'

import { exitWithAspError } from '../helpers.js'

interface InitOptions {
  target?: string | undefined
  force?: boolean | undefined
}

/**
 * Generate a minimal project-agents.toml content.
 */
function generateTargetsToml(targetName: string): string {
  return `schema = 2

[targets.${targetName}]
description = "Default target"
compose = ["space:defaults@dev"]
`
}

/**
 * Register the init command.
 */
export function registerInitCommand(program: Command): void {
  program
    .command('init')
    .description('Create a new project-agents.toml project file')
    .option('-t, --target <name>', 'Name of the default target', 'dev')
    .option('-f, --force', 'Overwrite the existing project agent configuration')
    .action(async (options: InitOptions) => {
      try {
        const targetName = options.target ?? 'dev'
        const targetsPath = projectTargetsPath(process.cwd())
        const filename = basename(targetsPath)

        // Check if file already exists
        const exists = existsSync(targetsPath)
        if (exists && !options.force) {
          console.error(chalk.red(`Error: ${filename} already exists`))
          console.error(chalk.gray('Use --force to overwrite'))
          process.exit(1)
        }

        // Generate and write the file
        const content = generateTargetsToml(targetName)
        await Bun.write(targetsPath, content)

        console.log(chalk.green(`Created ${filename}`))
        console.log('')
        console.log(chalk.gray('Next steps:'))
        console.log(
          `  1. Add spaces: ${chalk.cyan(`asp add space:my-space@dev --target ${targetName}`)}`
        )
        console.log(`  2. Install:    ${chalk.cyan('asp install')}`)
        console.log(`  3. Run:        ${chalk.cyan(`asp run ${targetName}`)}`)
      } catch (error) {
        exitWithAspError(error)
      }
    })
}
