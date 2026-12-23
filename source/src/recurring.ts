import type { FeedPlan } from './feed-merge';

export type RecurringRule = {
  idPrefix: string; kind: 'interval' | 'monthly' | 'month_end';
  day?: number; intervalDays?: number; anchor?: string; horizonDays?: number;
  task: { lane: string; title: string; owner: string; durationMinutes: number; source: string };
};
const DAY = 86400000;
const dateText = (d: Date) => d.toISOString().slice(0, 10);

export function addRecurringTasks<T extends FeedPlan>(days: Record<string, T>, rules: RecurringRule[], today: string, makeDay: (date: string) => T) {
  const next = { ...days }, existing = new Set<string>(), retired = new Set<string>();
  for (const day of Object.values(days)) {
    for (const task of day.tasks) { existing.add(task.id); if (typeof task.originId === 'string') existing.add(task.originId); }
    for (const id of day.retiredAutoTaskIds ?? []) retired.add(id);
  }
  const base = new Date(`${today}T00:00:00Z`);
  if (Number.isNaN(base.getTime())) return next;
  const add = (rule: RecurringRule, date: string) => {
    const id = `${rule.idPrefix}${date}`;
    if (date < today || existing.has(id) || retired.has(id)) return;
    const plan = next[date] ?? makeDay(date);
    if (plan.tasks.some(t => t.title === rule.task.title && t.lane === rule.task.lane)) return;
    next[date] = { ...plan, tasks: [...plan.tasks, { ...rule.task, id, originId: id, done: false }] };
    existing.add(id);
  };
  for (const rule of rules) {
    if (!/^auto-[a-z0-9-]+-$/.test(rule.idPrefix) || !rule.task || !rule.task.title || !rule.task.owner ||
      !['mine','client','team','support'].includes(rule.task.lane)) continue;
    if (rule.kind === 'interval') {
      const anchor = new Date(`${rule.anchor}T00:00:00Z`).getTime();
      const interval = rule.intervalDays ?? 0, horizon = rule.horizonDays ?? 0;
      if (!Number.isFinite(anchor) || interval < 1 || interval > 365 || horizon < 1 || horizon > 730) continue;
      const start = Math.max(0, Math.ceil((base.getTime() - anchor) / (interval * DAY)));
      for (let tick = start; anchor + tick * interval * DAY <= base.getTime() + horizon * DAY; tick++)
        add(rule, dateText(new Date(anchor + tick * interval * DAY)));
    } else if (rule.kind === 'monthly' || rule.kind === 'month_end') {
      for (let offset = 0; offset < 18; offset++) {
        const y = base.getUTCFullYear(), m = base.getUTCMonth() + offset;
        const end = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
        const n = rule.kind === 'month_end' ? end : rule.day ?? 0;
        if (n < 1 || n > end) continue;
        add(rule, dateText(new Date(Date.UTC(y, m, n))));
      }
    }
  }
  return next;
}
