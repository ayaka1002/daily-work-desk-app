import { mergePlannerDay } from "./planner-merge";
import { PlannerCloud, SaveConflict } from "./cloud";
import { stableJson } from "./stable-json";

type Item = Record<string, unknown> & { id: string };
type Day = Record<string, unknown> & { tasks: Item[] };
type Entry = { base: Day | null; local: Day | null };
type Journal = Record<string, Entry>;
const KEY = "daily-work-planner-v1-pending-v2";
const EMPTY: Day = { tasks: [] };
function merge(base: Day | null, local: Day | null, remote: Day | null) {
  if (local === null) {
    if (stableJson(base) !== stableJson(remote)) throw new Error("削除対象が別端末で変更されています");
    return null;
  }
  if (remote === null && base !== null && stableJson(local) !== stableJson(base))
    throw new Error("別端末で削除された項目が変更されています");
  if (remote === null && base !== null) return null;
  const result = mergePlannerDay(base ?? EMPTY, local, remote ?? EMPTY);
  if (result.conflicts.length) throw new Error("同じ項目の変更が競合しています");
  return result.day;
}

export class PlannerJournal {
  private cloud: PlannerCloud;
  private queue: Promise<void> = Promise.resolve();
  private entries: Journal;
  private acknowledged = new Map<string, { base: Day | null; local: Day | null; saved: Day | null }>();
  constructor(private onChange: (count: number, error?: string) => void, cloud = new PlannerCloud()) {
    this.cloud = cloud;
    try { this.entries = JSON.parse(localStorage.getItem(KEY) || "{}"); }
    catch { throw new Error("未送信データを読み取れません"); }
    this.onChange(Object.keys(this.entries).length);
  }
  private persist() {
    localStorage.setItem(KEY, JSON.stringify(this.entries));
    this.onChange(Object.keys(this.entries).length);
  }
  enqueue(date: string, base: Day | null | undefined, local: Day | null) {
    const old = this.entries[date];
    const ack = this.acknowledged.get(date);
    // A successful save can finish before the page updates its cloud baseline.
    // Rebase subsequent edits from that save's local state, not the older
    // baseline, so our own earlier edit is not mistaken for another device's.
    if (!old && ack && stableJson(base ?? null) === stableJson(ack.base)) {
      try {
        this.entries[date] = { base: ack.saved, local: merge(ack.local, local, ack.saved) };
        this.persist();
        return;
      } catch {
        // A real conflict remains queued against the original baseline.
      }
    }
    this.entries[date] = { base: old ? old.base : base ?? null, local };
    this.persist();
  }
  count() { return Object.keys(this.entries).length; }
  flushOnExit() {
    for (const [date, entry] of Object.entries(this.entries)) this.cloud.trySaveOnExit(date, entry.base, entry.local);
  }
  flush() {
    const run = async () => {
      try {
        for (const date of Object.keys(this.entries)) await this.flushDay(date);
        this.onChange(this.count());
      } catch (error) {
        this.onChange(this.count(), error instanceof Error ? error.message : "保存できません");
        throw error;
      }
    };
    const pending = this.queue.then(run, run);
    this.queue = pending.catch(() => undefined);
    return pending;
  }
  private async flushDay(date: string) {
    for (let attempt = 0; attempt < 8; attempt++) {
      const entry = this.entries[date];
      if (!entry) return;
      const captured = stableJson(entry);
      const remote = await this.cloud.readDay(date);
      const merged = merge(entry.base, entry.local, remote.day);
      let saved;
      try { saved = await this.cloud.writeDay(date, merged, remote.version); }
      catch (error) { if (error instanceof SaveConflict) continue; throw error; }
      this.acknowledged.set(date, { base: entry.base, local: entry.local, saved: saved.day });
      const latest = this.entries[date];
      if (!latest) return;
      if (stableJson(latest) === captured) delete this.entries[date];
      else {
        const next = merge(entry.local, latest.local, saved.day);
        this.entries[date] = { base: saved.day, local: next };
      }
      this.persist();
    }
    if (this.entries[date]) throw new Error("競合のため再送が必要です");
  }
}
