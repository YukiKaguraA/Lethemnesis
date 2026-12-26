import { isWriteBlockedSession } from './policy.ts'
import { contradictionHint, newestFirst, readScope } from './read.ts'
import type { BriefModule, RecordEntry } from './types.ts'

const MAX_LINES = 3
const MAX_POINTS = 500
const PREFERENCE_POINTS = 100

function confirmed(r: RecordEntry): boolean {
  return r.status === 'confirmed' && r.kind !== 'hypothesis' && r.kind !== 'working_plan'
}

function formatLine(r: RecordEntry, budget: number, hint?: string): string {
  const conditions = Object.entries(r.conditions)
    .map(([key, value]) => key + '=' + value).join(', ')
  const label = '[' + r.space + '/' + r.id + ' ' + r.kind + '/' + r.stage + ']'
  const line = [label, hint, r.topic, conditions, r.text].filter(Boolean).join(' ')
  const points = Array.from(line.replace(/\s+/gu, ' ').trim())
  return points.length > budget ? points.slice(0, budget - 1).join('') + '…' : points.join('')
}

export const brief: BriefModule['brief'] = (ctx, target) => {
  const scope = readScope(ctx, target)
  if ('error' in scope) return { error: 'unbound' }
  const current = scope.records.filter(confirmed).sort(newestFirst)
  const localOnly = isWriteBlockedSession(ctx.binding) || ctx.binding.allow_global_fallback === false
  const global = scope.target.space === 'global' || localOnly ? scope : readScope(ctx, { space: 'global' })
  if ('error' in global) return { error: 'unbound' }

  // A more specific approved preference has priority over a global default.
  const preference = current.find((r) => r.kind === 'preference') ??
    global.records.filter((r) => confirmed(r) && r.kind === 'preference').sort(newestFirst)[0]
  const lines: string[] = []
  let remaining = MAX_POINTS
  if (preference) {
    const records = preference.space === 'global' ? global.records : scope.records
    const line = formatLine(preference, PREFERENCE_POINTS, contradictionHint(preference, records))
    lines.push(line)
    remaining -= Array.from(line).length
  }

  const pin = scope.target.space === 'project' ? ctx.projectState?.pinned : null
  const eligible = current.filter(r => r.kind !== 'preference')
  const pinned = pin && eligible.find(r => r.id === pin.id && r.rev === pin.rev)
  const ordered = pinned ? [pinned, ...eligible.filter(r => r !== pinned)] : eligible
  const facts = ordered.slice(0, MAX_LINES - lines.length)
  for (const [index, r] of facts.entries()) {
    // Count separators and reserve a share for every remaining record.
    if (lines.length) remaining--
    const left = facts.length - index
    const budget = Math.floor((remaining - left + 1) / left)
    const line = formatLine(r, budget, contradictionHint(r, scope.records))
    lines.push(line)
    remaining -= Array.from(line).length
  }
  return { lines, text: lines.join('\n') }
}
