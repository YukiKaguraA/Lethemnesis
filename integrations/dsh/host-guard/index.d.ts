export type SessionKind = 'main' | 'subagent' | 'side' | 'rewind' | 'unknown'

export const MAIN_SESSION_REQUIRED_MESSAGE: string
export const MAIN_SESSION_REQUIRED_CODE: string
export const MAIN_SESSION_REQUIRED_NAME: string
export const WORKSPACE_BINDING_MISMATCH_MESSAGE: string
export const WORKSPACE_BINDING_MISMATCH_CODE: string
export const WORKSPACE_BINDING_MISMATCH_NAME: string
export const name: string
export const inject: string[]

export function classifySessionHeader(
  header: unknown,
  runtimeDepth?: unknown,
  allowMissingDepth?: boolean,
): SessionKind
export function classifyAgentSession(agent: unknown): SessionKind
export function resolveToolPrefixes(config: unknown): string[]
export function matchGuardedTool(
  toolName: string,
  prefixes: readonly string[],
): { operation: string; prefix: string } | undefined
export function toolAccess(operation: string): 'read' | 'write'
export interface ManagedServerConfig {
  serverName: string
  prefix: string
  options: {
    transport: 'stdio'
    command: string
    args: string[]
    env: Record<string, string>
    cwd?: string
  }
}
export function parseServerConfig(raw: unknown): ManagedServerConfig
export interface WorkspacePolicy {
  dataDir?: string
  workspaceDir?: string
  projectId?: string
}
export interface WorkspacePreflightResult {
  ok: boolean
  code?: string
  message?: string
  detail?: string
  actualProjectId?: string
  fixedProjectId?: string
  expectedProjectId?: string
}
export function resolveWorkspacePolicy(env: Record<string, string> | undefined): WorkspacePolicy | undefined
export function preflightWorkspace(input: WorkspacePolicy & {
  sessionCwd?: unknown
  additionalCwds?: unknown[]
  expectedProjectId?: string
}): WorkspacePreflightResult
export interface WorkspaceView {
  ok: true
  currentCwd: string
  environmentCwds: string[]
  host: null
}
export function resolveHostGuardConfig(config: unknown): {
  prefixes: string[]
  server?: ManagedServerConfig
  workspacePolicy?: WorkspacePolicy
}
export function evaluateToolCall(
  execution: { name: string; agent?: { session?: { header?: unknown } } },
  prefixes: readonly string[],
  workspacePolicy?: WorkspacePolicy,
  workspaceView?: WorkspaceView | { ok: false },
):
  | {
      allow: boolean
      sessionKind: SessionKind
      reason?: string
      code?: string
      name?: string
    }
  | undefined
export function apply(
  ctx: unknown,
  config?: { toolPrefixes?: string[]; server?: unknown },
): void
