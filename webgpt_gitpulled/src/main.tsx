import React, { useState, useEffect, useRef, useCallback } from 'react';
import { createRoot } from 'react-dom/client';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import {
  Plus,
  Search,
  MessageSquare,
  Settings,
  PanelLeftClose,
  Menu,
  ArrowUp,
  Square,
  Paperclip,
  Camera,
  X,
  Copy,
  Check,
  Sun,
  Moon,
  LogOut,
  ShieldCheck,
  ArrowDown,
  RotateCcw,
  Pencil,
  Trash2,
  Download,
  GitBranch,
  Image as ImageIcon,
  Users,
  BookOpen,
  Mic,
  Share2,
  FolderOpen,
} from 'lucide-react';
import { api, setCsrf, type Chat, type Snapshot, type Message } from './api';
import 'katex/dist/katex.min.css';
import './style.css';
function CopyButton({ text, label = 'Kopieren' }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      className="quiet"
      title={label}
      aria-label={label}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
          setTimeout(() => setCopied(false), 1800);
        } catch {
          alert('Kopieren nicht möglich. Bitte Text markieren.');
        }
      }}
    >
      {copied ? <Check size={15} /> : <Copy size={15} />}
      <span>{copied ? 'Kopiert' : label}</span>
    </button>
  );
}
function Modal({
  title,
  close,
  children,
}: {
  title: string;
  close: () => void;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      onCancel={close}
      onClick={(e) => {
        if (e.target === ref.current) close();
      }}
    >
      <div className="modal-head">
        <h2>{title}</h2>
        <button className="icon" aria-label="Schließen" onClick={close}>
          <X />
        </button>
      </div>
      {children}
    </dialog>
  );
}
function Login({ configured, done }: { configured: boolean; done: () => void }) {
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [register, setRegister] = useState(false),
    [notice, setNotice] = useState('');
  return (
    <main className="login">
      <div className="login-card">
        <div className="brand-mark">
          <MessageSquare />
        </div>
        <span className="eyebrow">PRIVATER CHAT</span>
        <h1>Willkommen</h1>
        <p>
          {configured
            ? register
              ? 'Beantrage einen Zugang. Ein Admin muss das Konto anschließend freischalten.'
              : 'Melde dich an, um deine Gespräche fortzusetzen.'
            : 'Richte deinen persönlichen Zugang ein. Nur du kannst dich hier anmelden.'}
        </p>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            setError('');
            setNotice('');
            const d = Object.fromEntries(new FormData(e.currentTarget));
            try {
              const action = configured ? (register ? 'register' : 'login') : 'setup';
              const result = await api<any>('/auth/' + action, 'POST', d);
              if (register) {
                setNotice(result.message || 'Antrag gespeichert.');
                setRegister(false);
              } else done();
            } catch (e) {
              setError((e as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          {!configured && (
            <label>
              Einrichtungsschlüssel
              <input aria-label="Einrichtungsschlüssel" name="key" required autoComplete="off" />
              <small>
                Auf diesem PC: <code>Get-Content .data/setup-key</code>
              </small>
            </label>
          )}
          <label>
            Benutzername
            <input name="username" autoComplete="username" required maxLength={80} />
          </label>
          <label>
            Passwort
            <input
              aria-label="Passwort"
              type="password"
              name="password"
              minLength={12}
              maxLength={128}
              autoComplete={configured && !register ? 'current-password' : 'new-password'}
              required
            />
            <small>Mindestens 12 Zeichen.</small>
          </label>
          {error && (
            <p role="alert" className="error">
              {error}
            </p>
          )}
          <button className="primary" disabled={busy}>
            {busy ? 'Einen Moment …' : configured ? register ? 'Zugang beantragen' : 'Anmelden' : 'Admin-Konto einrichten'}
            <ArrowUp size={18} />
          </button>
        </form>
        {notice && <p className="success" role="status">{notice}</p>}
        {configured && (
          <button className="quiet login-switch" onClick={() => { setRegister((v) => !v); setError(''); setNotice(''); }}>
            {register ? 'Zur Anmeldung' : 'Neuen Zugang beantragen'}
          </button>
        )}
        <div className="login-note">
          <ShieldCheck size={16} /> Ein eigener Zugang. Ein eigener Gesprächsverlauf.
        </div>
      </div>
    </main>
  );
}
function Preferences({ close, onLogout, isAdmin, isSuperuser, openAdmin, openSuperuser }: { close: () => void; onLogout: () => void; isAdmin: boolean; isSuperuser: boolean; openAdmin: () => void; openSuperuser: () => void }) {
  const [status, setStatus] = useState<any>(null),
    [sessions, setSessions] = useState<any[]>([]),
    [modelPreferences, setModelPreferences] = useState<any>(null),
    [modelPreferencesLoading, setModelPreferencesLoading] = useState(true),
    [login, setLogin] = useState<any>(),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const refresh = useCallback(async () => {
    try {
      setStatus(await api('/status'));
      setSessions(await api('/sessions'));
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => {
    void refresh();
    const t = setInterval(refresh, 5000);
    return () => clearInterval(t);
  }, [refresh]);
  useEffect(() => {
    let active = true;
    api('/preferences')
      .then((value) => { if (active) setModelPreferences(value); })
      .catch((e) => { if (active) setError((e as Error).message); })
      .finally(() => { if (active) setModelPreferencesLoading(false); });
    return () => { active = false; };
  }, []);
  async function action(fn: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await fn();
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const limits = status?.limits?.rateLimitsByLimitId
    ? Object.values(status.limits.rateLimitsByLimitId)
    : status?.limits?.rateLimits
      ? [status.limits.rateLimits]
      : [];
  const effortLabels: Record<string, string> = {
    minimal: 'Minimal',
    low: 'Niedrig',
    medium: 'Mittel',
    high: 'Hoch',
    xhigh: 'Sehr hoch (xhigh)',
    max: 'Maximal',
  };
  const effortLabel = (value: string) => effortLabels[value] || value;
  const saveModelPreferences = (patch: { reasoningEffort?: string; fastMode?: boolean; humanizerEnabled?: boolean; cleanTextEnabled?: boolean }) => {
    if (!modelPreferences) return;
    const next = {
      reasoningEffort: patch.reasoningEffort ?? modelPreferences.reasoningEffort,
      fastMode: patch.fastMode ?? modelPreferences.fastMode,
      humanizerEnabled: patch.humanizerEnabled ?? modelPreferences.humanizerEnabled,
      cleanTextEnabled: patch.cleanTextEnabled ?? modelPreferences.cleanTextEnabled,
    };
    void action(async () => {
      setModelPreferences(await api('/preferences', 'PUT', next));
    });
  };
  return (
    <Modal title="Einstellungen" close={close}>
      <section className="settings-section">
        <h3>Antwortverhalten</h3>
        <p className="muted">Diese Auswahl gilt für deine Antworten in allen Chats.</p>
        <label className="settings-control">
          <span>
            <strong>Thinking-Stufe</strong>
            <small>Legt fest, wie viel Denkaufwand Codex für eine Antwort verwendet.</small>
          </span>
          <select
            aria-label="Thinking-Stufe"
            value={modelPreferences?.reasoningEffort || ''}
            disabled={busy || modelPreferencesLoading || !modelPreferences?.effortOptions?.length}
            onChange={(e) => saveModelPreferences({ reasoningEffort: e.target.value })}
          >
            {modelPreferences?.effortOptions?.map((option: any) => (
              <option key={option.value} value={option.value}>{effortLabel(option.value)}</option>
            ))}
          </select>
        </label>
        {modelPreferences?.effortOptions?.length ? (
          <small className="settings-note">
            {modelPreferences.effortOptions.find((option: any) => option.value === modelPreferences.reasoningEffort)?.description}
          </small>
        ) : (
          <small className="settings-note">
            {modelPreferencesLoading ? 'Modelloptionen werden geladen …' : 'Thinking-Stufen sind momentan nicht verfügbar.'}
          </small>
        )}
        <label className="settings-toggle">
          <input
            type="checkbox"
            checked={!!modelPreferences?.fastMode}
            disabled={busy || modelPreferencesLoading || (!modelPreferences?.fastModeAvailable && !modelPreferences?.fastMode)}
            onChange={(e) => saveModelPreferences({ fastMode: e.target.checked })}
          />
          <span>
            <strong>Fast-Modus</strong>
            <small>Schnellere Antworten, mit höherem Verbrauch deines ChatGPT-Kontingents.</small>
          </span>
        </label>
        <p className="muted">
          Modell: {modelPreferences?.modelName || (modelPreferencesLoading ? 'wird geladen …' : 'nicht verfügbar')}.
          {' '}Tempo und Mehrverbrauch hängen vom Modell und deinem Konto ab.
        </p>
        {!modelPreferencesLoading && !modelPreferences?.fastModeAvailable && (
          <p className="settings-note">Das aktuell gewählte Modell bietet Fast derzeit nicht an.</p>
        )}
        <label className="settings-toggle">
          <input
            type="checkbox"
            checked={modelPreferences?.humanizerEnabled ?? true}
            disabled={busy || modelPreferencesLoading || !modelPreferences}
            onChange={(e) => saveModelPreferences({ humanizerEnabled: e.target.checked })}
          />
          <span>
            <strong>Humanizer-Stil</strong>
            <small>Im Hintergrund angewendet; die Antwort erwähnt diese Stilprüfung nicht.</small>
          </span>
        </label>
        <label className="settings-toggle">
          <input
            type="checkbox"
            checked={modelPreferences?.cleanTextEnabled ?? true}
            disabled={busy || modelPreferencesLoading || !modelPreferences}
            onChange={(e) => saveModelPreferences({ cleanTextEnabled: e.target.checked })}
          />
          <span>
            <strong>Textpflege</strong>
            <small>Zusätzliche Formulierungshilfe im Hintergrund. Wasserzeichen und Herkunftshinweise bleiben erhalten.</small>
          </span>
        </label>
      </section>
      {isAdmin && <section className="settings-section">
        <h3>ChatGPT-Verbindung</h3>
        <p className="status-line">
          <i className={status?.account ? 'dot good' : 'dot'} />
          {status === null ? 'Verbindungsstatus wird geprüft' : status?.account
            ? `Mit ChatGPT verbunden · ${status.account.planType || 'Konto'}`
            : status?.connected
              ? 'Anmeldung erforderlich'
              : 'Codex nicht verbunden'}
        </p>
        <p className="muted">
          Dein Plus-Konto wird ausschließlich durch Codex genutzt. Keine kostenpflichtige
          API-Alternative.
        </p>
        {status === null ? null : !status.connected ? (
          <button
            className="secondary"
            disabled={busy}
            onClick={() =>
              action(async () => {
                await api('/codex/connect', 'POST');
              })
            }
          >
            Codex verbinden
          </button>
        ) : !status?.account ? (
          <button
            className="primary"
            disabled={busy}
            onClick={() => action(async () => setLogin(await api('/codex/login', 'POST')))}
          >
            Mit ChatGPT anmelden
          </button>
        ) : (
          <button
            className="secondary"
            disabled={busy}
            onClick={() =>
              action(async () => {
                await api('/codex/logout', 'POST');
                setLogin(null);
              })
            }
          >
            ChatGPT abmelden
          </button>
        )}
        {login && !status?.account && (
          <div className="device-code">
            <p>Öffne die offizielle Anmeldeseite und gib diesen Code ein:</p>
            <strong>{login.userCode}</strong>
            <a href={login.verificationUrl} target="_blank" rel="noreferrer">
              ChatGPT-Anmeldeseite öffnen ↗
            </a>
          </div>
        )}
        {isAdmin && <>
        <h3>Nutzungslimits</h3>
        {limits.length ? (
          limits.map((l: any, i) => (
            <div key={i} className="limits">
              <b>{l.limitName || l.limitId || 'Codex'}</b>
              {['primary', 'secondary'].map(
                (k) =>
                  l[k] && (
                    <div key={k}>
                      <label>
                        {l[k].windowDurationMins
                          ? `${Math.round(l[k].windowDurationMins / 60)}-Stunden-Fenster`
                          : k === 'primary'
                            ? 'Aktuelles Fenster'
                            : 'Weiteres Fenster'}
                        <span>{l[k].usedPercent}% verbraucht</span>
                      </label>
                      <progress max={100} value={l[k].usedPercent} />
                      {l[k].resetsAt && (
                        <small>
                          Zurücksetzung: {new Date(l[k].resetsAt * 1000).toLocaleString('de-DE')}
                        </small>
                      )}
                    </div>
                  ),
              )}
            </div>
          ))
        ) : (
          <p className="muted">Momentan keine Limitdaten verfügbar.</p>
        )}
        </>}
        <h3>Bildfunktionen</h3>
        <p className="muted">
          {status?.imagesVerified
            ? 'Ein echtes Bild wurde in dieser Installation erfolgreich empfangen. Weitere Bilder unterliegen deinen Kontolimits.'
            : 'Bildeingabe und natives Bildwerkzeug sind angebunden. Erstellung und Bearbeitung sind für dieses Konto noch nicht durch einen erfolgreichen Bildtest bestätigt.'}
        </p>
      </section>}
      {isAdmin && (
        <section className="settings-section">
          <h3>Verwaltung</h3>
          <p className="muted">Konten, App-Nutzung und individuelle Stundenlimits verwalten.</p>
          <button className="secondary" onClick={openAdmin}><Users size={16} /> Admin-Panel</button>
          {isSuperuser && <button className="secondary" onClick={openSuperuser}><ShieldCheck size={16} /> Superuser-Bereich</button>}
        </section>
      )}
      <section className="settings-section">
        <h3>Internetrecherche</h3>
        <p className="muted">
          {status?.webSearchEnabled
            ? status?.webSearchVerified
              ? 'Die integrierte Websuche wurde in dieser Installation erfolgreich verwendet. Quellen erscheinen bei recherchierten Antworten als Links.'
              : 'Die integrierte Websuche ist aktiviert. Sie wird erst nach der ersten erfolgreichen Recherche als bestätigt angezeigt.'
            : 'Die Websuche ist in dieser Installation deaktiviert.'}
        </p>
        <h3>Angemeldete Geräte</h3>
        {sessions.map((s) => (
          <div className="session" key={s.id}>
            <div>
              <strong>{s.current ? 'Dieses Gerät' : 'Weitere Sitzung'}</strong>
              <small>{s.label}</small>
              <small>Seit {new Date(s.created_at).toLocaleDateString('de-DE')}</small>
            </div>
            <button
              className="quiet"
              onClick={() =>
                action(async () => {
                  await api('/sessions/' + s.id, 'DELETE');
                  if (s.current) onLogout();
                })
              }
            >
              Widerrufen
            </button>
          </div>
        ))}
        <button
          className="secondary"
          onClick={() =>
            action(async () => {
              await api('/auth/logout', 'POST');
              onLogout();
            })
          }
        >
          <LogOut size={16} /> Abmelden
        </button>
      </section>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </Modal>
  );
}
function AdminPanel({ close, isSuperuser }: { close: () => void; isSuperuser: boolean }) {
  const [data, setData] = useState<any>(),
    [models, setModels] = useState<any>(),
    [error, setError] = useState(''),
    [passwordUpdatedFor, setPasswordUpdatedFor] = useState<string | null>(null),
    [busy, setBusy] = useState(false);
  const refresh = useCallback(async () => {
    try {
      const [users, catalog] = await Promise.all([api('/admin/users'), api('/admin/models')]);
      setData(users); setModels(catalog);
    } catch (e) { setError((e as Error).message); }
  }, []);
  useEffect(() => { void refresh(); }, [refresh]);
  async function change(id: string, body: any) {
    setBusy(true); setError('');
    try { await api('/admin/users/' + id, 'PATCH', body); await refresh(); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  async function resetPassword(id: string, password: string, form: HTMLFormElement) {
    setBusy(true); setError(''); setPasswordUpdatedFor(null);
    try {
      await api('/admin/users/' + id, 'PATCH', { password });
      form.reset();
      setPasswordUpdatedFor(id);
      await refresh();
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  return <Modal title="Admin-Panel" close={close}>
    <section className="admin-summary">
      <span>{data?.users?.length || 0}<small>Konten</small></span>
      <span>{data?.users?.reduce((n: number, u: any) => n + u.turns, 0) || 0}<small>Anfragen</small></span>
      <span>{data?.users?.reduce((n: number, u: any) => n + u.images, 0) || 0}<small>Bilder</small></span>
      <span>{Number(data?.users?.reduce((n: number, u: any) => n + u.tokens, 0) || 0).toLocaleString('de-DE')}<small>Tokens</small></span>
    </section>
    {error && <p className="error" role="alert">{error}</p>}
    <section className="admin-model">
      <h3>Globales Modell</h3>
      <p className="muted">Gilt für alle neuen und fortgesetzten Antworten. Es werden nur Modelle aus deinem aktuellen Codex-Katalog mit Bildeingabe angezeigt.</p>
      <select aria-label="Globales Modell" value={models?.selected || ''} disabled={busy || !models} onChange={(e) => {
        setBusy(true); setError('');
        api('/admin/models', 'PUT', { model: e.target.value || null }).then(refresh).catch((x) => setError(x.message)).finally(() => setBusy(false));
      }}>
        <option value="">Codex-Standard {models?.configured ? '(' + models.configured + ')' : ''}</option>
        {(models?.models || []).map((m: any) => <option key={m.id} value={m.id}>{m.name}{m.isDefault ? ' · empfohlen' : ''}</option>)}
      </select>
    </section>
    <form onSubmit={(e) => {
      e.preventDefault(); const form = new FormData(e.currentTarget); setBusy(true); setError('');
      api('/admin/users', 'POST', { username: form.get('username'), password: form.get('password'), role: form.get('role'), accountGroup: form.get('account-group'), rateLimitPerHour: Number(form.get('limit')), tokenLimitFiveHours: Number(form.get('token-five')), tokenLimitWeek: Number(form.get('token-week')), imageLimitPerHour: Number(form.get('image-limit')), webSearchLimitPerHour: Number(form.get('search-limit')), uploadLimitMb: Number(form.get('upload-limit')), parallelTurnLimit: Number(form.get('parallel-limit')) })
        .then(() => { (e.currentTarget as HTMLFormElement).reset(); return refresh(); })
        .catch((x) => setError(x.message)).finally(() => setBusy(false));
    }} className="admin-create">
      <h3>Konto anlegen</h3>
      <input name="username" aria-label="Neuer Benutzername" placeholder="Benutzername" required maxLength={80} />
      <input name="password" aria-label="Neues Passwort" placeholder="Passwort (mindestens 12 Zeichen)" type="password" required minLength={12} maxLength={128} />
      <select name="role" aria-label="Rolle"><option value="member">Mitglied</option><option value="admin">Admin</option>{isSuperuser && <option value="superuser">Superuser</option>}</select>
      <input name="account-group" aria-label="Kontogruppe" placeholder="Gruppe, z. B. Schule" maxLength={80} />
      <input name="limit" aria-label="Stundenlimit" type="number" min={1} max={10000} defaultValue={60} />
      <label>Tokenlimit 5 Std. <input name="token-five" aria-label="Tokenlimit für fünf Stunden" type="number" min={0} max={1000000000} defaultValue={0} /></label>
      <label>Tokenlimit Woche <input name="token-week" aria-label="Wöchentliches Tokenlimit" type="number" min={0} max={1000000000} defaultValue={0} /></label>
      <label>Bilder / Std. <input name="image-limit" type="number" min={0} defaultValue={0} /></label>
      <label>Websuchen / Std. <input name="search-limit" type="number" min={0} defaultValue={0} /></label>
      <label>Upload MB <input name="upload-limit" type="number" min={0} defaultValue={0} /></label>
      <label>Parallele Antworten <input name="parallel-limit" type="number" min={1} defaultValue={1} /></label>
      <button className="primary" disabled={busy}>Konto erstellen</button>
    </form>
    <div className="admin-users">
      {(data?.users || []).map((u: any) => <article key={u.id} className="admin-user">
        <div><strong>{u.username}</strong><small>{u.role === 'superuser' ? 'Superuser' : u.role === 'admin' ? 'Admin' : 'Mitglied'} · {u.account_group || 'ohne Gruppe'} · {u.active ? 'aktiv' : 'deaktiviert'} · {u.sessions} Sitzungen</small></div>
        <p>
          {u.turns} Anfragen · {u.images} Bilder · {u.web_searches} Suchen<br />
          {u.turns_last_hour}/{u.rate_limit_per_hour} Anfragen in der letzten Stunde<br />
          <strong>{Number(u.tokens || 0).toLocaleString('de-DE')} Tokens</strong> gesamt · {Number(u.tokens_five_hours || 0).toLocaleString('de-DE')} in 5 Std. · {Number(u.tokens_week || 0).toLocaleString('de-DE')} diese Woche<br />
          Eingabe: {Number(u.input_tokens || 0).toLocaleString('de-DE')} · Ausgabe inkl. Reasoning: {Number(u.output_tokens || 0).toLocaleString('de-DE')}
        </p>
        <small>Tokenlimit: 5 Std. {u.token_limit_five_hours ? Number(u.token_limit_five_hours).toLocaleString('de-DE') : 'unbegrenzt'} · Woche {u.token_limit_week ? Number(u.token_limit_week).toLocaleString('de-DE') : 'unbegrenzt'} (0 = unbegrenzt)</small>
        <form className="admin-edit" onSubmit={(e) => { e.preventDefault(); const form = new FormData(e.currentTarget); void change(u.id, { username: form.get('username'), accountGroup: form.get('account-group'), rateLimitPerHour: Number(form.get('limit')), tokenLimitFiveHours: Number(form.get('token-five')), tokenLimitWeek: Number(form.get('token-week')), imageLimitPerHour: Number(form.get('image-limit')), webSearchLimitPerHour: Number(form.get('search-limit')), uploadLimitMb: Number(form.get('upload-limit')), parallelTurnLimit: Number(form.get('parallel-limit')) }); }}>
          <label>Tokenlimit 5 Std. <input name="token-five" aria-label={'Tokenlimit für fünf Stunden für ' + u.username} type="number" min={0} max={1000000000} defaultValue={u.token_limit_five_hours} /></label>
          <label>Tokenlimit Woche <input name="token-week" aria-label={'Wöchentliches Tokenlimit für ' + u.username} type="number" min={0} max={1000000000} defaultValue={u.token_limit_week} /></label>
          <label>Bilder / Std. <input name="image-limit" type="number" min={0} defaultValue={u.image_limit_per_hour} /></label>
          <label>Websuchen / Std. <input name="search-limit" type="number" min={0} defaultValue={u.web_search_limit_per_hour} /></label>
          <label>Upload MB <input name="upload-limit" type="number" min={0} defaultValue={u.upload_limit_mb} /></label>
          <label>Parallele Antworten <input name="parallel-limit" type="number" min={1} defaultValue={u.parallel_turn_limit} /></label>
          <input name="username" aria-label={'Benutzername für ' + u.username} defaultValue={u.username} required maxLength={80} />
          <input name="account-group" aria-label={'Kontogruppe für ' + u.username} defaultValue={u.account_group || ''} placeholder="Gruppe, z. B. Arbeit" maxLength={80} />
          <label>Stundenlimit <input name="limit" aria-label={'Stundenlimit für ' + u.username} type="number" min={1} max={10000} defaultValue={u.rate_limit_per_hour} /></label>
          <button className="secondary" disabled={busy}>Änderungen speichern</button>
        </form>
        <form className="admin-reset" onSubmit={(e) => {
          e.preventDefault();
          const form = e.currentTarget;
          const password = String(new FormData(form).get('password') || '');
          void resetPassword(u.id, password, form);
        }}>
          <label>Neues Passwort für {u.username}<input name="password" aria-label={'Neues Passwort für ' + u.username} placeholder="Mindestens 12 Zeichen" type="password" autoComplete="new-password" required minLength={12} maxLength={128} /></label>
          <button className="secondary" disabled={busy || (u.role === 'superuser' && !isSuperuser)}>Passwort zurücksetzen</button>
          {passwordUpdatedFor === u.id && <small className="success" role="status">Passwort geändert. Andere Sitzungen dieses Kontos wurden abgemeldet.</small>}
        </form>
        <div className="admin-actions"><button className="quiet" disabled={busy} onClick={() => void change(u.id, { active: !u.active })}>{u.active ? 'Deaktivieren' : 'Freischalten'}</button>{(isSuperuser || u.role !== 'superuser') && <button className="quiet" disabled={busy} onClick={() => void change(u.id, { role: u.role === 'admin' ? 'member' : 'admin' })}>{u.role === 'admin' ? 'Zum Mitglied machen' : 'Zum Admin machen'}</button>}</div>
      </article>)}
    </div>
    <p className="muted">Die Zähler zeigen App-Aktionen und Codex-Tokenwerte, keine privaten Nachrichteninhalte. Tokenwerte und globale Codex-Limits sind nur hier im Admin-Panel sichtbar.</p>
  </Modal>;
}
function SuperuserPanel({ close, openChat }: { close: () => void; openChat: (id: string) => void }) {
  const [data, setData] = useState<any>(), [audit, setAudit] = useState<any[]>([]), [warnings, setWarnings] = useState<any[]>([]), [group, setGroup] = useState(''), [account, setAccount] = useState(''),
    [query, setQuery] = useState(''), [chats, setChats] = useState<any[]>([]), [selected, setSelected] = useState<any>(),
    [days, setDays] = useState(30), [instructions, setInstructions] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const refresh = useCallback(async () => {
    try { const [overview, auditEvents, warningEvents] = await Promise.all([api('/superuser/overview' + (account ? '?userId=' + account : group ? '?group=' + encodeURIComponent(group) : '')), api<any[]>('/superuser/audit'), api<any[]>('/superuser/warnings')]); setData(overview); setAudit(auditEvents); setWarnings(warningEvents); }
    catch (e) { setError((e as Error).message); }
  }, [account, group]);
  const findChats = useCallback(async () => {
    try {
      const p = new URLSearchParams(); if (account) p.set('userId', account); if (group) p.set('group', group); if (query) p.set('q', query);
      setChats(await api('/superuser/chats?' + p));
    } catch (e) { setError((e as Error).message); }
  }, [account, group, query]);
  useEffect(() => { void refresh(); void findChats(); }, [refresh, findChats]);
  const groups: string[] = Array.from(new Set<string>((data?.accounts || []).map((a: any) => String(a.account_group || '')).filter(Boolean)));
  return <Modal title="Superuser-Bereich" close={close}>
    <p className="muted">Dieser Bereich enthält private Inhalte aller Konten. Nutze ihn nur für die von dir verwalteten Konten.</p>
    {error && <p className="error" role="alert">{error}</p>}
    <section className="superuser-filters">
      <select aria-label="Kontogruppe filtern" value={group} onChange={(e) => { setGroup(e.target.value); setAccount(''); }}><option value="">Alle Gruppen</option>{groups.map((g: string) => <option key={g}>{g}</option>)}</select>
      <select aria-label="Konto filtern" value={account} onChange={(e) => { setAccount(e.target.value); setGroup(''); }}><option value="">Alle Konten</option>{(data?.accounts || []).map((a: any) => <option key={a.id} value={a.id}>{a.username}{a.account_group ? ' · ' + a.account_group : ''}</option>)}</select>
    </section>
    <section className="admin-summary">
      <span>{data?.accounts?.length || 0}<small>Konten</small></span><span>{chats.length}<small>Chats</small></span>
      <span>{Number((data?.events || []).reduce((n: number, e: any) => n + e.delta_total_tokens, 0)).toLocaleString('de-DE')}<small>Tokens im Protokoll</small></span>
      <span>{data?.events?.length || 0}<small>Token-Ereignisse</small></span>
    </section>
    {warnings.length > 0 && <section className="superuser-section"><h3>Warnungen</h3>{warnings.map((w) => <p className="error" key={w.id}>{w.username}{w.account_group ? ' · ' + w.account_group : ''}: {w.failed ? w.failed + ' fehlgeschlagene Antworten in 24 Std.' : 'Bildlimit erreicht'}</p>)}</section>}
    <section className="superuser-section"><h3>Token-Protokoll</h3><p className="muted">Zeitpunkt = Empfang des Tokenstands vom Codex App Server; Δ = seit dem vorherigen Stand derselben Antwort neu verbrauchte Tokens.</p>
      <div className="usage-log">{(data?.events || []).slice(0, 80).map((e: any) => <div key={e.id}><time>{new Date(e.observed_at).toLocaleString('de-DE')}</time><b>{e.username}</b><span>{e.account_group || 'ohne Gruppe'}</span><strong>+{Number(e.delta_total_tokens).toLocaleString('de-DE')} Tokens</strong><small>Stand {Number(e.total_tokens).toLocaleString('de-DE')} · Ein {e.delta_input_tokens} · Aus {e.delta_output_tokens + e.delta_reasoning_output_tokens}</small></div>)}</div>
    </section>
    <section className="superuser-section"><h3>Audit-Protokoll</h3><p className="muted">Kontoverwaltung und Projektänderungen. Private Chatinhalte werden nicht protokolliert.</p><div className="usage-log">{audit.slice(0, 80).map((e) => <div key={e.id}><time>{new Date(e.created_at).toLocaleString('de-DE')}</time><b>{e.kind}</b><span>{e.actor_username || 'System'}</span><strong>{e.target_username || ''}</strong></div>)}</div></section>
    <section className="superuser-section"><h3>Chats durchsuchen</h3><input aria-label="Chats durchsuchen" value={query} placeholder="Titel oder Nachrichteninhalt" onChange={(e) => setQuery(e.target.value)} />
      <div className="superuser-chats">{chats.map((c) => <button key={c.id} className="chat-link" onClick={() => api('/superuser/chats/' + c.id).then(setSelected).catch((e) => setError(e.message))}><span><b>{c.title}</b><small>{c.username} · {c.account_group || 'ohne Gruppe'} · {c.message_count} Nachrichten</small></span><time>{new Date(c.updated_at).toLocaleDateString('de-DE')}</time></button>)}</div>
      {selected && <div className="superuser-preview"><h4>{selected.chat.title}</h4><p className="muted">{selected.messages.length} Nachrichten · schreibgeschützte Ansicht</p>{selected.messages.map((m: Message) => <article className={'message ' + m.role} key={m.id}><RenderMessage m={m} chatId={selected.chat.id} zoom={() => {}} /></article>)}</div>}
    </section>
    <section className="superuser-section"><h3>Zusammenfassung erzeugen</h3><p className="muted">Erstellt einen neuen Chat in deinem Superuserkonto. Verwendet werden Textnachrichten der gewählten Konten bzw. Gruppe aus dem Zeitraum; Bildinhalte werden nicht ausgewertet.</p>
      <label>Zeitraum <input aria-label="Zeitraum in Tagen" type="number" min={1} max={3650} value={days} onChange={(e) => setDays(Number(e.target.value))} /> Tage</label>
      <textarea aria-label="Zusatzvorgabe für Zusammenfassung" value={instructions} onChange={(e) => setInstructions(e.target.value)} placeholder="Optional: Worauf soll die Auswertung besonders achten?" />
      <button className="primary" disabled={busy} onClick={() => { setBusy(true); setError(''); api<any>('/superuser/summaries', 'POST', { userIds: account ? [account] : [], accountGroup: group, days, instructions }).then((r) => { close(); openChat(r.chat.id); }).catch((e) => setError(e.message)).finally(() => setBusy(false)); }}>Zusammenfassung starten</button>
    </section>
  </Modal>;
}
function GalleryPanel({ close, openChat }: { close: () => void; openChat: (id: string) => void }) {
  const [images, setImages] = useState<any[]>([]), [error, setError] = useState('');
  useEffect(() => { void api<any[]>('/gallery').then(setImages).catch((e) => setError(e.message)); }, []);
  return <Modal title="Bildgalerie" close={close}><p className="muted">Bilder aus deinen Gesprächen.</p>{error && <p className="error">{error}</p>}<div className="gallery-grid">{images.map((image) => <button key={image.id} className="gallery-item" onClick={() => { close(); openChat(image.chat_id); }}><img src={'/api/files/' + image.id} alt={image.title} /><small>{image.title}</small></button>)}</div></Modal>;
}
function ProjectKnowledgeModal({ project, close, shareFile }: { project: any; close: () => void; shareFile: (id: string, name: string) => void }) {
  const [files, setFiles] = useState<any[]>([]), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const refresh = useCallback(async () => setFiles(await api('/projects/' + project.id + '/files')), [project.id]);
  useEffect(() => { void refresh().catch((e) => setError((e as Error).message)); }, [refresh]);
  async function upload(selected: FileList | null) {
    if (!selected?.length) return;
    setBusy(true); setError('');
    try {
      for (const file of Array.from(selected)) {
        if (file.size > 32 * 1024 * 1024) throw Error(`${file.name} ist größer als 32 MB.`);
        const form = new FormData(); form.append('document', file);
        const artifact = await api<{ id: string }>('/documents', 'POST', form);
        const result = await api<{ extractionError?: string }>(`/projects/${project.id}/files`, 'POST', { artifactId: artifact.id });
        if (result.extractionError) setError(`${file.name}: ${result.extractionError}`);
      }
      await refresh();
    } catch (e) { setError((e as Error).message); await refresh().catch(() => {}); }
    finally { setBusy(false); if (input.current) input.current.value = ''; }
  }
  return <Modal title={`Fachwissen · ${project.name}`} close={close}>
    <p className="muted">Diese Dateien stehen automatisch in allen Chats dieses Fachs als Quellen bereit. Pro Frage werden passende Textabschnitte gesucht.</p>
    {error && <p className="error" role="alert">{error}</p>}
    <button className="secondary" disabled={busy || files.length >= 40} onClick={() => input.current?.click()}>
      <Paperclip size={16} /> {busy ? 'Datei wird verarbeitet …' : 'Dateien hinzufügen'}
    </button>
    <input hidden ref={input} type="file" accept=".pdf,.docx,.pptx,.xlsx,.csv,.txt" multiple onChange={(e) => void upload(e.target.files)} />
    <div className="project-knowledge-files">
      {files.length ? files.map((file) => (
        <div className="project-knowledge-file" key={file.id}>
          <div><strong>{file.name}</strong><small>{(file.bytes / 1024).toFixed(0)} KB · {file.characters ? `${Number(file.characters).toLocaleString('de-DE')} Zeichen indexiert` : file.extraction_error || 'Noch nicht lesbar indexiert'}</small></div>
          <button className="icon" aria-label={`${file.name} teilen`} title="Datei teilen" disabled={busy} onClick={() => shareFile(file.artifact_id, file.name)}><Share2 size={15} /></button>
          <button className="icon" aria-label={`${file.name} aus dem Fachwissen entfernen`} title="Aus Fachwissen entfernen" disabled={busy} onClick={async () => {
            setBusy(true); setError('');
            try { await api(`/projects/${project.id}/files/${file.id}`, 'DELETE'); await refresh(); }
            catch (e) { setError((e as Error).message); }
            finally { setBusy(false); }
          }}><X size={16} /></button>
        </div>
      )) : <p className="muted">Für dieses Fach sind noch keine Dateien hinterlegt.</p>}
    </div>
    <p className="upload-note">PDF, Word, PowerPoint, Excel, CSV und Textdateien · maximal 40 Dateien und 32 MB je Datei. Eingescannte PDFs benötigen OCR.</p>
  </Modal>;
}
function ShareManagerModal({ target, close, changed }: { target: { kind: 'chat' | 'file'; id: string; name: string }; close: () => void; changed: (left?: boolean) => void }) {
  const [data, setData] = useState<any>(null), [username, setUsername] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const endpoint = `/${target.kind === 'chat' ? 'chats' : 'files'}/${target.id}/shares`;
  const refresh = useCallback(async () => setData(await api(endpoint)), [endpoint]);
  useEffect(() => { void refresh().catch((e) => setError((e as Error).message)); }, [refresh]);
  const isOwner = target.kind === 'file' || !!data?.isOwner;
  async function share(e: React.FormEvent) {
    e.preventDefault(); setBusy(true); setError(''); setNotice('');
    try {
      const result = await api<{ username: string }>(endpoint, 'POST', { username });
      setNotice(`Mit ${result.username} geteilt.`); setUsername(''); await refresh(); changed();
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  async function remove(userId: string) {
    setBusy(true); setError('');
    try { await api(`${endpoint}/${userId}`, 'DELETE'); await refresh(); changed(); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  async function leave() {
    setBusy(true); setError('');
    try { await api(`${endpoint}/me`, 'DELETE'); changed(target.kind === 'chat'); close(); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  const shares = data?.shares || [];
  return <Modal title={target.kind === 'chat' ? `Gespräch teilen · ${target.name}` : `Datei teilen · ${target.name}`} close={close}>
    <p className="muted">{target.kind === 'chat' ? `Besitzer: ${data?.owner?.username || '…'}. Geteilte Nutzer sehen den Verlauf und können im selben Gespräch weiterschreiben.` : 'Geteilte Nutzer können die Datei ansehen, herunterladen und in ihren Gesprächen verwenden.'}</p>
    {error && <p className="error" role="alert">{error}</p>}{notice && <p className="success" role="status">{notice}</p>}
    {isOwner && data ? <form className="share-form" onSubmit={(e) => void share(e)}>
      <label>Nutzername des WebGPT-Kontos<input value={username} onChange={(e) => setUsername(e.target.value)} maxLength={80} autoComplete="off" required /></label>
      <button className="primary" disabled={busy || !username.trim()}><Share2 size={16} /> {busy ? 'Wird geteilt …' : 'Freigeben'}</button>
    </form> : !data ? <p className="muted">Freigaben werden geladen …</p> : null}
    <div className="share-list">
      <strong>{target.kind === 'chat' ? 'Zugriff auf dieses Gespräch' : 'Datei geteilt mit'}</strong>
      {!data ? <p className="muted">Freigaben werden geladen …</p> : shares.length ? shares.map((person: any) => <div className="share-row" key={person.user_id}><span>{person.username}</span>{isOwner && <button className="quiet" disabled={busy} onClick={() => void remove(person.user_id)}>Entfernen</button>}</div>) : <p className="muted">Noch keine weiteren Nutzer.</p>}
    </div>
    {!isOwner && data && target.kind === 'chat' && <button className="danger" disabled={busy} onClick={() => void leave()}>Geteiltes Gespräch verlassen</button>}
  </Modal>;
}
function SharedFilesModal({ close, useFile }: { close: () => void; useFile: (id: string) => void }) {
  const [files, setFiles] = useState<any[]>([]), [error, setError] = useState(''), [busy, setBusy] = useState<string | null>(null);
  useEffect(() => { void api<any[]>('/shared-files').then(setFiles).catch((e) => setError((e as Error).message)); }, []);
  return <Modal title="Mit mir geteilte Dateien" close={close}>
    {error && <p className="error" role="alert">{error}</p>}
    {files.length ? <div className="share-list">{files.map((file) => <div className="shared-file-row" key={file.id}>
      <span><strong>{file.name || 'Datei'}</strong><small>Geteilt von {file.shared_by} · {(file.bytes / 1024).toFixed(0)} KB</small></span>
      <a className="quiet" href={'/api/files/' + file.id + '?download=1'} download aria-label={`${file.name} herunterladen`}><Download size={15} /></a>
      <button className="secondary" onClick={() => useFile(file.id)}>In Chat übernehmen</button>
      <button className="quiet" disabled={busy === file.id} title="Freigabe verlassen" onClick={async () => {
        setBusy(file.id); setError('');
        try { await api(`/files/${file.id}/shares/me`, 'DELETE'); setFiles((current) => current.filter((item) => item.id !== file.id)); }
        catch (e) { setError((e as Error).message); }
        finally { setBusy(null); }
      }}>Freigabe verlassen</button>
    </div>)}</div> : <p className="muted">Es wurden noch keine Dateien mit dir geteilt.</p>}
  </Modal>;
}
function normalizeMath(text: string) {
  return text
    .replace(/\\\[\s*([\s\S]*?)\s*\\\]/g, (_, formula) => `\n\n$$\n${formula}\n$$\n\n`)
    .replace(/^\s*\[\s*((?=[^\n]*(?:\\|=|\^|_))[^\n]+?)\s*\]\s*$/gm, (_, formula) => `$$\n${formula}\n$$`);
}
type SpeechRecognitionLike = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onstart: (() => void) | null;
  onresult: ((event: any) => void) | null;
  onerror: ((event: any) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
};
function RenderMessage({ m, zoom, chatId, shareFile }: { m: Message; zoom: (id: string) => void; chatId: string; shareFile?: (id: string, name: string) => void }) {
  const text = normalizeMath(m.text);
  const workDownload = (href?: string) => {
    if (!href) return null;
    try {
      const parsed = new URL(href, window.location.origin);
      const prefix = '/data/work/' + chatId + '/';
      if (parsed.origin !== window.location.origin || !parsed.pathname.startsWith(prefix)) return null;
      const relative = decodeURIComponent(parsed.pathname.slice(prefix.length));
      if (!relative || relative.includes('\0')) return null;
      return '/api/chats/' + chatId + '/files?path=' + encodeURIComponent(relative);
    } catch { return null; }
  };
  return (
    <>
      <div className="markdown">
        {m.role === 'user' ? (
          <Markdown remarkPlugins={[remarkMath]} rehypePlugins={[[rehypeKatex, { strict: 'ignore', trust: false }]]}>{text}</Markdown>
        ) : (
          <Markdown
            remarkPlugins={[remarkGfm, remarkMath]}
            rehypePlugins={[[rehypeKatex, { strict: 'ignore', trust: false }]]}
            components={{
              pre: ({ children }) => (
                <div className="code-wrap">
                  <CopyButton
                    label="Code kopieren"
                    text={
                      React.isValidElement<{ children: string }>(children)
                        ? String(children.props.children).replace(/\n$/, '')
                        : ''
                    }
                  />
                  <pre>{children}</pre>
                </div>
              ),
              a: ({ href, children }) => {
                const download = workDownload(href);
                return download ? <a href={download} download>{children}</a> : <a href={href} target="_blank" rel="noreferrer">{children}</a>;
              },
              img: ({ alt }) => (
                <span className="muted">
                  {alt ? '[Bild: ' + alt + ']' : '[Bildverweis]'} – verfügbare Bilder erscheinen als
                  Anhang.
                </span>
              ),
            }}
          >
            {text}
          </Markdown>
        )}
      </div>
      {m.attachments.length > 0 && (
        <div className="message-images">
          {m.attachments.map((id) => (
            <div key={id}>
              {m.attachmentMeta?.[id]?.mime.startsWith('video/') ? (
                <video className="message-video" src={'/api/files/' + id} controls preload="metadata" />
              ) : m.attachmentMeta?.[id]?.mime.startsWith('image/') || !m.attachmentMeta?.[id] ? (
                <button
                  className="image-button"
                  onClick={() => zoom(id)}
                  aria-label="Bild vergrößern"
                >
                  <img
                    src={'/api/files/' + id}
                    alt={m.role === 'user' ? 'Hochgeladenes Bild' : 'Erzeugtes Bild'}
                    loading="lazy"
                  />
                </button>
              ) : null}
              <div className="attachment-actions">
                <a className="quiet" href={'/api/files/' + id + '?download=1'} download>
                  <Download size={14} /> {m.attachmentMeta?.[id]?.name || 'Herunterladen'}
                </a>
                {m.attachmentMeta?.[id]?.canShare && shareFile && <button className="quiet" onClick={() => shareFile(id, m.attachmentMeta?.[id]?.name || 'Datei')}><Share2 size={14} /> Teilen</button>}
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
function App() {
  const [auth, setAuth] = useState<any>(),
    [error, setError] = useState(''),
    [list, setList] = useState<Chat[]>([]),
    [projects, setProjects] = useState<any[]>([]),
    [tags, setTags] = useState<any[]>([]),
    [projectFilter, setProjectFilter] = useState(''),
    [showArchived, setShowArchived] = useState(false),
    [showTrash, setShowTrash] = useState(false),
    [showFavorites, setShowFavorites] = useState(false),
    [tagFilter, setTagFilter] = useState(''),
    [search, setSearch] = useState(''),
    [selected, setSelected] = useState<string | null>(null),
    [snap, setSnap] = useState<Snapshot | null>(null),
    [draft, setDraft] = useState(''),
    [provider, setProvider] = useState<'codex' | 'antigravity'>(() => localStorage.getItem('chatProvider') === 'antigravity' ? 'antigravity' : 'codex'),
    [deepResearch, setDeepResearch] = useState(false),
    [attachments, setAttachments] = useState<string[]>([]),
    [uploading, setUploading] = useState(false),
    [sending, setSending] = useState(false),
    [settings, setSettings] = useState(false),
    [admin, setAdmin] = useState(false),
    [superuser, setSuperuser] = useState(false),
    [gallery, setGallery] = useState(false),
    [projectKnowledge, setProjectKnowledge] = useState<any | null>(null),
    [shareTarget, setShareTarget] = useState<{ kind: 'chat' | 'file'; id: string; name: string } | null>(null),
    [sharedFilesOpen, setSharedFilesOpen] = useState(false),
    [voiceMode, setVoiceMode] = useState(false),
    [voiceStatus, setVoiceStatus] = useState(''),
    [voiceTranscript, setVoiceTranscript] = useState(''),
    [nav, setNav] = useState(false),
    [notice, setNotice] = useState(''),
    [online, setOnline] = useState(true),
    [zoom, setZoom] = useState<string | null>(null),
    [edit, setEdit] = useState<Message | null>(null),
    [editText, setEditText] = useState(''),
    [rename, setRename] = useState(false),
    [title, setTitle] = useState(''),
    [topics, setTopics] = useState<any[]>([]),
    [deleting, setDeleting] = useState(false),
    [follow, setFollow] = useState(true),
    [dark, setDark] = useState(() => localStorage.getItem('theme') !== 'light');
  const scroller = useRef<HTMLDivElement>(null),
    fileInput = useRef<HTMLInputElement>(null),
    cameraInput = useRef<HTMLInputElement>(null), documentInput = useRef<HTMLInputElement>(null),
    textarea = useRef<HTMLTextAreaElement>(null),
    active = useRef<string | null>(null),
    activeLocalTurn = useRef<{ chatId: string; turnId: string } | null>(null),
    pending = useRef<any>(null),
    pendingBranch = useRef<any>(null),
    voiceModeRef = useRef(false),
    recognitionRef = useRef<SpeechRecognitionLike | null>(null),
    voiceTurnRef = useRef<string | null>(null),
    startVoiceListeningRef = useRef<() => void>(() => {}),
    voiceSendRef = useRef<(text: string) => void>(() => {});
  const refreshAuth = useCallback(async () => {
    try {
      const a = await api('/auth');
      setCsrf(a.csrf || '');
      setAuth(a);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => {
    void refreshAuth();
    const out = () => {
      voiceModeRef.current = false;
      voiceTurnRef.current = null;
      recognitionRef.current?.abort();
      recognitionRef.current = null;
      window.speechSynthesis?.cancel();
      setVoiceMode(false);
      setVoiceStatus('');
      setVoiceTranscript('');
      setProjectKnowledge(null);
      setShareTarget(null);
      setSharedFilesOpen(false);
      setAuth((a: any) => ({ ...a, authenticated: false }));
      setSnap(null);
      setList([]);
      setDraft('');
      setAttachments([]);
      setSettings(false);
    };
    window.addEventListener('signed-out', out);
    return () => window.removeEventListener('signed-out', out);
  }, [refreshAuth]);
  useEffect(() => {
    const userId = auth?.user?.id;
    if (!userId) {
      setDeepResearch(false);
      return;
    }
    setDeepResearch(localStorage.getItem(`deepResearch:${userId}`) === 'true');
  }, [auth?.user?.id]);
  useEffect(() => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    localStorage.setItem('theme', dark ? 'dark' : 'light');
  }, [dark]);
  const refreshList = useCallback(async () => {
    if (auth?.authenticated)
      try {
        const query = new URLSearchParams({ q: search });
        if (projectFilter) query.set('projectId', projectFilter);
        if (showArchived) query.set('archived', 'true');
        if (showTrash) query.set('trash', 'true');
        if (showFavorites) query.set('favorite', 'true');
        if (tagFilter) query.set('tagId', tagFilter);
        const [chats, projectList, tagList] = await Promise.all([api<Chat[]>('/chats?' + query), api('/projects'), api('/tags')]);
        // SQLite json_group_array is returned as a JSON string. Normalize it at
        // the API boundary so rendering chat metadata can never crash on .join().
        setList(chats.map((chat: any) => ({ ...chat, tags: Array.isArray(chat.tags) ? chat.tags : (() => { try { const value = JSON.parse(chat.tags || '[]'); return Array.isArray(value) ? value : []; } catch { return []; } })() })));
        setProjects(projectList); setTags(tagList);
      } catch (e) {
        setError((e as Error).message);
      }
  }, [auth?.authenticated, search, projectFilter, showArchived, showTrash, showFavorites, tagFilter]);
  useEffect(() => {
    const t = setTimeout(refreshList, 150);
    return () => clearTimeout(t);
  }, [refreshList]);
  useEffect(() => {
    active.current = selected;
    setSnap(null);
    setNotice('');
    setFollow(true);
    if (!selected || !auth?.authenticated) return;
    let live = true,
      source: EventSource | undefined,
      loading = false,
      again = false;
    const load = async () => {
      if (loading) {
        again = true;
        return;
      }
      loading = true;
      do {
        again = false;
        try {
          const s = await api<Snapshot>('/chats/' + selected);
          if (live) {
            setSnap(s);
            if (!source) {
              source = new EventSource('/api/chats/' + selected + '/events?after=' + s.eventId);
              source.onopen = () => setOnline(true);
              source.onerror = () => setOnline(false);
              source.onmessage = (e) => {
                const event = JSON.parse(e.data);
                if (event.type === 'notice') setNotice(event.text);
                void load();
              };
            }
          }
        } catch (e) {
          if (live) {
            const message = (e as Error).message;
            setError(message);
            if (message === 'Gespräch nicht gefunden.') { setSnap(null); setSelected(null); setTopics([]); }
          }
        }
      } while (again && live);
      loading = false;
    };
    void load();
    const poll = setInterval(() => {
      void load();
      void refreshList();
    }, 5000);
    return () => {
      live = false;
      source?.close();
      clearInterval(poll);
    };
  }, [selected, auth?.authenticated]);
  useEffect(() => {
    if (!selected) { setTopics([]); return; }
    void api<any[]>('/chats/' + selected + '/topics').then(setTopics).catch(() => setTopics([]));
  }, [selected]);
  useEffect(() => {
    if (follow && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
  }, [snap, follow]);
  useEffect(() => {
    const t = textarea.current;
    if (t) {
      t.style.height = 'auto';
      t.style.height = Math.min(t.scrollHeight, 190) + 'px';
    }
  }, [draft]);
  const selectedChatIsOwner = !!snap && snap.chat.id === selected && snap.chat.is_owner !== 0;
  const activeTurn = snap?.turns.find((t) => ['starting', 'running'].includes(t.status));
  const running = !!activeTurn;
  const canStopRunning = selectedChatIsOwner || activeTurn?.requested_by === auth?.user?.id;
  useEffect(() => {
    if (snap?.chat.provider) {
      setProvider(snap.chat.provider);
      localStorage.setItem('chatProvider', snap.chat.provider);
    }
  }, [snap?.chat.id, snap?.chat.provider]);
  async function act(fn: () => Promise<void>) {
    setError('');
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    }
  }
  async function newChat() {
    await act(async () => {
      const c = await api<Chat>('/chats', 'POST', { provider, projectId: projectFilter || null });
      setSelected(c.id);
      setNav(false);
      setDraft('');
      setAttachments([]);
      pending.current = null;
      await refreshList();
    });
  }
  async function createProject() {
    const name = window.prompt('Name des Fachs oder Projekts');
    if (!name?.trim()) return;
    const instructions = window.prompt('Optionale Projektanweisungen für Codex', '') ?? '';
    await act(async () => { await api('/projects', 'POST', { name: name.trim(), instructions }); await refreshList(); });
  }
  function openProjectKnowledge(selectedProjectId = '') {
    const projectId = selectedProjectId || projectFilter || (snap?.chat as any)?.project_id;
    const project = projects.find((item) => item.id === projectId);
    if (!project) { setError('Wähle zuerst ein Fach in der Projektliste oder ordne diesen Chat einem Fach zu.'); return; }
    setProjectKnowledge(project);
  }
  async function addTopic() {
    if (!selected) return;
    const name = window.prompt('Thema für dieses Gespräch');
    if (!name?.trim()) return;
    await act(async () => { await api('/chats/' + selected + '/topics', 'POST', { name: name.trim() }); setTopics(await api('/chats/' + selected + '/topics')); });
  }
  async function assignProject() {
    if (!selected) return;
    const choices = projects.map((p) => p.name).join(', ');
    const name = window.prompt('Projektname (leer = entfernen):\n' + choices, snap?.chat && (snap.chat as any).project_name || '');
    if (name === null) return;
    const project = projects.find((p) => p.name.toLowerCase() === name.trim().toLowerCase());
    if (name.trim() && !project) { setError('Projekt nicht gefunden. Lege es zuerst in der Seitenleiste an.'); return; }
    await act(async () => { await api('/chats/' + selected, 'PATCH', { projectId: project?.id || null }); await refreshList(); setSnap(await api('/chats/' + selected)); });
  }
  async function addTag() {
    if (!selected) return;
    const name = window.prompt('Tag für dieses Gespräch'); if (!name?.trim()) return;
    await act(async () => { let tag = tags.find((t) => t.name.toLowerCase() === name.trim().toLowerCase()); if (!tag) tag = await api('/tags', 'POST', { name: name.trim() }); const chat = list.find((c) => c.id === selected) as any; await api('/chats/' + selected, 'PATCH', { tagIds: [...(chat?.tags ? chat.tags.map((n: string) => tags.find((t) => t.name === n)?.id).filter(Boolean) : []), tag.id] }); await refreshList(); });
  }
  async function addTask() {
    const projectId = (snap?.chat as any)?.project_id;
    if (!projectId) { setError('Ordne den Chat zuerst einem Projekt zu.'); return; }
    const title = window.prompt('Neue Projektaufgabe'); if (!title?.trim()) return;
    await act(async () => { await api('/projects/' + projectId + '/tasks', 'POST', { title: title.trim() }); });
  }
  async function upload(files: FileList | File[] | null) {
    if (!files) return;
    setUploading(true);
    await act(async () => {
      const arr = Array.from(files);
      if (attachments.length + arr.length > 12) throw Error('Maximal zwölf Anhänge pro Nachricht.');
      for (const file of arr) {
        const body = new FormData();
        const image = file.type.startsWith('image/') || /\.hei[cf]$/i.test(file.name);
        if (image) { const prepared = await appleImage(file); body.append('image', prepared); }
        else body.append('document', file);
        const r = await api(image ? '/uploads' : '/documents', 'POST', body);
        setAttachments((a) => [...a, r.id]);
      }
    });
    setUploading(false);
  }
  async function appleImage(file: File) {
    if (!/(image\/hei[cf]|\.hei[cf]$)/i.test(file.type + file.name)) return file;
    try {
      const { default: heic2any } = await import('heic2any');
      const converted = await heic2any({ blob: file, toType: 'image/jpeg', quality: 0.92 });
      const jpeg = Array.isArray(converted) ? converted[0] : converted;
      return new File([jpeg], file.name.replace(/\.hei[cf]$/i, '.jpg'), {
        type: 'image/jpeg',
        lastModified: file.lastModified,
      });
    } catch {
      throw Error('Das HEIC/HEIF-Foto konnte auf diesem Gerät nicht lokal in JPEG konvertiert werden. Bitte es als JPEG teilen oder erneut auswählen.');
    }
  }
  async function runLocalGemini(chatId: string, turnId: string, chat: Chat, text: string, fileIds: string[], useResearch: boolean, projectContext = '') {
    const files: Array<{ name: string; mime: string; data: string }> = [];
    for (const id of fileIds) {
      const metaResponse = await fetch('/api/files/' + id + '?meta=1', { credentials: 'same-origin' });
      if (!metaResponse.ok) throw Error('Ein Gemini-Anhang konnte nicht geladen werden.');
      const meta = await metaResponse.json();
      const fileResponse = await fetch('/api/files/' + id, { credentials: 'same-origin' });
      if (!fileResponse.ok) throw Error('Ein Gemini-Anhang konnte nicht geladen werden.');
      const bytes = new Uint8Array(await fileResponse.arrayBuffer());
      let binary = '';
      for (let i = 0; i < bytes.length; i += 32768)
        binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
      files.push({ name: meta.name, mime: meta.mime, data: btoa(binary) });
    }
    let response: Response;
    try {
      response = await fetch('http://127.0.0.1:34791/turn', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatId, turnId, text: text + projectContext, files, deepResearch: useResearch, conversationId: chat.antigravity_conversation_id || '' }),
        targetAddressSpace: 'loopback',
      } as RequestInit & { targetAddressSpace: 'loopback' });
    } catch {
      throw Error('Lokale Antigravity-Brücke nicht erreichbar. Starte npm run antigravity:bridge auf diesem PC und erlaube den lokalen Netzwerkzugriff im Browser.');
    }
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw Error(result.error || 'Die lokale Antigravity-Brücke ist nicht erreichbar.');
    const generated: string[] = [];
    for (const image of result.images || []) {
      const raw = atob(image.data);
      const bytes = Uint8Array.from(raw, (character) => character.charCodeAt(0));
      const form = new FormData();
      form.append('image', new File([bytes.buffer as ArrayBuffer], image.name || 'gemini-image.png', { type: image.mime || 'image/png' }));
      const saved = await api<{ id: string }>('/uploads', 'POST', form);
      generated.push(saved.id);
    }
    await api('/chats/' + chatId + '/complete-local', 'POST', {
      turnId, text: result.text || '', attachments: generated, conversationId: result.conversationId || '',
    });
  }
  async function send(textOverride?: string, fromVoice = false): Promise<boolean> {
    const text = textOverride === undefined ? draft : textOverride;
    if (sending || running || uploading || (!text.trim() && !attachments.length)) {
      if (fromVoice) {
        voiceTurnRef.current = null;
        setVoiceStatus('Die laufende Antwort wird erst beendet …');
      }
      return false;
    }
    setSending(true);
    setError('');
    const expectSpokenReply = fromVoice || voiceModeRef.current;
    if (expectSpokenReply) {
      voiceTurnRef.current = 'pending';
      setVoiceStatus('Die Nachricht wird gesendet …');
      recognitionRef.current?.stop();
    }
    try {
      let cid = selected;
      let chat: Chat;
      if (!cid) {
        chat = await api<Chat>('/chats', 'POST', { provider, projectId: projectFilter || null });
        cid = chat.id;
        setSelected(cid);
      } else chat = snap?.chat.id === cid ? snap.chat : await api<Chat>('/chats/' + cid);
      let projectContext = '';
      if (chat.provider === 'antigravity' && chat.project_id)
        projectContext = (await api<{ context: string }>('/chats/' + cid + '/project-context', 'POST', { query: text })).context;
      const body = { text, attachments, deepResearch };
      const signature = JSON.stringify({ cid, ...body });
      if (pending.current?.signature !== signature)
        pending.current = { signature, key: crypto.randomUUID() };
      if (chat.provider === 'antigravity') {
        const turn = await api<any>('/chats/' + cid + '/send-local', 'POST', { ...body, key: pending.current.key });
        if (expectSpokenReply) voiceTurnRef.current = turn.id;
        activeLocalTurn.current = { chatId: cid, turnId: turn.id };
        try {
          setSnap(await api('/chats/' + cid));
          await runLocalGemini(cid, turn.id, chat, text, attachments, deepResearch, projectContext);
        } catch (error) {
          if (activeLocalTurn.current?.turnId !== turn.id) {
            pending.current = null;
            return false;
          }
          await api('/chats/' + cid + '/complete-local', 'POST', {
            turnId: turn.id, text: '', attachments: [], conversationId: '', error: (error as Error).message,
          }).catch(() => {});
          throw error;
        } finally {
          activeLocalTurn.current = null;
        }
      } else {
        const turn = await api<any>('/chats/' + cid + '/send', 'POST', { ...body, key: pending.current.key });
        if (expectSpokenReply) voiceTurnRef.current = turn.id;
      }
      pending.current = null;
      setDraft('');
      setAttachments([]);
      setFollow(true);
      setSnap(await api('/chats/' + cid));
      await refreshList();
      return true;
    } catch (e) {
      setError((e as Error).message);
      if (expectSpokenReply) {
        voiceTurnRef.current = null;
        if (voiceModeRef.current) setTimeout(() => startVoiceListeningRef.current(), 500);
      }
      return false;
    } finally {
      setSending(false);
    }
  }
  function startVoiceListening() {
    if (!voiceModeRef.current || recognitionRef.current) return;
    const Recognition = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!Recognition) {
      setVoiceMode(false); voiceModeRef.current = false; setVoiceStatus('');
      setError('Dein Browser unterstützt keine Spracheingabe. Verwende Chrome oder Edge oder nutze weiterhin das Textfeld.');
      return;
    }
    const recognition = new Recognition() as SpeechRecognitionLike;
    recognitionRef.current = recognition;
    recognition.lang = 'de-DE';
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;
    recognition.onstart = () => setVoiceStatus('Ich höre zu …');
    recognition.onresult = (event: any) => {
      let finalText = '', partialText = '';
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const result = event.results[i];
        if (result.isFinal) finalText += result[0]?.transcript || '';
        else partialText += result[0]?.transcript || '';
      }
      const visibleText = (finalText || partialText).trim();
      if (visibleText) { setVoiceTranscript(visibleText); setDraft(visibleText); }
      if (finalText.trim() && voiceTurnRef.current === null) {
        voiceTurnRef.current = 'pending';
        setVoiceStatus('Sende deine Frage …');
        recognition.stop();
        voiceSendRef.current(finalText.trim());
      }
    };
    recognition.onerror = (event: any) => {
      if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
        voiceModeRef.current = false; setVoiceMode(false); setVoiceStatus('');
        setError('Mikrofonzugriff wurde blockiert. Erlaube dem Browser den Mikrofonzugriff für diese Website.');
      } else if (event.error !== 'no-speech' && event.error !== 'aborted') {
        voiceModeRef.current = false; setVoiceMode(false); voiceTurnRef.current = null;
        setVoiceStatus('Spracherkennung nicht verfügbar.');
        setError(`Spracherkennung: ${event.error || 'Fehler'}. Du kannst weiterhin tippen.`);
      }
    };
    recognition.onend = () => {
      if (recognitionRef.current === recognition) recognitionRef.current = null;
      if (voiceModeRef.current && voiceTurnRef.current === null)
        setTimeout(() => startVoiceListeningRef.current(), 500);
    };
    try { recognition.start(); }
    catch (e) {
      recognitionRef.current = null;
      voiceModeRef.current = false; setVoiceMode(false);
      setVoiceStatus('');
      setError((e as Error).message || 'Das Mikrofon konnte nicht gestartet werden.');
    }
  }
  function speakAssistant(text: string) {
    const synthesis = window.speechSynthesis;
    if (!voiceModeRef.current || !text.trim()) {
      voiceTurnRef.current = null;
      if (voiceModeRef.current) startVoiceListeningRef.current();
      return;
    }
    const clean = text
      .replace(/```[\s\S]*?```/g, ' Codebeispiel ausgelassen. ')
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/https?:\/\/\S+/g, '')
      .replace(/<[^>]*>/g, ' ')
      .replace(/[>*_~#`|]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const pieces: string[] = [];
    let remaining = clean;
    while (remaining.length > 1_500) {
      let split = remaining.lastIndexOf(' ', 1_500);
      if (split < 500) split = 1_500;
      pieces.push(remaining.slice(0, split).trim());
      remaining = remaining.slice(split).trim();
    }
    if (remaining) pieces.push(remaining);
    if (!pieces.length) { voiceTurnRef.current = null; startVoiceListeningRef.current(); return; }
    synthesis.cancel();
    let index = 0;
    const next = () => {
      if (!voiceModeRef.current) return;
      const utterance = new SpeechSynthesisUtterance(pieces[index]);
      utterance.lang = 'de-DE';
      const germanVoice = synthesis.getVoices().find((voice) => voice.lang.toLowerCase().startsWith('de'));
      if (germanVoice) utterance.voice = germanVoice;
      utterance.onstart = () => setVoiceStatus('Die KI spricht … Tippe aufs Mikrofon zum Unterbrechen.');
      utterance.onend = () => {
        index += 1;
        if (index < pieces.length) next();
        else { voiceTurnRef.current = null; setVoiceStatus('Ich höre wieder zu …'); startVoiceListeningRef.current(); }
      };
      utterance.onerror = () => {
        voiceTurnRef.current = null;
        if (voiceModeRef.current) { setVoiceStatus('Ich höre wieder zu …'); startVoiceListeningRef.current(); }
      };
      synthesis.speak(utterance);
    };
    next();
  }
  function toggleVoiceMode() {
    if (voiceModeRef.current && voiceStatus.startsWith('Die KI spricht')) {
      voiceTurnRef.current = null;
      window.speechSynthesis?.cancel();
      setVoiceStatus('Ich höre zu …');
      startVoiceListeningRef.current();
      return;
    }
    if (voiceModeRef.current) {
      voiceModeRef.current = false; setVoiceMode(false); voiceTurnRef.current = null;
      recognitionRef.current?.abort(); recognitionRef.current = null;
      window.speechSynthesis?.cancel(); setVoiceStatus(''); setVoiceTranscript('');
      return;
    }
    if (sending || running || uploading) {
      setError('Starte den Sprachmodus, sobald die laufende Antwort beendet ist.');
      return;
    }
    if (!('speechSynthesis' in window)) { setError('Dein Browser unterstützt keine Sprachausgabe.'); return; }
    voiceModeRef.current = true; setVoiceMode(true); voiceTurnRef.current = null; setError('');
    setVoiceTranscript(''); setVoiceStatus('Mikrofon wird geöffnet …');
    startVoiceListeningRef.current();
  }
  startVoiceListeningRef.current = startVoiceListening;
  voiceSendRef.current = (spokenText) => { void send(spokenText, true); };
  useEffect(() => {
    if (!voiceMode || !snap) return;
    const expectedTurn = voiceTurnRef.current;
    if (!expectedTurn || expectedTurn === 'pending') return;
    const turn = snap.turns.find((item) => item.id === expectedTurn);
    if (!turn) return;
    if (turn.status === 'failed' || turn.status === 'interrupted') {
      voiceTurnRef.current = null;
      setVoiceStatus('Ich höre wieder zu …');
      startVoiceListeningRef.current();
      return;
    }
    if (turn.status !== 'completed') return;
    voiceTurnRef.current = null;
    const reply = snap.messages.find((item) => item.turn_id === expectedTurn && item.role !== 'user');
    if (reply?.text) { voiceTurnRef.current = 'speaking'; speakAssistant(reply.text); }
    else { voiceTurnRef.current = null; setVoiceStatus('Ich höre wieder zu …'); startVoiceListeningRef.current(); }
  }, [voiceMode, snap]);
  useEffect(() => {
    if (!voiceMode || sending || running || uploading || recognitionRef.current || voiceTurnRef.current !== null) return;
    const timer = setTimeout(() => startVoiceListeningRef.current(), 400);
    return () => clearTimeout(timer);
  }, [voiceMode, sending, running, uploading, voiceStatus]);
  useEffect(() => () => {
    voiceModeRef.current = false;
    recognitionRef.current?.abort();
    window.speechSynthesis?.cancel();
  }, []);
  async function branch(m: Message, text: string) {
    setSending(true);
    await act(async () => {
      const signature = JSON.stringify({ chat: selected, message: m.id, text });
      if (pendingBranch.current?.signature !== signature)
        pendingBranch.current = { signature, key: crypto.randomUUID() };
      const c = await api<Chat>('/chats/' + selected + '/branch', 'POST', {
        messageId: m.id,
        text,
        key: pendingBranch.current.key,
      });
      setSelected(c.id);
      pendingBranch.current = null;
      setEdit(null);
      await refreshList();
    });
    setSending(false);
  }
  function shareFile(id: string, name: string) {
    setShareTarget({ kind: 'file', id, name });
  }
  async function useSharedFile(id: string) {
    try {
      if (!selected) {
        const chat = await api<Chat>('/chats', 'POST', { provider, projectId: projectFilter || null });
        setSelected(chat.id);
        setAttachments([id]);
        setDraft('');
        setNav(false);
        pending.current = null;
        await refreshList();
      } else {
        setAttachments((current) => current.includes(id) ? current : [...current, id]);
      }
      setSharedFilesOpen(false);
    } catch (e) {
      setError((e as Error).message);
    }
  }
  if (!auth) return <div className="loading">{error || 'Chat wird geöffnet …'}</div>;
  if (!auth.authenticated) return <Login configured={auth.configured} done={refreshAuth} />;
  return (
    <div className="app">
      {nav && (
        <button
          className="nav-backdrop"
          aria-label="Navigation schließen"
          onClick={() => setNav(false)}
        />
      )}
      <aside className={nav ? 'sidebar open' : 'sidebar'}>
        <div className="brand">
          <span className="brand-mark">
            <MessageSquare size={21} />
          </span>
          <strong>
            Chat<span>Unterhaltungen</span>
          </strong>
          <button
            className="icon mobile"
            aria-label="Navigation schließen"
            onClick={() => setNav(false)}
          >
            <PanelLeftClose size={19} />
          </button>
        </div>
        <button className="new-chat" onClick={newChat}>
          <Plus size={19} /> Neues Gespräch
        </button>
        <button className="quiet archive-filter" onClick={() => setGallery(true)}>Bildgalerie</button>
        <button className="quiet archive-filter shared-files-open" onClick={() => setSharedFilesOpen(true)}><FolderOpen size={15} /> Mit mir geteilte Dateien</button>
        <label className="search">
          <Search size={17} />
          <input
            aria-label="Gespräche durchsuchen"
            placeholder="Gespräche durchsuchen"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
        <div className="project-controls">
          <select aria-label="Projekt filtern" value={projectFilter} onChange={(e) => setProjectFilter(e.target.value)}>
            <option value="">Alle Projekte</option>
            {projects.map((p) => <option value={p.id} key={p.id}>{p.name} ({p.chats})</option>)}
          </select>
          <button className="quiet" onClick={() => void createProject()}><Plus size={15} /> Projekt</button>
          <button className="quiet knowledge-open" aria-label="Fachwissen verwalten" title="Dateien für dieses Fach verwalten" disabled={!projectFilter && !(selectedChatIsOwner && (snap?.chat as any)?.project_id)} onClick={() => openProjectKnowledge()}><BookOpen size={15} /></button>
        </div>
        <button className="quiet archive-filter" onClick={() => setShowArchived((v) => !v)}>{showArchived ? 'Aktuelle Chats' : 'Archiv'}</button>
        <div className="project-controls">
          <select aria-label="Tag filtern" value={tagFilter} onChange={(e) => setTagFilter(e.target.value)}><option value="">Alle Tags</option>{tags.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select>
          <button className="quiet" onClick={() => setShowFavorites((v) => !v)}>{showFavorites ? 'Alle' : 'Favoriten'}</button>
        </div>
        <button className="quiet archive-filter" onClick={() => setShowTrash((v) => !v)}>{showTrash ? 'Normale Chats' : 'Papierkorb'}</button>
        <div className="list-label">
          UNTERHALTUNGEN <span>{list.length}</span>
        </div>
        <nav aria-label="Gespräche" className="chat-list">
          {list.map((c) => (
            <button
              key={c.id}
              className={selected === c.id ? 'chat-link selected' : 'chat-link'}
              onClick={() => {
                setSelected(c.id);
                setNav(false);
              }}
            >
              <MessageSquare size={16} />
              <span>{c.title}<small>{c.is_owner === 0 ? `Geteilt von ${c.shared_by || c.owner_username} · ` : ''}{c.provider === 'antigravity' ? 'Gemini' : 'ChatGPT'}{c.project_name ? ' · ' + c.project_name : ''}{(c as any).tags?.length ? ' · ' + (c as any).tags.join(', ') : ''}</small></span>
              {c.parent_id && <GitBranch size={13} />}
            </button>
          ))}
          {!list.length && (
            <p className="empty-list">
              {search ? 'Keine passenden Gespräche.' : 'Noch keine Unterhaltung.'}
            </p>
          )}
        </nav>
        <div className="sidebar-footer">
          <button onClick={() => setSettings(true)}>
            <Settings size={18} /> Einstellungen
          </button>
          <div className="private-label">
            <ShieldCheck size={15} /> Persönlicher Bereich{' '}
            <button
              className="icon"
              aria-label={dark ? 'Helle Ansicht' : 'Dunkle Ansicht'}
              onClick={() => setDark((d) => !d)}
            >
              {dark ? <Sun size={17} /> : <Moon size={17} />}
            </button>
          </div>
        </div>
      </aside>
      <main className="workspace">
        <header className="topbar">
          <button
            className="icon mobile"
            aria-label="Navigation öffnen"
            onClick={() => setNav(true)}
          >
            <Menu size={21} />
          </button>
          <div className="chat-heading">
            <strong>{snap?.chat.title || 'Ein neuer Gedanke'}</strong>
            {snap?.chat.id === selected && snap.chat.is_owner === 0 && <small className="shared-chat-label">Geteilt von {snap.chat.shared_by || snap.chat.owner_username}</small>}
            {topics.length > 0 && <small className="topic-row">{topics.map((topic) => <span key={topic.id}>{topic.name}</span>)}</small>}
            <span>
              <i className={online ? 'dot good' : 'dot'} />
              {running
                ? 'Antwort läuft'
                : online
                  ? 'Verbunden'
                  : 'Verbindung wird wiederhergestellt'}
            </span>
          </div>
          {selected && (
            <div className="header-actions">
              <button className="icon" aria-label="Thema hinzufügen" onClick={() => void addTopic()}>#</button>
              {selectedChatIsOwner && <button className="icon" aria-label="Projekt zuordnen" onClick={() => void assignProject()}>P</button>}
              {selectedChatIsOwner && <button className="icon" aria-label="Fachwissen verwalten" title="Dateien für dieses Fach verwalten" disabled={!(snap?.chat as any)?.project_id} onClick={() => openProjectKnowledge((snap?.chat as any)?.project_id)}><BookOpen size={17} /></button>}
              {selectedChatIsOwner && <button className="icon" aria-label="Tag hinzufügen" onClick={() => void addTag()}>T</button>}
              <button className="icon" aria-label="Themen vorschlagen" onClick={() => selected && act(async () => { setTopics(await api('/chats/' + selected + '/topics/suggest', 'POST')); })}>✦</button>
              {selectedChatIsOwner && <button className="icon" aria-label="Favorit umschalten" onClick={() => selected && act(async () => { await api('/chats/' + selected, 'PATCH', { favorite: !(snap?.chat as any).favorited_at }); setSnap(await api('/chats/' + selected)); await refreshList(); })}>★</button>}
              {selectedChatIsOwner && <button className="icon" aria-label="Projektaufgabe hinzufügen" onClick={() => void addTask()}>✓</button>}
              {snap?.chat.id === selected && <button className="icon" aria-label="Gespräch teilen oder Freigabe verlassen" title="Gespräch teilen" onClick={() => {
                if (!selected || !snap) return;
                setShareTarget({ kind: 'chat', id: selected, name: snap.chat.title });
              }}><Share2 size={17} /></button>}
              <a className="icon" aria-label="Chat als Markdown herunterladen" href={'/api/chats/' + selected + '/export/markdown'} download><Download size={17} /></a>
              <a className="icon" aria-label="Chat als PDF herunterladen" href={'/api/chats/' + selected + '/export/pdf'} download>PDF</a>
              <a className="icon" aria-label="Chat und Bilder als ZIP herunterladen" href={'/api/chats/' + selected + '/export/zip'} download>ZIP</a>
              {selectedChatIsOwner && <button
                className="icon"
                aria-label="Gespräch umbenennen"
                onClick={() => {
                  setTitle(snap?.chat.title || '');
                  setRename(true);
                }}
              >
                <Pencil size={17} />
              </button>}
              {selectedChatIsOwner && ((snap?.chat as any)?.deleted_at ? <button className="icon" aria-label="Gespräch wiederherstellen" onClick={() => selected && act(async () => { await api('/chats/' + selected + '/restore', 'POST'); setSnap(await api('/chats/' + selected)); await refreshList(); })}><RotateCcw size={17} /></button> : <button className="icon" aria-label="Gespräch löschen" onClick={() => setDeleting(true)}><Trash2 size={17} /></button>)}
              {!selectedChatIsOwner && snap?.chat.id === selected && <button className="icon" aria-label="Geteiltes Gespräch verlassen" onClick={() => setDeleting(true)}><LogOut size={17} /></button>}
            </div>
          )}
        </header>
        <div
          className="conversation"
          ref={scroller}
          onScroll={() => {
            const e = scroller.current!;
            setFollow(e.scrollHeight - e.scrollTop - e.clientHeight < 100);
          }}
        >
          {!snap?.messages.length ? (
            <div className="welcome">
              <div className="welcome-symbol">
                <MessageSquare size={34} strokeWidth={1.3} />
                <span />
              </div>
              <span className="eyebrow">NEUE UNTERHALTUNG</span>
              <h1>Womit kann ich helfen?</h1>
              <p>
                Schreibe eine Nachricht, lade ein Bild hoch oder starte eine Recherche.
              </p>
              <div className="suggestions">
                <button
                  onClick={() => {
                    setDraft('Hilf mir bei dieser Aufgabe: ');
                    textarea.current?.focus();
                  }}
                >
                  <MessageSquare size={19} />
                  <span>
                    Aufgabe besprechen<small>Frage stellen oder etwas planen</small>
                  </span>
                </button>
                <button onClick={() => fileInput.current?.click()}>
                  <ImageIcon size={19} />
                  <span>
                    Ein Bild besprechen<small>Hochladen und Fragen stellen</small>
                  </span>
                </button>
              </div>
              <p className="welcome-foot">
                Deine App hat einen eigenen Verlauf, unabhängig von ChatGPT.
              </p>
            </div>
          ) : (
            <div className="messages">
              {snap.messages.map((m, i) => (
                <article className={'message ' + m.role} key={m.id}>
                  <div className="message-label">
                    {m.role === 'user' ? (
                      m.sender_username && m.sender_username !== auth.user?.username ? m.sender_username : 'DU'
                    ) : (
                      <>
                        <span className="mini-mark">A</span> ASSISTENT
                      </>
                    )}
                    {m.role === 'user' && snap.turns.some((turn) => turn.id === m.turn_id && turn.research_mode) && (
                      <span className="research-badge">Tiefenrecherche</span>
                    )}
                  </div>
                  <RenderMessage m={m} zoom={setZoom} chatId={snap.chat.id} shareFile={shareFile} />
                  <div className="message-actions">
                    <CopyButton text={m.text} />
                    {m.role === 'user' ? (
                      <button
                        className="quiet"
                        disabled={running || sending || snap.chat.provider === 'antigravity'}
                        title={snap.chat.provider === 'antigravity' ? 'Gemini-Unterhaltungen können derzeit nicht verzweigt werden.' : undefined}
                        onClick={() => {
                          setEdit(m);
                          setEditText(m.text);
                        }}
                      >
                        <Pencil size={14} /> Bearbeiten
                      </button>
                    ) : (
                      i === snap.messages.length - 1 && (
                        <button
                          className="quiet"
                          disabled={running || sending || snap.chat.provider === 'antigravity'}
                          title={snap.chat.provider === 'antigravity' ? 'Gemini-Unterhaltungen können derzeit nicht erneut generiert werden.' : undefined}
                          onClick={() => {
                            const u = [...snap.messages]
                              .reverse()
                              .find((x) => x.role === 'user' && x.turn_id === m.turn_id);
                            if (u) void branch(u, u.text);
                          }}
                        >
                          <RotateCcw size={14} /> Neu generieren
                        </button>
                      )
                    )}
                  </div>
                </article>
              ))}
              {snap.turns
                .filter((t) => t.error || t.status === 'interrupted')
                .map((t) => (
                  <p className="turn-error" key={t.id} role="status">
                    {t.error || 'Antwort gestoppt. Teilantwort gespeichert.'}
                  </p>
                ))}
              {running && (
                <div className="generating" role="status">
                  <span className="pulse" />
                  {notice || 'Antwort wird erstellt …'}
                </div>
              )}
            </div>
          )}
        </div>
        {!follow && (
          <button className="jump" onClick={() => setFollow(true)}>
            <ArrowDown size={16} /> Zur neuesten Nachricht
          </button>
        )}
        <div className="composer-area">
          {error && (
            <div className="error-banner" role="alert">
              <span>{error}</span>
              <button className="icon" aria-label="Fehler schließen" onClick={() => setError('')}>
                <X size={16} />
              </button>
            </div>
          )}
          <div
            className="composer"
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              void upload(e.dataTransfer.files);
            }}
          >
            {voiceMode && (
              <div className="voice-status" role="status" aria-live="polite">
                <strong>{voiceStatus || 'Sprachmodus aktiv'}</strong>
                {voiceTranscript && <span>{voiceTranscript}</span>}
                <small>Die Spracheingabe läuft über die Spracherkennung deines Browsers. Je nach Gerät kann Audio an dessen Spracherkennungsdienst übertragen werden.</small>
              </div>
            )}
            <div className="research-control">
              <label className="provider-control">
                <span>Modell für neue Chats</span>
                <select
                  aria-label="Modell für neue Chats"
                  value={provider}
                  disabled={sending || running}
                  onChange={(e) => {
                    const next = e.target.value as 'codex' | 'antigravity';
                    setProvider(next);
                    localStorage.setItem('chatProvider', next);
                  }}
                >
                  <option value="codex">ChatGPT</option>
                  <option value="antigravity">Gemini (Google AI Pro)</option>
                </select>
              </label>
              <button
                type="button"
                className={'research-toggle' + (deepResearch ? ' active' : '')}
                aria-pressed={deepResearch}
                disabled={running || sending}
                onClick={() => setDeepResearch((enabled) => {
                  const next = !enabled;
                  localStorage.setItem(`deepResearch:${auth.user.id}`, String(next));
                  return next;
                })}
              >
                <Search size={15} />
                <span>Tiefenrecherche</span>
                <span className="research-state">{deepResearch ? 'Ein' : 'Aus'}</span>
              </button>
              {deepResearch && (
                <span className="research-hint">
                  Mehrere Such- und Prüfrunden mit der integrierten Websuche · kann länger dauern
                </span>
              )}
            </div>
            {attachments.length > 0 && (
              <div className="attachments">
                {attachments.map((id) => (
                  <div key={id}>
                <span className="file-chip">Anhang</span>
                    <button
                      aria-label="Anhang entfernen"
                      onClick={() => setAttachments((a) => a.filter((x) => x !== id))}
                    >
                      <X size={12} />
                    </button>
                  </div>
                ))}
              </div>
            )}
            <textarea
              ref={textarea}
              aria-label="Nachricht"
              placeholder="Nachricht schreiben …"
              value={draft}
              rows={2}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void send();
                }
              }}
              onPaste={(e) => {
                if (e.clipboardData.files.length) {
                  e.preventDefault();
                  void upload(e.clipboardData.files);
                }
              }}
            />
            <div className="composer-tools">
              <div>
                <button
                  className="icon"
                  aria-label="Dateien anhängen"
                  disabled={uploading}
                  onClick={() => fileInput.current?.click()}
                >
                  <Paperclip size={20} />
                </button>
                <button
                  className="icon"
                  aria-label="Foto aufnehmen"
                  disabled={uploading}
                  onClick={() => cameraInput.current?.click()}
                >
                  <Camera size={20} />
                </button>
                <button className="icon" aria-label="Dokument anhängen" disabled={uploading} onClick={() => documentInput.current?.click()}><Paperclip size={16} /></button>
                <button
                  className={'icon voice-toggle' + (voiceMode ? ' active' : '')}
                  aria-label={voiceMode ? (voiceStatus.startsWith('Die KI spricht') ? 'Antwort unterbrechen und sprechen' : 'Sprachmodus beenden') : 'Sprachmodus starten'}
                  aria-pressed={voiceMode}
                  title={voiceMode ? (voiceStatus.startsWith('Die KI spricht') ? 'Antwort unterbrechen und sprechen' : 'Sprachmodus beenden') : 'Mit der KI sprechen'}
                  onClick={toggleVoiceMode}
                ><Mic size={19} /></button>
                <span className="upload-note">
                  {uploading ? 'Anhang wird geprüft …' : 'Text, Bilder, Videos & Dokumente'}
                </span>
              </div>
              {running ? (
                <button
                  className="send"
                  aria-label="Antwort stoppen"
                  title={!canStopRunning ? 'Nur der Absender oder Besitzer kann diese Antwort stoppen.' : undefined}
                  disabled={!canStopRunning}
                  onClick={() =>
                    act(async () => {
                      const localTurn = activeLocalTurn.current;
                      if (localTurn) {
                        await fetch('http://127.0.0.1:34791/cancel', {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ turnId: localTurn.turnId }),
                          targetAddressSpace: 'loopback',
                        } as RequestInit & { targetAddressSpace: 'loopback' }).catch(() => {});
                      }
                      await api('/chats/' + selected + '/stop', 'POST');
                      activeLocalTurn.current = null;
                    })
                  }
                >
                  <Square size={17} fill="currentColor" />
                </button>
              ) : (
                <button
                  className="send"
                  aria-label="Nachricht senden"
                  disabled={sending || uploading || (!draft.trim() && !attachments.length)}
                  onClick={() => void send()}
                >
                  <ArrowUp size={22} />
                </button>
              )}
            </div>
          </div>
          <p className="composer-foot">
            {sending
              ? 'Wird gesendet …'
              : 'Enter zum Senden · Umschalt + Enter für eine neue Zeile'}
            <span>Wichtige Antworten bitte prüfen.</span>
          </p>
        </div>
        <input
          hidden
          ref={fileInput}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/heic,image/heif,.heic,.heif,video/mp4,video/quicktime,video/webm,video/x-msvideo,.mp4,.mov,.webm,.avi"
          multiple
          onChange={(e) => {
            void upload(e.target.files);
            e.target.value = '';
          }}
        />
        <input hidden ref={documentInput} type="file" accept=".pdf,.docx,.pptx,.xlsx,.csv,.txt,.mp4,.mov,.webm,.avi,video/mp4,video/quicktime,video/webm,video/x-msvideo" multiple onChange={(e) => { void upload(e.target.files); e.target.value = ''; }} />
        <input
          hidden
          ref={cameraInput}
          type="file"
          accept="image/*"
          capture="environment"
          onChange={(e) => {
            void upload(e.target.files);
            e.target.value = '';
          }}
        />
      </main>
      {settings && <Preferences close={() => setSettings(false)} onLogout={refreshAuth} isAdmin={['admin', 'superuser'].includes(auth.user?.role)} isSuperuser={auth.user?.role === 'superuser'} openAdmin={() => { setSettings(false); setAdmin(true); }} openSuperuser={() => { setSettings(false); setSuperuser(true); }} />}{' '}
      {admin && <AdminPanel close={() => setAdmin(false)} isSuperuser={auth.user?.role === 'superuser'} />}
      {superuser && <SuperuserPanel close={() => setSuperuser(false)} openChat={(chatId) => { setSelected(chatId); setSuperuser(false); }} />}
      {gallery && <GalleryPanel close={() => setGallery(false)} openChat={(chatId) => { setSelected(chatId); setGallery(false); }} />}
      {zoom && (
        <Modal title="Bildansicht" close={() => setZoom(null)}>
          <img className="zoom-image" src={'/api/files/' + zoom} alt="Vergrößertes Bild" />
          <a className="secondary" href={'/api/files/' + zoom + '?download=1'} download>
            <Download size={16} /> Bild herunterladen
          </a>
        </Modal>
      )}
      {edit && (
        <Modal title="Als neuen Gesprächszweig fortsetzen" close={() => setEdit(null)}>
          <p className="muted">
            Das ursprüngliche Gespräch bleibt erhalten. Der neue Zweig enthält den Verlauf vor
            dieser Nachricht und deine Änderung.
          </p>
          <textarea
            className="edit-input"
            aria-label="Nachricht bearbeiten"
            value={editText}
            onChange={(e) => setEditText(e.target.value)}
          />
          <button
            className="primary"
            disabled={sending || !editText.trim()}
            onClick={() => branch(edit, editText)}
          >
            Zweig erstellen und senden
          </button>
        </Modal>
      )}
      {rename && (
        <Modal title="Gespräch umbenennen" close={() => setRename(false)}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void act(async () => {
                await api('/chats/' + selected, 'PATCH', { title });
                setSnap(await api('/chats/' + selected));
                setRename(false);
                await refreshList();
              });
            }}
          >
            <input
              aria-label="Gesprächstitel"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              required
              maxLength={120}
            />
            <button className="primary">Speichern</button>
          </form>
        </Modal>
      )}
      {deleting && (
        <Modal title={snap?.chat.is_owner === 0 ? 'Geteiltes Gespräch verlassen?' : 'Gespräch löschen?'} close={() => setDeleting(false)}>
          <p>{snap?.chat.is_owner === 0
            ? 'Du verlässt die Freigabe und verlierst den Zugriff. Das Gespräch und der Verlauf bleiben beim Besitzer erhalten.'
            : 'Das Gespräch wird aus deinem App-Verlauf entfernt. Vorhandene Gesprächszweige bleiben erhalten. Codex-Protokolle und Bilddateien verbleiben bis zur Datenbereinigung im privaten Datenverzeichnis.'}</p>
          <button
            className="danger"
            disabled={running && snap?.chat.is_owner !== 0}
            onClick={() =>
              act(async () => {
                await api('/chats/' + selected, 'DELETE');
                setSelected(null);
                setSnap(null);
                setTopics([]);
                setDeleting(false);
                await refreshList();
              })
            }
          >
            {running && snap?.chat.is_owner !== 0 ? 'Zuerst laufende Antwort stoppen' : snap?.chat.is_owner === 0 ? 'Freigabe verlassen' : 'Aus App-Verlauf löschen'}
          </button>
        </Modal>
      )}
      {projectKnowledge && <ProjectKnowledgeModal project={projectKnowledge} close={() => setProjectKnowledge(null)} shareFile={shareFile} />}
      {shareTarget && <ShareManagerModal target={shareTarget} close={() => setShareTarget(null)} changed={(left) => {
        if (left && shareTarget.kind === 'chat' && shareTarget.id === selected) { setSelected(null); setSnap(null); setTopics([]); }
        void refreshList();
      }} />}
      {sharedFilesOpen && <SharedFilesModal close={() => setSharedFilesOpen(false)} useFile={useSharedFile} />}
    </div>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
