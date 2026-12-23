import { mergePlannerDay } from './planner-merge';
type Day = Record<string, unknown> & {tasks: Array<Record<string, unknown> & {id: string}>};

// Construct an exit-time write only when it is safe to rebase onto an
// observed server version. The caller still has to use a revision condition.
export function prepareExitWrite(base: Day | null, local: Day | null, known: Day | null): Day | null {
  if (local === null || (base !== null && known === null) || !Array.isArray(local.tasks) ||
      new Set(local.tasks.map(item => item.id)).size !== local.tasks.length) return null;
  const merged = mergePlannerDay(base ?? {tasks:[]}, local, known ?? {tasks:[]});
  if (merged.conflicts.length || !Array.isArray(merged.day.tasks) ||
      new Set(merged.day.tasks.map(item => item.id)).size !== merged.day.tasks.length ||
      new TextEncoder().encode(JSON.stringify(merged.day)).byteLength >= 60 * 1024) return null;
  return merged.day;
}
