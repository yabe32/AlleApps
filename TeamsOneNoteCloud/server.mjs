import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT || 3003);
const DATA_DIR = process.env.DATA_DIR || '/data';
const BASE_PATH = normalizeBasePath(process.env.BASE_PATH || '/schulsync');
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || `http://localhost:${PORT}${BASE_PATH}`).replace(/\/$/, '');
const MAX_FILE_BYTES = Number(process.env.MAX_FILE_MB || 40) * 1024 * 1024;
const COOKIE_NAME = 'schulsync_session';
const SESSION_MAX_AGE_SECONDS = 12 * 60 * 60;
const MICROSOFT_TENANT = process.env.MICROSOFT_TENANT || 'organizations';
const MICROSOFT_SCOPES = [
  'openid', 'profile', 'offline_access', 'User.Read',
  'Team.ReadBasic.All', 'Channel.ReadBasic.All', 'Files.Read.All', 'Notes.Read',
];
const GOOGLE_SCOPES = [
  'openid', 'email', 'profile', 'https://www.googleapis.com/auth/drive.file',
];

const stateFile = path.join(DATA_DIR, 'state.json');
const sessionKeyFile = path.join(DATA_DIR, '.session-key');
const pendingOAuth = new Map();
const loginAttempts = new Map();
let syncRunning = false;
let state;
let encryptionKey;
let sessionKey;
let stateWriteQueue = Promise.resolve();

function normalizeBasePath(value) {
  const clean = `/${String(value || '').split('/').filter(Boolean).join('/')}`;
  return clean === '/' ? '' : clean;
}

function emptyState() {
  return {
    tokens: { microsoft: null, google: null },
    profiles: { microsoft: null, google: null },
    googleFolderId: null,
    monitors: [],
    logs: [],
  };
}

async function loadKey(file) {
  try {
    const key = await fs.readFile(file);
    if (key.length !== 32) throw new Error(`${path.basename(file)} has an invalid length`);
    return key;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const key = crypto.randomBytes(32);
    await fs.writeFile(file, key, { mode: 0o600, flag: 'wx' });
    return key;
  }
}

async function loadState() {
  await fs.mkdir(DATA_DIR, { recursive: true, mode: 0o700 });
  if (!/^[a-f\d]{64}$/i.test(process.env.TOKEN_ENCRYPTION_KEY || '')) {
    throw new Error('TOKEN_ENCRYPTION_KEY muss als 64-stellige Hex-Zeichenfolge in /root/schulsync/.env gesetzt sein.');
  }
  encryptionKey = Buffer.from(process.env.TOKEN_ENCRYPTION_KEY, 'hex');
  sessionKey = await loadKey(sessionKeyFile);
  try {
    const parsed = JSON.parse(await fs.readFile(stateFile, 'utf8'));
    state = { ...emptyState(), ...parsed };
    state.tokens = { ...emptyState().tokens, ...(parsed.tokens || {}) };
    state.profiles = { ...emptyState().profiles, ...(parsed.profiles || {}) };
    state.monitors = Array.isArray(parsed.monitors) ? parsed.monitors : [];
    state.logs = Array.isArray(parsed.logs) ? parsed.logs : [];
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    state = emptyState();
    await saveState();
  }
}

async function saveState() {
  const snapshot = `${JSON.stringify(state, null, 2)}\n`;
  stateWriteQueue = stateWriteQueue.catch(() => {}).then(async () => {
    const temporary = `${stateFile}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    await fs.writeFile(temporary, snapshot, { mode: 0o600, flag: 'wx' });
    await fs.rename(temporary, stateFile);
  });
  return stateWriteQueue;
}

function seal(value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey, iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return { iv: iv.toString('base64url'), tag: cipher.getAuthTag().toString('base64url'), data: ciphertext.toString('base64url') };
}

function unseal(payload) {
  if (!payload) return null;
  const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey, Buffer.from(payload.iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(payload.tag, 'base64url'));
  return JSON.parse(Buffer.concat([
    decipher.update(Buffer.from(payload.data, 'base64url')),
    decipher.final(),
  ]).toString('utf8'));
}

function sign(value) {
  return crypto.createHmac('sha256', sessionKey).update(value).digest('base64url');
}

function issueSession() {
  const payload = `${Date.now()}.${crypto.randomBytes(24).toString('base64url')}`;
  return `${payload}.${sign(payload)}`;
}

function validSession(token) {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 3 || !/^\d+$/.test(parts[0])) return false;
  const payload = `${parts[0]}.${parts[1]}`;
  const expected = Buffer.from(sign(payload));
  const actual = Buffer.from(parts[2]);
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return false;
  const age = Date.now() - Number(parts[0]);
  return age >= 0 && age <= SESSION_MAX_AGE_SECONDS * 1000;
}

function cookies(req) {
  const result = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    result[part.slice(0, separator).trim()] = decodeURIComponent(part.slice(separator + 1).trim());
  }
  return result;
}

function isAuthenticated(req) {
  return validSession(cookies(req)[COOKIE_NAME]);
}

function setSessionCookie(res, token) {
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=${BASE_PATH || '/'}; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_MAX_AGE_SECONDS}`);
}

function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=; Path=${BASE_PATH || '/'}; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function sendText(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(text);
}

async function readBody(req, limit = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error('Anfrage ist zu groß.'), { statusCode: 413 });
    chunks.push(chunk);
  }
  if (!size) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('Ungültiges JSON.'), { statusCode: 400 }); }
}

function publicError(error) {
  const message = String(error?.message || 'Interner Fehler').replace(/[\r\n\t]/g, ' ').slice(0, 360);
  return message;
}

function logEvent(level, message, fields = {}) {
  const entry = { at: new Date().toISOString(), level, message: String(message).slice(0, 300), ...fields };
  state.logs.unshift(entry);
  state.logs = state.logs.slice(0, 150);
  void saveState().catch((error) => console.error('state save failed:', error.message));
  console.log(`[${level}] ${entry.message}`);
}

function clientOriginAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).origin === new URL(PUBLIC_BASE_URL).origin; }
  catch { return false; }
}

function scryptPassword(value) {
  return crypto.scryptSync(value, sessionKey, 64);
}

function requireProvider(provider) {
  const configured = provider === 'microsoft'
    ? process.env.MICROSOFT_CLIENT_ID && process.env.MICROSOFT_CLIENT_SECRET
    : process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET;
  if (!configured) throw Object.assign(new Error(`${provider === 'microsoft' ? 'Microsoft' : 'Google'} OAuth ist noch nicht konfiguriert.`), { statusCode: 503 });
}

function redirectUri(provider) {
  return `${PUBLIC_BASE_URL}/oauth/${provider}/callback`;
}

function oauthConfig(provider) {
  if (provider === 'microsoft') {
    return {
      clientId: process.env.MICROSOFT_CLIENT_ID,
      clientSecret: process.env.MICROSOFT_CLIENT_SECRET,
      authorizationEndpoint: `https://login.microsoftonline.com/${encodeURIComponent(MICROSOFT_TENANT)}/oauth2/v2.0/authorize`,
      tokenEndpoint: `https://login.microsoftonline.com/${encodeURIComponent(MICROSOFT_TENANT)}/oauth2/v2.0/token`,
      scope: MICROSOFT_SCOPES.join(' '),
    };
  }
  return {
    clientId: process.env.GOOGLE_CLIENT_ID,
    clientSecret: process.env.GOOGLE_CLIENT_SECRET,
    authorizationEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenEndpoint: 'https://oauth2.googleapis.com/token',
    scope: GOOGLE_SCOPES.join(' '),
  };
}

async function startOAuth(provider, req, res) {
  requireProvider(provider);
  const session = cookies(req)[COOKIE_NAME];
  if (!validSession(session)) return sendJson(res, 401, { error: 'Bitte zuerst anmelden.' });
  const config = oauthConfig(provider);
  const stateValue = crypto.randomBytes(32).toString('base64url');
  const verifier = crypto.randomBytes(48).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  pendingOAuth.set(stateValue, { provider, verifier, session, expiresAt: Date.now() + 10 * 60_000 });
  const url = new URL(config.authorizationEndpoint);
  url.search = new URLSearchParams({
    client_id: config.clientId,
    response_type: 'code',
    redirect_uri: redirectUri(provider),
    response_mode: 'query',
    scope: config.scope,
    state: stateValue,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    ...(provider === 'google' ? { access_type: 'offline', prompt: 'consent' } : { prompt: 'select_account' }),
  }).toString();
  res.writeHead(302, { Location: url.toString(), 'Cache-Control': 'no-store' });
  res.end();
}

async function exchangeOAuthCode(provider, code, verifier) {
  const config = oauthConfig(provider);
  const tokenRequest = new URLSearchParams({
    client_id: config.clientId,
    client_secret: config.clientSecret,
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri(provider),
    code_verifier: verifier,
  });
  if (provider === 'microsoft') tokenRequest.set('scope', config.scope);
  const response = await fetch(config.tokenEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: tokenRequest,
    signal: AbortSignal.timeout(20_000),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error_description || result.error || `OAuth-Tokenabruf fehlgeschlagen (${response.status}).`);
  return result;
}

async function oauthCallback(provider, req, res, url) {
  const stateValue = url.searchParams.get('state');
  const pending = pendingOAuth.get(stateValue);
  pendingOAuth.delete(stateValue);
  if (!pending || pending.provider !== provider || pending.expiresAt < Date.now()) {
    return sendText(res, 400, 'OAuth-Anmeldung abgelaufen oder ungültig. Bitte zurückgehen und erneut verbinden.');
  }
  if (!validSession(cookies(req)[COOKIE_NAME]) || cookies(req)[COOKIE_NAME] !== pending.session) {
    return sendText(res, 400, 'Die Anmeldung ist abgelaufen. Bitte erneut in der App anmelden.');
  }
  if (url.searchParams.has('error')) {
    logEvent('warn', `${provider} OAuth wurde abgebrochen oder abgelehnt: ${url.searchParams.get('error')}`);
    res.writeHead(302, { Location: `${BASE_PATH}/?oauth=denied` });
    return res.end();
  }
  try {
    const tokens = await exchangeOAuthCode(provider, url.searchParams.get('code'), pending.verifier);
    state.tokens[provider] = seal({ ...tokens, expires_at: Date.now() + Number(tokens.expires_in || 3600) * 1000 });
    if (provider === 'microsoft') {
      state.profiles.microsoft = await graphRequest('/me?$select=id,displayName,mail,userPrincipalName', tokens.access_token);
    } else {
      const profileResponse = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
        headers: { Authorization: `Bearer ${tokens.access_token}` }, signal: AbortSignal.timeout(15_000),
      });
      if (!profileResponse.ok) throw new Error(`Google-Profil konnte nicht gelesen werden (${profileResponse.status}).`);
      state.profiles.google = await profileResponse.json();
      await ensureGoogleFolder();
    }
    await saveState();
    logEvent('info', `${provider === 'microsoft' ? 'Microsoft' : 'Google'}-Konto verbunden.`);
    res.writeHead(302, { Location: `${BASE_PATH}/?connected=${provider}` });
    res.end();
  } catch (error) {
    logEvent('error', `${provider} OAuth fehlgeschlagen: ${publicError(error)}`);
    res.writeHead(302, { Location: `${BASE_PATH}/?oauth=error` });
    res.end();
  }
}

async function tokenFor(provider) {
  requireProvider(provider);
  const tokens = unseal(state.tokens[provider]);
  if (!tokens) throw Object.assign(new Error(`${provider === 'microsoft' ? 'Microsoft' : 'Google'} ist nicht verbunden.`), { statusCode: 401 });
  if (Number(tokens.expires_at) > Date.now() + 60_000) return tokens.access_token;
  if (!tokens.refresh_token) throw new Error(`Die ${provider} Anmeldung ist abgelaufen. Bitte erneut verbinden.`);
  const config = oauthConfig(provider);
  const refreshBody = new URLSearchParams({
    client_id: config.clientId,
    client_secret: config.clientSecret,
    grant_type: 'refresh_token',
    refresh_token: tokens.refresh_token,
  });
  if (provider === 'microsoft') refreshBody.set('scope', config.scope);
  const response = await fetch(config.tokenEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: refreshBody,
    signal: AbortSignal.timeout(20_000),
  });
  const refreshed = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(refreshed.error_description || refreshed.error || `${provider} Token konnte nicht erneuert werden (${response.status}).`);
  const replacement = {
    ...tokens,
    ...refreshed,
    refresh_token: refreshed.refresh_token || tokens.refresh_token,
    expires_at: Date.now() + Number(refreshed.expires_in || 3600) * 1000,
  };
  state.tokens[provider] = seal(replacement);
  await saveState();
  return replacement.access_token;
}

async function graphRequest(urlOrPath, accessToken) {
  const url = urlOrPath.startsWith('https://') ? urlOrPath : `https://graph.microsoft.com/v1.0${urlOrPath}`;
  if (!url.startsWith('https://graph.microsoft.com/')) throw new Error('Unerwartetes Microsoft-Graph-Ziel.');
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(30_000),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error?.message || `Microsoft Graph antwortete mit ${response.status}.`);
  return body;
}

async function graph(providerPath) {
  return graphRequest(providerPath, await tokenFor('microsoft'));
}

async function graphCollection(firstUrl) {
  const values = [];
  let next = firstUrl;
  for (let page = 0; next && page < 25; page += 1) {
    const result = await graph(next);
    values.push(...(result.value || []));
    next = result['@odata.nextLink'];
  }
  return values;
}

async function googleRequest(url, options = {}) {
  const accessToken = await tokenFor('google');
  const response = await fetch(url, {
    ...options,
    headers: { ...(options.headers || {}), Authorization: `Bearer ${accessToken}` },
    signal: options.signal || AbortSignal.timeout(60_000),
  });
  return response;
}

async function ensureGoogleFolder() {
  if (state.googleFolderId) return state.googleFolderId;
  const query = new URLSearchParams({
    q: "mimeType='application/vnd.google-apps.folder' and name='Teams PDFs' and trashed=false",
    fields: 'files(id,name)',
    pageSize: '10',
  });
  const lookup = await googleRequest(`https://www.googleapis.com/drive/v3/files?${query}`);
  const found = await lookup.json().catch(() => ({}));
  if (!lookup.ok) throw new Error(found.error?.message || `Google Drive Ordnerabfrage fehlgeschlagen (${lookup.status}).`);
  if (found.files?.[0]?.id) {
    state.googleFolderId = found.files[0].id;
    await saveState();
    return state.googleFolderId;
  }
  const created = await googleRequest('https://www.googleapis.com/drive/v3/files?fields=id,name', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Teams PDFs', mimeType: 'application/vnd.google-apps.folder' }),
  });
  const folder = await created.json().catch(() => ({}));
  if (!created.ok) throw new Error(folder.error?.message || `Google Drive Ordner konnte nicht erstellt werden (${created.status}).`);
  state.googleFolderId = folder.id;
  await saveState();
  return folder.id;
}

async function channelCollection(teamId) {
  return graphCollection(`/teams/${encodeURIComponent(teamId)}/channels?$select=id,displayName,membershipType`);
}

function safeFileName(value) {
  const clean = String(value || 'datei').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim();
  return (clean || 'datei').slice(0, 160);
}

function safeGoogleFileName(monitor, sourceName) {
  const base = path.basename(String(sourceName || 'datei').replace(/\\/g, '/'));
  const stem = base.replace(/\.[^.]+$/, '') || 'datei';
  return `${safeFileName(monitor.teamName)} - ${safeFileName(monitor.channelName)} - ${safeFileName(stem)}.pdf`.slice(0, 230);
}

const officeExtensions = new Set([
  '.doc', '.docx', '.docm', '.odt', '.rtf', '.txt', '.html', '.htm',
  '.xls', '.xlsx', '.xlsm', '.ods', '.ppt', '.pptx', '.pptm', '.odp',
]);

async function convertToPdf(filename, bytes) {
  const temporaryDir = await fs.mkdtemp(path.join(os.tmpdir(), 'schulsync-'));
  const extension = path.extname(filename).toLowerCase();
  const input = path.join(temporaryDir, `source${extension || '.bin'}`);
  await fs.writeFile(input, bytes, { mode: 0o600 });
  try {
    if (bytes.subarray(0, 5).toString('ascii') === '%PDF-') return { bytes, cleanup: () => fs.rm(temporaryDir, { recursive: true, force: true }) };
    if (!officeExtensions.has(extension)) throw new Error(`Dateityp ${extension || '(ohne Endung)'} wird nicht in PDF umgewandelt.`);
    await new Promise((resolve, reject) => {
      const profile = `file://${path.join(temporaryDir, 'lo-profile')}`;
      const child = spawn('libreoffice', ['--headless', `-env:UserInstallation=${profile}`, '--convert-to', 'pdf', '--outdir', temporaryDir, input], { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill('SIGKILL');
        reject(new Error('PDF-Umwandlung dauerte zu lange (Zeitlimit 90 Sekunden).'));
      }, 90_000);
      child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-1200); });
      child.once('error', (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      });
      child.once('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(`LibreOffice-Umwandlung fehlgeschlagen${stderr ? `: ${stderr.trim()}` : '.'}`));
      });
    });
    const output = path.join(temporaryDir, `${path.basename(input, extension)}.pdf`);
    const pdf = await fs.readFile(output);
    return { bytes: pdf, cleanup: () => fs.rm(temporaryDir, { recursive: true, force: true }) };
  } catch (error) {
    await fs.rm(temporaryDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function downloadTeamFile(monitor, item) {
  const token = await tokenFor('microsoft');
  const url = `https://graph.microsoft.com/v1.0/drives/${encodeURIComponent(monitor.driveId)}/items/${encodeURIComponent(item.id)}/content`;
  const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, redirect: 'follow', signal: AbortSignal.timeout(90_000) });
  if (!response.ok) throw new Error(`Teams-Datei konnte nicht geladen werden (${response.status}).`);
  const declaredLength = Number(response.headers.get('content-length') || 0);
  if (declaredLength > MAX_FILE_BYTES) throw new Error(`Datei ist größer als das Limit von ${Math.round(MAX_FILE_BYTES / 1024 / 1024)} MB.`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_FILE_BYTES) throw new Error(`Datei ist größer als das Limit von ${Math.round(MAX_FILE_BYTES / 1024 / 1024)} MB.`);
  return bytes;
}

async function uploadPdfToGoogle(monitor, item, pdfBytes) {
  const folderId = await ensureGoogleFolder();
  const name = safeGoogleFileName(monitor, item.name);
  const existing = monitor.imported?.[item.id]?.googleFileId;
  const method = existing ? 'PATCH' : 'POST';
  const target = existing
    ? `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(existing)}?uploadType=resumable&fields=id,name,webViewLink`
    : 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,webViewLink';
  const metadata = existing
    ? { name }
    : { name, mimeType: 'application/pdf', parents: [folderId] };
  const initiation = await googleRequest(target, {
    method,
    headers: {
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': 'application/pdf',
      'X-Upload-Content-Length': String(pdfBytes.length),
    },
    body: JSON.stringify(metadata),
  });
  if (!initiation.ok) {
    const body = await initiation.json().catch(() => ({}));
    throw new Error(body.error?.message || `Google Drive Upload konnte nicht gestartet werden (${initiation.status}).`);
  }
  const uploadUrl = initiation.headers.get('location');
  if (!uploadUrl || !uploadUrl.startsWith('https://www.googleapis.com/upload/drive/v3/files')) throw new Error('Google Drive lieferte keine gültige Upload-Adresse.');
  const upload = await googleRequest(uploadUrl, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/pdf', 'Content-Length': String(pdfBytes.length) },
    body: pdfBytes,
    duplex: 'half',
  });
  const result = await upload.json().catch(() => ({}));
  if (!upload.ok) throw new Error(result.error?.message || `Google Drive Upload fehlgeschlagen (${upload.status}).`);
  monitor.imported ||= {};
  monitor.imported[item.id] = { googleFileId: result.id, name: result.name, webViewLink: result.webViewLink, eTag: item.eTag || null };
  await saveState();
  return result;
}

async function processQueuedFile(monitor, item) {
  const bytes = await downloadTeamFile(monitor, item);
  const converted = await convertToPdf(item.name, bytes);
  try {
    const result = await uploadPdfToGoogle(monitor, item, converted.bytes);
    logEvent('info', `PDF nach Google Drive kopiert: ${safeFileName(result.name || item.name)}`, {
      team: safeFileName(monitor.teamName), channel: safeFileName(monitor.channelName),
      googleUrl: result.webViewLink || null,
    });
  } finally {
    await converted.cleanup().catch(() => {});
  }
}

function enqueueDeltaItem(monitor, item) {
  if (!item?.id || !item.file || item.deleted || !item.name) return;
  monitor.pending ||= [];
  const existing = monitor.pending.findIndex((queued) => queued.id === item.id);
  const queued = { id: item.id, name: item.name, eTag: item.eTag || null, attempts: existing >= 0 ? monitor.pending[existing].attempts || 0 : 0 };
  if (existing >= 0) monitor.pending[existing] = queued;
  else monitor.pending.push(queued);
}

async function readMonitorDelta(monitor) {
  if (!monitor.deltaUrl) return;
  for (let pageCount = 0; monitor.deltaUrl && pageCount < 40; pageCount += 1) {
    const page = await graph(monitor.deltaUrl);
    for (const item of page.value || []) enqueueDeltaItem(monitor, item);
    monitor.deltaUrl = page['@odata.nextLink'] || page['@odata.deltaLink'] || monitor.deltaUrl;
    if (page['@odata.deltaLink']) {
      monitor.deltaUrl = page['@odata.deltaLink'];
      monitor.lastSyncAt = new Date().toISOString();
      await saveState();
      break;
    }
    if (!page['@odata.nextLink']) break;
    await saveState();
  }
  await saveState();
}

async function processMonitorQueue(monitor) {
  for (let index = 0; index < (monitor.pending || []).length;) {
    const item = monitor.pending[index];
    if (monitor.imported?.[item.id]?.eTag && monitor.imported[item.id].eTag === item.eTag) {
      monitor.pending.splice(index, 1);
      await saveState();
      continue;
    }
    try {
      await processQueuedFile(monitor, item);
      monitor.pending.splice(index, 1);
      await saveState();
    } catch (error) {
      item.attempts = (item.attempts || 0) + 1;
      if (item.attempts >= 8 || /wird nicht in PDF umgewandelt|größer als das Limit/i.test(error.message)) {
        logEvent('error', `Datei nicht synchronisiert: ${safeFileName(item.name)} — ${publicError(error)}`, {
          team: safeFileName(monitor.teamName), channel: safeFileName(monitor.channelName),
        });
        monitor.pending.splice(index, 1);
        await saveState();
      } else {
        item.lastError = publicError(error);
        logEvent('warn', `Synchronisierung wird erneut versucht: ${safeFileName(item.name)} — ${publicError(error)}`);
        await saveState();
        index += 1;
      }
    }
  }
}

async function syncAll() {
  if (syncRunning || !state.tokens.microsoft || !state.tokens.google) return;
  syncRunning = true;
  try {
    for (const monitor of state.monitors) {
      try {
        await readMonitorDelta(monitor);
        await processMonitorQueue(monitor);
      } catch (error) {
        monitor.lastError = publicError(error);
        monitor.lastErrorAt = new Date().toISOString();
        logEvent('error', `Syncfehler für ${safeFileName(monitor.teamName)} / ${safeFileName(monitor.channelName)}: ${publicError(error)}`);
        await saveState();
      }
    }
  } finally {
    syncRunning = false;
  }
}

function summaryState() {
  return {
    microsoft: state.profiles.microsoft ? { connected: true, name: state.profiles.microsoft.displayName || state.profiles.microsoft.userPrincipalName || state.profiles.microsoft.mail } : { connected: false },
    google: state.profiles.google ? { connected: true, name: state.profiles.google.name || state.profiles.google.email } : { connected: false },
    googleFolder: state.googleFolderId ? 'Teams PDFs' : null,
  };
}

async function api(req, res, pathname, url) {
  const apiPath = pathname.slice(`${BASE_PATH}/api`.length) || '/';
  if (req.method === 'GET' && apiPath === '/health') return sendJson(res, 200, { ok: true });
  if (req.method === 'GET' && apiPath === '/session') {
    return sendJson(res, 200, { authenticated: isAuthenticated(req), connections: isAuthenticated(req) ? summaryState() : null });
  }
  if (req.method === 'POST' && apiPath === '/login') {
    if (!clientOriginAllowed(req)) return sendJson(res, 403, { error: 'Ungültiger Origin.' });
    const client = req.socket.remoteAddress || 'unknown';
    const attempts = loginAttempts.get(client) || { count: 0, resetAt: Date.now() + 10 * 60_000 };
    if (attempts.resetAt < Date.now()) { attempts.count = 0; attempts.resetAt = Date.now() + 10 * 60_000; }
    if (attempts.count >= 10) return sendJson(res, 429, { error: 'Zu viele Versuche. Bitte in zehn Minuten erneut versuchen.' });
    const body = await readBody(req);
    const expectedPassword = process.env.APP_PASSWORD;
    if (!expectedPassword) return sendJson(res, 503, { error: 'APP_PASSWORD ist auf dem Server nicht eingerichtet.' });
    const supplied = scryptPassword(String(body.password || ''));
    const expected = scryptPassword(expectedPassword);
    if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
      attempts.count += 1;
      loginAttempts.set(client, attempts);
      return sendJson(res, 401, { error: 'Passwort stimmt nicht.' });
    }
    loginAttempts.delete(client);
    setSessionCookie(res, issueSession());
    return sendJson(res, 200, { authenticated: true });
  }
  if (!isAuthenticated(req)) return sendJson(res, 401, { error: 'Bitte anmelden.' });
  if (!clientOriginAllowed(req) && req.method !== 'GET') return sendJson(res, 403, { error: 'Ungültiger Origin.' });

  if (req.method === 'POST' && apiPath === '/logout') {
    clearSessionCookie(res);
    return sendJson(res, 200, { ok: true });
  }
  if (req.method === 'GET' && apiPath === '/connections') return sendJson(res, 200, summaryState());
  if (req.method === 'GET' && apiPath === '/teams') {
    const teams = await graphCollection('/me/joinedTeams');
    return sendJson(res, 200, { teams });
  }
  const channelsMatch = apiPath.match(/^\/teams\/([^/]+)\/channels$/);
  if (req.method === 'GET' && channelsMatch) {
    const channels = (await channelCollection(decodeURIComponent(channelsMatch[1])))
      .filter((channel) => channel.membershipType === 'standard');
    return sendJson(res, 200, { channels });
  }
  if (req.method === 'GET' && apiPath === '/notebooks') {
    const notebooks = await graphCollection('/me/onenote/notebooks?$select=id,displayName,isDefault');
    return sendJson(res, 200, { notebooks: notebooks.map(({ id, displayName, isDefault }) => ({ id, displayName, isDefault })) });
  }
  if (req.method === 'GET' && apiPath === '/monitors') {
    return sendJson(res, 200, { monitors: state.monitors.map((monitor) => ({
      id: monitor.id, teamName: monitor.teamName, channelName: monitor.channelName,
      startedAt: monitor.startedAt, lastSyncAt: monitor.lastSyncAt || null,
      pending: monitor.pending?.length || 0, lastError: monitor.lastError || null,
    })) });
  }
  if (req.method === 'POST' && apiPath === '/monitors') {
    if (!state.tokens.google) return sendJson(res, 409, { error: 'Verbinde zuerst Google Drive, damit neue Dateien direkt gesichert werden können.' });
    const body = await readBody(req);
    if (!body.teamId || !body.channelId) return sendJson(res, 400, { error: 'Team und Kanal sind erforderlich.' });
    if (state.monitors.some((monitor) => monitor.teamId === body.teamId && monitor.channelId === body.channelId)) {
      return sendJson(res, 409, { error: 'Dieser Kanal wird bereits überwacht.' });
    }
    const channels = await channelCollection(body.teamId);
    const channel = channels.find((entry) => entry.id === body.channelId);
    if (!channel) return sendJson(res, 404, { error: 'Kanal ist nicht verfügbar. Prüfe, ob du Mitglied des Teams bist.' });
    if (channel.membershipType !== 'standard') return sendJson(res, 400, { error: 'Aktuell werden nur Standardkanäle überwacht; private und freigegebene Kanäle werden ausgelassen.' });
    const folder = await graph(`/teams/${encodeURIComponent(body.teamId)}/channels/${encodeURIComponent(body.channelId)}/filesFolder`);
    if (!folder.driveId || !folder.id) throw new Error('Microsoft Graph hat keinen Teams-Dateiordner geliefert.');
    const delta = await graph(`/drives/${encodeURIComponent(folder.driveId)}/items/${encodeURIComponent(folder.id)}/delta?token=latest`);
    if (!delta['@odata.deltaLink']) throw new Error('Microsoft Graph hat keinen Startpunkt für die Dateiüberwachung geliefert.');
    const teamName = String(body.teamName || 'Team').slice(0, 160);
    const monitor = {
      id: crypto.randomUUID(), teamId: body.teamId, channelId: body.channelId,
      teamName, channelName: channel.displayName || String(body.channelName || 'Kanal').slice(0, 160),
      driveId: folder.driveId, folderId: folder.id, deltaUrl: delta['@odata.deltaLink'],
      startedAt: new Date().toISOString(), pending: [], imported: {},
    };
    state.monitors.push(monitor);
    await saveState();
    logEvent('info', `Kanal wird überwacht: ${safeFileName(monitor.teamName)} / ${safeFileName(monitor.channelName)}. Vorhandene Dateien werden übersprungen.`);
    return sendJson(res, 201, { monitor: { id: monitor.id, teamName: monitor.teamName, channelName: monitor.channelName } });
  }
  const removeMonitor = apiPath.match(/^\/monitors\/([^/]+)$/);
  if (req.method === 'DELETE' && removeMonitor) {
    state.monitors = state.monitors.filter((monitor) => monitor.id !== decodeURIComponent(removeMonitor[1]));
    await saveState();
    return sendJson(res, 200, { ok: true });
  }
  if (req.method === 'POST' && apiPath === '/sync') {
    if (!state.tokens.microsoft || !state.tokens.google) return sendJson(res, 409, { error: 'Verbinde Microsoft und Google Drive, bevor du synchronisierst.' });
    void syncAll();
    return sendJson(res, 202, { ok: true, started: true });
  }
  if (req.method === 'GET' && apiPath === '/logs') return sendJson(res, 200, { logs: state.logs.slice(0, 50) });
  if (req.method === 'DELETE' && apiPath === '/connections/microsoft') {
    state.tokens.microsoft = null; state.profiles.microsoft = null; state.monitors = [];
    await saveState();
    logEvent('info', 'Microsoft-Konto getrennt; Kanalüberwachungen entfernt.');
    return sendJson(res, 200, { ok: true });
  }
  if (req.method === 'DELETE' && apiPath === '/connections/google') {
    state.tokens.google = null; state.profiles.google = null; state.googleFolderId = null;
    await saveState();
    logEvent('info', 'Google-Konto getrennt. Bereits hochgeladene Drive-Dateien bleiben erhalten.');
    return sendJson(res, 200, { ok: true });
  }
  return sendJson(res, 404, { error: 'API-Route nicht gefunden.' });
}

const assets = new Map([
  ['/app.js', ['public/app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['public/style.css', 'text/css; charset=utf-8']],
]);

async function handle(req, res) {
  const url = new URL(req.url, PUBLIC_BASE_URL);
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); }
  catch { return sendText(res, 400, 'Ungültiger URL-Pfad.'); }
  if (pathname === BASE_PATH && BASE_PATH) {
    res.writeHead(308, { Location: `${BASE_PATH}/` });
    return res.end();
  }
  if (!pathname.startsWith(`${BASE_PATH}/`) && pathname !== BASE_PATH) return sendText(res, 404, 'Nicht gefunden.');
  if (pathname.startsWith(`${BASE_PATH}/oauth/`)) {
    const match = pathname.slice(BASE_PATH.length).match(/^\/oauth\/(microsoft|google)\/(start|callback)$/);
    if (!match) return sendText(res, 404, 'OAuth-Route nicht gefunden.');
    const [, provider, action] = match;
    try {
      if (action === 'start') return await startOAuth(provider, req, res);
      return await oauthCallback(provider, req, res, url);
    } catch (error) {
      logEvent('error', `OAuth ${provider}: ${publicError(error)}`);
      return sendText(res, error.statusCode || 500, publicError(error));
    }
  }
  if (pathname.startsWith(`${BASE_PATH}/api/`)) {
    try { return await api(req, res, pathname, url); }
    catch (error) {
      const status = error.statusCode || (error.message?.includes('nicht verbunden') ? 401 : 500);
      return sendJson(res, status, { error: publicError(error) });
    }
  }
  if (pathname === `${BASE_PATH}/` || pathname === BASE_PATH) {
    const body = await fs.readFile(path.join(__dirname, 'public/index.html'));
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'" });
    return res.end(body);
  }
  const relative = pathname.slice(BASE_PATH.length);
  if (assets.has(relative)) {
    const [filename, contentType] = assets.get(relative);
    const body = await fs.readFile(path.join(__dirname, filename));
    res.writeHead(200, { 'Content-Type': contentType, 'Content-Length': body.length, 'Cache-Control': 'public, max-age=300', 'X-Content-Type-Options': 'nosniff' });
    return res.end(body);
  }
  return sendText(res, 404, 'Nicht gefunden.');
}

if (!process.env.APP_PASSWORD || process.env.APP_PASSWORD.length < 14) {
  console.error('APP_PASSWORD fehlt oder ist kürzer als 14 Zeichen. Bitte /root/schulsync/.env einrichten.');
  process.exit(1);
}

try { await loadState(); }
catch (error) {
  console.error(error.message);
  process.exit(1);
}
const server = http.createServer((req, res) => {
  void handle(req, res).catch((error) => {
    console.error('request failed:', error);
    if (!res.headersSent) sendJson(res, 500, { error: 'Interner Fehler. Einzelheiten stehen im Server-Log.' });
    else res.destroy();
  });
});
server.headersTimeout = 15_000;
server.requestTimeout = 120_000;
server.keepAliveTimeout = 5_000;
server.listen(PORT, HOST, () => console.log(`Teams / OneNote / Drive Sync listening on ${HOST}:${PORT}${BASE_PATH}`));

const syncTimer = setInterval(() => { void syncAll(); }, 60_000);
syncTimer.unref();
setTimeout(() => { void syncAll(); }, 10_000).unref();

for (const [key, pending] of pendingOAuth) if (pending.expiresAt < Date.now()) pendingOAuth.delete(key);
setInterval(() => {
  const now = Date.now();
  for (const [key, pending] of pendingOAuth) if (pending.expiresAt < now) pendingOAuth.delete(key);
  for (const [key, attempts] of loginAttempts) if (attempts.resetAt < now) loginAttempts.delete(key);
}, 60_000).unref();

async function shutdown() {
  clearInterval(syncTimer);
  await saveState().catch(() => {});
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
