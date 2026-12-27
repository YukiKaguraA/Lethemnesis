#!/usr/bin/env node
/**
 * Startup preflight for a DSH workspace-bound main entry.
 *
 * Run this BEFORE creating the DSH session / sending the opening message. Pass
 * the actual user-session directory explicitly with --session-cwd; never use
 * the MCP adapter process cwd or this CLI's cwd as the session identity.
 *
 * Exit 0: actual session cwd maps via the trusted registry to the fixed and
 * expected project. Exit 1: mismatch/unresolved/missing data. Exit 2: usage.
 */

import { preflightWorkspace } from './index.js'

const args = process.argv.slice(2)
function option(name) {
  const index = args.indexOf(name)
  if (index >= 0 && index + 1 < args.length) return args[index + 1]
  return undefined
}
function options(name) {
  const values = []
  for (let index = 0; index < args.length; index++) {
    if (args[index] === name && index + 1 < args.length) values.push(args[index + 1])
  }
  return values
}

if (args.includes('--help') || args.includes('-h')) {
  console.log(
    [
      'Usage: node preflight.mjs --session-cwd <actual-session-dir> [options]',
      '',
      'Options (defaults come from the LETHEMNESIS_* environment):',
      '  --session-cwd <dir>          actual DSH user-session working directory (required)',
      '  --data-dir <dir>             Lethemnesis data directory with registry.json',
      '  --workspace-dir <dir>        fixed LETHEMNESIS_WORKSPACE_DIR binding',
      '  --project-id <id>            fixed LETHEMNESIS_PROJECT_ID binding',
      '  --expected-project-id <id>   additionally require this project id',
      '  --additional-cwd <dir>       another effective session directory (repeatable)',
      '',
      'Exit 0: aligned. Exit 1: reject (do not start the main entry/session). Exit 2: usage.',
    ].join('\n'),
  )
  process.exit(0)
}

const sessionCwd = option('--session-cwd')
if (sessionCwd === undefined) {
  console.error('--session-cwd <actual-session-dir> is required; do not use the MCP process cwd as session identity')
  process.exit(2)
}

const dataDir = option('--data-dir') ?? process.env.LETHEMNESIS_DATA_DIR
const workspaceDir = option('--workspace-dir') ?? process.env.LETHEMNESIS_WORKSPACE_DIR
const projectId = option('--project-id') ?? process.env.LETHEMNESIS_PROJECT_ID
const expectedProjectId = option('--expected-project-id')
const additionalCwds = options('--additional-cwd')

const result = preflightWorkspace({
  ...(dataDir !== undefined ? { dataDir } : {}),
  ...(workspaceDir !== undefined ? { workspaceDir } : {}),
  ...(projectId !== undefined ? { projectId } : {}),
  ...(expectedProjectId !== undefined ? { expectedProjectId } : {}),
  ...(additionalCwds.length > 0 ? { additionalCwds } : {}),
  sessionCwd,
})
console.log(JSON.stringify(result))
process.exit(result.ok ? 0 : 1)
