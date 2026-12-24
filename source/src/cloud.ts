import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { parseReminderFeed } from './reminder-feed';
import { prepareExitWrite } from './exit-write';

const API_URL = import.meta.env?.VITE_DWD_QA === 'true' && import.meta.env?.VITE_DWD_QA_API_URL
  ? import.meta.env.VITE_DWD_QA_API_URL : 'https://qrnugffqxziyweipvifa.supabase.co';
const PUBLIC_KEY = 'sb_publishable_raEqbKPYp53pBOO4wE8kTg_XC1IKoel';
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const PLANNER_TABLE = import.meta.env?.VITE_DWD_QA === 'true' ? 'planner_qa_days' : 'planner_days';

// The publishable key identifies the project, not a user. Access to rows is
// restricted by the database to the owner's authenticated identity.
export const client = createClient(API_URL, PUBLIC_KEY, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
});

export type Day = Record<string, unknown> & { tasks: Array<Record<string, unknown> & { id: string }> };
export type VersionedDay = { day: Day | null; version: number };
export class SaveConflict extends Error {}
const exitCache = new Map<string, VersionedDay>();
let exitOwner: string | null = null, exitToken: string | null = null, allDatesRead = false;
void client.auth.getSession().then(({data}) => {
  exitOwner = data.session?.user.id ?? null;
  exitToken = data.session?.access_token ?? null;
});
client.auth.onAuthStateChange((_event, session) => {
  if (exitOwner !== (session?.user.id ?? null)) { exitCache.clear(); allDatesRead = false; }
  exitOwner = session?.user.id ?? null;
  exitToken = session?.access_token ?? null;
});

async function ownerId(db: SupabaseClient): Promise<string> {
  const { data, error } = await db.auth.getUser();
  if (error || !data.user) throw new Error('ログインが必要です');
  return data.user.id;
}

export class PlannerCloud {
  constructor(private db: SupabaseClient = client, private table: 'planner_days' | 'planner_qa_days' = PLANNER_TABLE) {}

  async readReminderFeed() {
    const owner = await ownerId(this.db);
    const { data, error } = await this.db.from('planner_feeds').select('payload')
      .eq('owner_id', owner).eq('id', import.meta.env?.VITE_DWD_QA === 'true' ? 'qa_reminders' : 'external_reminders').maybeSingle();
    if (error || !data || typeof data.payload !== 'string') throw new Error('自動予定を取得できません');
    return parseReminderFeed(data.payload);
  }

  async readAll(): Promise<Record<string, Day>> {
    const owner = await ownerId(this.db);
    const days: Record<string, Day> = {};
    for (let start = 0; ; start += 500) {
      const { data, error } = await this.db.from(this.table)
        .select('plan_date,payload,revision').eq('owner_id', owner)
        .order('plan_date').range(start, start + 499);
      if (error || !data) throw new Error('予定を読み込めません');
      for (const row of data) {
        if (row.payload !== null) days[row.plan_date] = row.payload as Day;
        if (this.table === PLANNER_TABLE && owner === exitOwner) exitCache.set(row.plan_date, {day:row.payload as Day | null,version:row.revision});
      }
      if (data.length < 500) { if (this.table === PLANNER_TABLE && owner === exitOwner) allDatesRead = true; return days; }
    }
  }

  async readDay(date: string): Promise<VersionedDay> {
    if (!ISO_DATE.test(date)) throw new Error('日付が正しくありません');
    const owner = await ownerId(this.db);
    const { data, error } = await this.db.from(this.table).select('payload,revision')
      .eq('owner_id', owner).eq('plan_date', date).maybeSingle();
    if (error) throw new Error('最新の予定を読み込めません');
    const value = data ? { day: data.payload as Day | null, version: data.revision } : { day: null, version: 0 };
    if (this.table === PLANNER_TABLE && owner === exitOwner) exitCache.set(date,value);
    return value;
  }

  async writeDay(date: string, day: Day | null, version: number): Promise<VersionedDay> {
    if (!ISO_DATE.test(date) || !Number.isSafeInteger(version) || version < 0)
      throw new Error('保存データが正しくありません');
    if (day !== null && (!Array.isArray(day.tasks) || day.tasks.some(t => typeof t.id !== 'string') ||
      new Set(day.tasks.map(t => t.id)).size !== day.tasks.length))
      throw new Error('タスクの内容が正しくありません');
    if (new TextEncoder().encode(JSON.stringify(day)).byteLength >= 60 * 1024)
      throw new Error('1日分のデータが大きすぎます');
    const owner = await ownerId(this.db);
    const result = version === 0
      ? await this.db.from(this.table).insert({ owner_id: owner, plan_date: date, payload: day, revision: 1 })
          .select('payload,revision').maybeSingle()
      : await this.db.from(this.table).update({ payload: day, revision: version + 1, updated_at: new Date().toISOString() })
          .eq('owner_id', owner).eq('plan_date', date).eq('revision', version)
          .select('payload,revision').maybeSingle();
    if (result.error?.code === '23505' || (!result.error && !result.data)) throw new SaveConflict();
    if (result.error || !result.data) throw new Error('予定を保存できません');
    const value = { day: result.data.payload as Day | null, version: result.data.revision };
    if (this.table === PLANNER_TABLE && owner === exitOwner) exitCache.set(date,value);
    return value;
  }

  trySaveOnExit(date: string, base: Day | null, day: Day | null) {
    if (!exitOwner || !exitToken || !ISO_DATE.test(date) || day === null || !allDatesRead) return;
    const known = exitCache.get(date) ?? {day:null,version:0};
    // Rebase only against the exact cached version. A conflict, deletion or
    // stale version stays in the journal for normal read-and-merge retry.
    const merged = prepareExitWrite(base, day, known.day);
    if (!merged) return;
    const endpoint = new URL(`${API_URL}/rest/v1/${this.table}`);
    const body: Record<string, unknown> = {payload:merged,revision:known.version + 1};
    let method = 'POST';
    if (known.version === 0) { body.owner_id = exitOwner; body.plan_date = date; }
    else {
      method = 'PATCH'; endpoint.searchParams.set('owner_id',`eq.${exitOwner}`);
      endpoint.searchParams.set('plan_date',`eq.${date}`); endpoint.searchParams.set('revision',`eq.${known.version}`);
      body.updated_at = new Date().toISOString();
    }
    // Do not acknowledge this fire-and-forget request: only a later readback
    // can remove the pending journal entry, whether this request wins or not.
    void fetch(endpoint, {method,keepalive:true,headers:{apikey:PUBLIC_KEY,Authorization:`Bearer ${exitToken}`,'Content-Type':'application/json',Prefer:'return=minimal'},body:JSON.stringify(body)}).catch(() => {});
  }
}

export async function plannerFetch(input: string, options?: RequestInit): Promise<Response> {
  const url = new URL(input, window.location.origin);
  if (options?.method && options.method !== 'GET') return Response.json({ error: 'Unsupported' }, { status: 405 });
  try {
    const cloud = new PlannerCloud();
    if (url.pathname === '/api/planner' && !url.search) return Response.json({ days: await cloud.readAll() });
    if (url.pathname === '/api/planner' && url.searchParams.has('backups')) {
      if (PLANNER_TABLE === 'planner_qa_days') return Response.json({ backups: [] });
      const owner = await ownerId(client);
      const { data, error } = await client.from('planner_history').select('id,created_at')
        .eq('owner_id', owner).order('created_at', { ascending: false });
      if (error) throw error;
      return Response.json({ backups: data.map(row => ({ id: row.id, createdAt: row.created_at })) });
    }
    if (url.pathname === '/api/planner' && url.searchParams.has('backup')) {
      if (PLANNER_TABLE === 'planner_qa_days') return Response.json({ error: 'Unsupported' }, { status: 404 });
      const owner = await ownerId(client);
      const { data, error } = await client.from('planner_history').select('days')
        .eq('owner_id', owner).eq('id', url.searchParams.get('backup')!).single();
      if (error || !data) throw error ?? new Error('保存履歴がありません');
      return Response.json({ days: data.days });
    }
    return Response.json({ error: 'Unsupported' }, { status: 404 });
  } catch {
    return Response.json({ error: '読み込みできません' }, { status: 503 });
  }
}
