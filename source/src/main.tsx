/// <reference types="vite/client" />
import { useEffect, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import type { Session } from '@supabase/supabase-js';
import { client } from './cloud';
import { privateLabels, setPrivateLabels } from './private-labels';
import Planner from './Planner';
import './globals.css';

function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [ready, setReady] = useState(false);
  const [email, setEmail] = useState('');
  const [message, setMessage] = useState('');
  const [settingsReady, setSettingsReady] = useState(false);
  const [settingsError, setSettingsError] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  useEffect(() => {
    void client.auth.getSession().then(({ data }) => { setSession(data.session); setReady(true); });
    const { data } = client.auth.onAuthStateChange((_event, next) => { setSession(next); setReady(true); });
    return () => data.subscription.unsubscribe();
  }, []);
  useEffect(() => {
    let cancelled = false;
    setSettingsReady(false); setSettingsError(false);
    if (!session) return;
    void (async () => {
      const { data, error } = await client.from('planner_settings').select('ui_labels').maybeSingle();
      if (cancelled) return;
      try {
        if (error || !data) throw error ?? new Error('設定がありません');
        setPrivateLabels(data.ui_labels);
        if (import.meta.env.VITE_DWD_QA === 'true') privateLabels.recurringRules = [];
        setSettingsReady(true);
      } catch { setSettingsError(true); }
    })();
    return () => { cancelled = true; };
  }, [session?.user.id, reloadKey]);
  async function signIn(event: FormEvent) {
    event.preventDefault();
    const { error } = await client.auth.signInWithOtp({ email, options: {
      shouldCreateUser: false,
      emailRedirectTo: `${window.location.origin}${import.meta.env.BASE_URL}`,
    } });
    setMessage(error ? 'ログイン用メールを送信できませんでした。' : '届いたメールのリンクを開いてください。');
  }
  if (!ready) return <main className="app-shell">読み込み中...</main>;
  if (!session) return <main className="app-shell"><h1>DAILY WORK DESK</h1><p>ログインして予定を開きます。</p>
    <form onSubmit={signIn}><label>メールアドレス <input type="email" value={email} onChange={e => setEmail(e.target.value)} required /></label><button type="submit">ログイン用メールを送る</button></form>
    <p role="status">{message}</p></main>;
  if (settingsError) return <main className="app-shell"><p>設定を読み込めませんでした。接続をご確認ください。</p><button onClick={() => setReloadKey(n => n + 1)}>再読込</button></main>;
  if (!settingsReady) return <main className="app-shell">読み込み中...</main>;
  return <>{import.meta.env.VITE_DWD_QA === 'true' && <div role="alert" style={{background:'#fff0bf',padding:'1rem',textAlign:'center',fontWeight:700}}>移行テスト専用：本番の予定ではありません。入力しないでください。</div>}<Planner /></>;
}

createRoot(document.getElementById('root')!).render(<App />);
