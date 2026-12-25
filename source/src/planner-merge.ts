// Three-way merge for independent edits to the same day. Inputs are treated as
// immutable; equality is structural so stale clients cannot erase new tasks.
import { stableJson } from './stable-json';
type Item = Record<string, unknown> & { id: string };
type Day = Record<string, unknown> & { tasks: Item[] };

const equal = (a: unknown, b: unknown) => stableJson(a) === stableJson(b);

// A task completed on another device must not disappear when a stale client
// removes it. Preserve the completed copy; leave all other delete/edit races
// as explicit conflicts rather than guessing which edit to discard.
function completedOnlyChange(before: Item, after: Item) {
  if (before.done !== false || after.done !== true) return false;
  const { done: _beforeDone, ...beforeFields } = before;
  const { done: _afterDone, ...afterFields } = after;
  return equal(beforeFields, afterFields);
}

function mergeFields(base: Record<string, unknown>, local: Record<string, unknown>, remote: Record<string, unknown>, dayFields = false) {
  const result: Record<string, unknown> = { ...remote };
  const conflicts: string[] = [];
  // Older saved days omit these fields. The UI presents those omissions as
  // empty values; treat only those established defaults as equivalent, so
  // adding a note is not mistaken for a concurrent edit.
  const fieldValue = (record: Record<string, unknown>, key: string) => {
    if (dayFields && key === "dayNote" && record[key] == null) return "";
    if (dayFields && key === "retiredAutoTaskIds" && record[key] == null) return [];
    return record[key];
  };
  for (const key of new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)])) {
    const before = fieldValue(base, key), ours = fieldValue(local, key), theirs = fieldValue(remote, key);
    if (equal(ours, before)) continue;
    if (!equal(theirs, before) && !equal(ours, theirs)) {
      // One note simply continues the other (text typed after an interrupted
      // save): the longer one contains both, so nothing is lost.
      if (dayFields && key === "dayNote" && typeof ours === "string" && typeof theirs === "string") {
        if (ours.startsWith(theirs)) { result[key] = ours; continue; }
        if (theirs.startsWith(ours)) continue;
      }
      conflicts.push(key);
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(local, key)) result[key] = local[key];
    else delete result[key];
  }
  return { result, conflicts };
}

export function mergePlannerDay(base: Day, local: Day, remote: Day) {
  const { tasks: bt, ...b } = base;
  const { tasks: lt, ...l } = local;
  const { tasks: rt, ...r } = remote;
  const merged = mergeFields(b, l, r, true);
  const conflicts = [...merged.conflicts];
  const byId = (items: Item[]) => new Map(items.map(item => [item.id, item]));
  const bm = byId(bt), lm = byId(lt), rm = byId(rt);
  const tasks: Item[] = [];
  for (const id of new Set([...rm.keys(), ...lm.keys(), ...bm.keys()])) {
    const before = bm.get(id), ours = lm.get(id), theirs = rm.get(id);
    if (!before) {
      if (ours && theirs && !equal(ours, theirs)) conflicts.push(`tasks.${id}`);
      const value = theirs ?? ours;
      if (value) tasks.push(value);
    } else if (!ours || !theirs) {
      const survivor = ours ?? theirs;
      if (survivor && !equal(survivor, before)) {
        if (!completedOnlyChange(before, survivor)) conflicts.push(`tasks.${id}`);
        tasks.push(survivor);
      }
    } else {
      const item = mergeFields(before, ours, theirs);
      conflicts.push(...item.conflicts.map(key => `tasks.${id}.${key}`));
      tasks.push(item.result as Item);
    }
  }
  return { day: { ...merged.result, tasks } as Day, conflicts };
}
