// Pure additive feed merge; manual work and completion are never rewritten.
export type FeedTask = { id: string; date: string; lane: string; title: string; owner: string; durationMinutes?: number; source?: string };
export type FeedPlan = { tasks: Array<Record<string, any> & { id: string }>; retiredAutoTaskIds?: string[]; [key: string]: unknown };

function sourceKey(raw: string): string | null {
  const id = raw.replace(/^auto-/, '');
  const current = id.match(/^rem-(\d+)-(\d{4}-\d{2}-\d{2})(?:-|$)/);
  if (current) return `${current[1]}:${current[2]}`;
  const descriptive = id.match(/^rem-(\d+)-.+-(\d{4}-\d{2}-\d{2})(?:-|$)/);
  if (descriptive) return `${descriptive[1]}:${descriptive[2]}`;
  const legacy = id.match(/^reminder-(\d{4}-\d{2}-\d{2})-(\d+)(?:-|$)/);
  return legacy ? `${legacy[2]}:${legacy[1]}` : null;
}

export function addFeedTasks<T extends FeedPlan>(days: Record<string, T>, feed: FeedTask[], makeDay: (date: string) => T) {
  const next = { ...days };
  const identities = new Set<string>();
  const retired = new Set<string>();
  const sourceKeys = new Set<string>();
  for (const plan of Object.values(days)) {
    for (const id of plan.retiredAutoTaskIds ?? []) { retired.add(id); const key = sourceKey(id); if (key) sourceKeys.add(key); }
    for (const task of plan.tasks) {
      identities.add(task.id);
      if (typeof task.originId === 'string') identities.add(task.originId);
      const key = sourceKey(typeof task.originId === 'string' ? task.originId : task.id);
      if (key) sourceKeys.add(key);
    }
  }
  for (const item of feed) {
    if (!/^rem-\d+-\d{4}-\d{2}-\d{2}$/.test(item.id) || !/^\d{4}-\d{2}-\d{2}$/.test(item.date) ||
      !item.id.endsWith(`-${item.date}`) || !item.title || !item.owner ||
      !['mine','client','team','support'].includes(item.lane)) continue;
    const id = `auto-${item.id}`;
    const key = sourceKey(id);
    if (identities.has(id) || retired.has(id) || (key && sourceKeys.has(key))) continue;
    const plan = next[item.date] ?? makeDay(item.date);
    if (plan.tasks.some(task => task.title === item.title && task.lane === item.lane)) continue;
    const task = { id, originId: id, lane: item.lane, title: item.title, owner: item.owner,
      durationMinutes: item.durationMinutes ?? (item.lane === 'team' || item.lane === 'support' ? 10 : 60),
      source: item.source ?? (item.lane === 'team' || item.lane === 'support' ? 'check' : 'planned'), done: false };
    next[item.date] = { ...plan, tasks: [...plan.tasks, task] };
    identities.add(id);
    if (key) sourceKeys.add(key);
  }
  return next;
}
