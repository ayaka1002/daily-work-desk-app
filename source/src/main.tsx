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
  const [password, setPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [passwordMessage, setPasswordMessage] = useState('');
  const [busy, setBusy] = useState(false);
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
    setBusy(true);
    const { error } = await client.auth.signInWithOtp({ email, options: {
      shouldCreateUser: false,
      emailRedirectTo: `${window.location.origin}${import.meta.env.BASE_URL}`,
    } });
    setBusy(false);
    setMessage(error ? 'ログイン用メールを送信できませんでした。' : '届いたメールのリンクを開いてください。');
  }
  async function signInWithPassword() {
    if (!email || !password || busy) { setMessage('メールアドレスとパスワードを入力してください。'); return; }
    setBusy(true); setMessage('');
    const { error } = await client.auth.signInWithPassword({ email, password });
    setBusy(false);
    if (error) setMessage('ログインできませんでした。メールアドレスとパスワードを確認してください。');
    else setPassword('');
  }
  async function savePassword(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (newPassword.length < 12) { setPasswordMessage('パスワードは12文字以上にしてください。'); return; }
    if (newPassword !== confirmPassword) { setPasswordMessage('確認用のパスワードが一致しません。'); return; }
    setBusy(true); setPasswordMessage('');
    const { error } = await client.auth.updateUser({ password: newPassword });
    setBusy(false);
    if (error) { setPasswordMessage('設定できませんでした。もう一度ログインが必要な場合があります。'); return; }
    setNewPassword(''); setConfirmPassword('');
    setPasswordMessage('設定しました。スマホで同じメールアドレスとパスワードを使ってログインできます。');
  }
  if (!ready) return <main className="app-shell">読み込み中...</main>;
  if (!session) return <main className="app-shell"><h1>DAILY WORK DESK</h1><p>ログインして予定を開きます。</p>
    <form onSubmit={signIn}><label>メールアドレス <input type="email" autoComplete="email" value={email} onChange={e => setEmail(e.target.value)} required /></label><button type="submit" disabled={busy}>ログイン用メールを送る</button>
      <label>パスワード <input type="password" autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)} /></label><button type="button" disabled={busy} onClick={signInWithPassword}>パスワードでログイン</button></form>
    <p role="status">{message}</p></main>;
  if (settingsError) return <main className="app-shell"><p>設定を読み込めませんでした。接続をご確認ください。</p><button onClick={() => setReloadKey(n => n + 1)}>再読込</button></main>;
  if (!settingsReady) return <main className="app-shell">読み込み中...</main>;
  return <>{import.meta.env.VITE_DWD_QA === 'true' && <div role="alert" style={{background:'#fff0bf',padding:'1rem',textAlign:'center',fontWeight:700}}>移行テスト専用：本番の予定ではありません。入力しないでください。</div>}
    <details style={{maxWidth:1580,margin:'8px auto',padding:'0 12px'}}>
      <summary>スマホ用にパスワードを設定</summary>
      <form onSubmit={savePassword} style={{maxWidth:480,display:'grid',gap:8,marginTop:8}}>
        <p>ログイン済みのこの端末で設定します。設定すると、これまでのパスワードがあれば変更されます。パスワードはチャットに送らないでください。</p>
        <label>新しいパスワード（12文字以上）<input type="password" autoComplete="new-password" minLength={12} value={newPassword} onChange={e=>setNewPassword(e.target.value)} required /></label>
        <label>もう一度入力<input type="password" autoComplete="new-password" minLength={12} value={confirmPassword} onChange={e=>setConfirmPassword(e.target.value)} required /></label>
        <button type="submit" disabled={busy}>パスワードを設定</button>
        <p role="status">{passwordMessage}</p>
      </form>
    </details><Planner /></>;
}

createRoot(document.getElementById('root')!).render(<App />);
