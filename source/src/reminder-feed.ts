type Series = [string, string, string, string, number, string, string[]];
export async function parseReminderFeed(value: string) {
  let json = value;
  if (value.startsWith('gz:')) {
    const bytes = Uint8Array.from(atob(value.slice(3)), c => c.charCodeAt(0));
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    json = await new Response(stream).text();
  }
  const parsed = JSON.parse(json);
  if (!parsed || typeof parsed !== 'object') throw new Error('リマインドを読み込めません');
  if (!Array.isArray(parsed.s) && !Array.isArray(parsed.tasks)) throw new Error('リマインドを読み込めません');
  if (parsed.r !== undefined && (!Array.isArray(parsed.r) || parsed.r.some((id: unknown) => typeof id !== 'string'))) throw new Error('リマインドを読み込めません');
  const tasks = Array.isArray(parsed.s) ? (parsed.s as Series[]).flatMap(([row, lane, title, owner, durationMinutes, source, dates]) =>
    dates.map(date => ({ id: `rem-${row}-${date}`, date, lane, title, owner, durationMinutes, source })))
    : Array.isArray(parsed.tasks) ? parsed.tasks : [];
  return {
    mode: parsed.mode === 'snapshot' || parsed.m === 'snapshot' ? 'snapshot' : 'daily',
    generatedFor: parsed.g,
    retiredReminderIds: Array.isArray(parsed.r) ? parsed.r : [],
    retiredReminderTitles: Array.isArray(parsed.rt) ? parsed.rt : [],
    tasks,
  };
}
