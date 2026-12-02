import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE_PATH = '/taskcard';
const COOKIE_NAME = 'taskcard_session';
const SESSION_MAX_AGE_SECONDS = 12 * 60 * 60;
const MAX_FILE_BYTES = Number(process.env.MAX_FILE_MB || 40) * 1024 * 1024;
const FILE_EXTENSION = /\.[a-z0-9]{1,12}$/i;

function safeName(value) {
  return String(value || 'Datei').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 160) || 'Datei';
}

function filenameFromContentDisposition(value) {
  const header = String(value || '');
  const utf8 = header.match(/filename\*=UTF-8''([^;]+)/i);
  if (utf8) {
    try { return decodeURIComponent(utf8[1].trim().replace(/^"|"$/g, '')); }
    catch {}
  }
  const quoted = header.match(/filename="([^"]+)"/i);
  const plain = header.match(/filename=([^;]+)/i);
  return quoted?.[1] || plain?.[1]?.trim().replace(/^"|"$/g, '') || '';
}

function emptyState() {
  return { driveRootUrl: '', boards: [] };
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

function sendText(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(value);
}

async function readBody(req) {
  let length = 0;
  const chunks = [];
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 64 * 1024) throw Object.assign(new Error('Anfrage ist zu groß.'), { statusCode: 413 });
    chunks.push(chunk);
  }
  if (!length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('Ungültiges JSON.'), { statusCode: 400 }); }
}

function publicBoard(board) {
  return {
    id: board.id,
    label: board.label,
    url: board.url,
    createdAt: board.createdAt,
    lastSyncAt: board.lastSyncAt || null,
    lastError: board.lastError || null,
    discovered: Object.keys(board.seen || {}).length,
    uploaded: Object.values(board.seen || {}).filter((item) => item?.status === 'uploaded').length,
  };
}

export function createTaskcardApp(options) {
  const {
    dataDir,
    downloadDir,
    sessionKey,
    publicBaseUrl,
    withBrowserPage,
    uploadFileToDrive,
    logEvent,
    triggerSync,
    openBrowserPage,
  } = options;
  const stateFile = path.join(dataDir, 'taskcard-state.json');
  const sessionMaxAgeMs = SESSION_MAX_AGE_SECONDS * 1000;
  const publicOrigin = new URL(publicBaseUrl).origin;
  const attempts = new Map();
  let state = emptyState();
  let saveQueue = Promise.resolve();
  let syncRunning = false;

  function sign(value) {
    return crypto.createHmac('sha256', sessionKey).update(value).digest('base64url');
  }

  function issueSession() {
    const payload = Date.now() + '.' + crypto.randomBytes(24).toString('base64url');
    return payload + '.' + sign(payload);
  }

  function validSession(token) {
    if (!token || typeof token !== 'string') return false;
    const parts = token.split('.');
    if (parts.length !== 3 || !/^\d+$/.test(parts[0])) return false;
    const expected = Buffer.from(sign(parts[0] + '.' + parts[1]));
    const actual = Buffer.from(parts[2]);
    if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return false;
    const age = Date.now() - Number(parts[0]);
    return age >= 0 && age <= sessionMaxAgeMs;
  }

  function isAuthenticated(req) {
    const cookieHeader = String(req.headers.cookie || '');
    for (const part of cookieHeader.split(';')) {
      const separator = part.indexOf('=');
      if (separator < 0 || part.slice(0, separator).trim() !== COOKIE_NAME) continue;
      try { return validSession(decodeURIComponent(part.slice(separator + 1).trim())); }
      catch { return false; }
    }
    return false;
  }

  function passwordDigest(value) {
    return crypto.scryptSync(value, sessionKey, 64);
  }

  function clientOriginAllowed(req) {
    const origin = req.headers.origin;
    if (!origin) return true;
    try { return new URL(origin).origin === publicOrigin; }
    catch { return false; }
  }

  function setCookie(res, token) {
    res.setHeader('Set-Cookie', COOKIE_NAME + '=' + encodeURIComponent(token) + '; Path=' + BASE_PATH + '/; HttpOnly; Secure; SameSite=Lax; Max-Age=' + SESSION_MAX_AGE_SECONDS);
  }

  function clearCookie(res) {
    res.setHeader('Set-Cookie', COOKIE_NAME + '=; Path=' + BASE_PATH + '/; HttpOnly; Secure; SameSite=Lax; Max-Age=0');
  }

  async function saveState() {
    const snapshot = JSON.stringify(state, null, 2) + '\n';
    saveQueue = saveQueue.catch(() => {}).then(async () => {
      const temporary = stateFile + '.' + process.pid + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
      await fs.writeFile(temporary, snapshot, { mode: 0o600, flag: 'wx' });
      await fs.rename(temporary, stateFile);
    });
    return saveQueue;
  }

  async function load() {
    await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
    try {
      const parsed = JSON.parse(await fs.readFile(stateFile, 'utf8'));
      state = {
        ...emptyState(),
        ...parsed,
        boards: Array.isArray(parsed.boards) ? parsed.boards : [],
      };
      for (const board of state.boards) board.seen ||= {};
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await saveState();
    }
  }

  function validateBoardUrl(value) {
    if (typeof value !== 'string' || value.length > 2048) throw Object.assign(new Error('Bitte einen gültigen TaskCard-Link eintragen.'), { statusCode: 400 });
    let url;
    try { url = new URL(value); }
    catch { throw Object.assign(new Error('Der TaskCard-Link ist ungültig.'), { statusCode: 400 }); }
    const host = url.hostname.toLowerCase();
    if (url.protocol !== 'https:' || url.username || url.password || !(host === 'taskcards.de' || host.endsWith('.taskcards.de'))) {
      throw Object.assign(new Error('Der Link muss eine HTTPS-Adresse von taskcards.de sein.'), { statusCode: 400 });
    }
    return url.toString();
  }

  function validateDriveUrl(value) {
    if (typeof value !== 'string' || value.length > 2048) throw Object.assign(new Error('Bitte einen gültigen Google-Drive-Ordner eintragen.'), { statusCode: 400 });
    let url;
    try { url = new URL(value); }
    catch { throw Object.assign(new Error('Die Google-Drive-Adresse ist ungültig.'), { statusCode: 400 }); }
    if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'drive.google.com' || !/\/drive\/(?:u\/\d+\/)?folders\/[^/]+/.test(url.pathname)) {
      throw Object.assign(new Error('Bitte die URL eines konkreten Google-Drive-Ordners verwenden.'), { statusCode: 400 });
    }
    return url.toString();
  }

  async function scanBoard(board) {
    return withBrowserPage('worker', async (page) => {
      await page.goto(board.url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => {});
      await page.waitForTimeout(900);
      await page.evaluate(async () => {
        const delay = (duration) => new Promise((resolve) => setTimeout(resolve, duration));
        const root = document.scrollingElement;
        if (!root) return;
        let lastHeight = -1;
        for (let index = 0; index < 60; index += 1) {
          root.scrollTop = root.scrollHeight;
          await delay(120);
          const height = root.scrollHeight;
          if (root.scrollTop + root.clientHeight >= height - 2 && height === lastHeight) break;
          lastHeight = height;
        }
        root.scrollTop = 0;
      });
      const currentUrl = page.url();
      const current = new URL(currentUrl);
      if (/\/(?:login|signin|sign-in|authenticate)(?:\/|\?|$)/i.test(current.pathname + current.hash)) {
        throw new Error('TaskCards verlangt eine Anmeldung. Öffne TaskCards im Server-Chromium und melde dich dort an.');
      }
      const items = await page.evaluate(() => {
        const extension = /\.[a-z0-9]{1,12}$/i;
        const supported = /\.(?:pdf|docx?|docm|odt|rtf|txt|csv|xlsx?|xlsm|ods|pptx?|pptm|odp|png|jpe?g|gif|webp|svg|zip|7z|rar|mp3|mp4|mov|wav|m4a|json|xml|md|html?)$/i;
        const results = [];
        for (const anchor of Array.from(document.querySelectorAll('a[href]'))) {
          let url;
          try { url = new URL(anchor.href, location.href); } catch { continue; }
          if (url.protocol !== 'https:') continue;
          const fileContainer = anchor.closest('[data-filename], [data-file-name]');
          const declaredName = anchor.getAttribute('download') || anchor.getAttribute('data-filename') ||
            anchor.getAttribute('aria-label') || anchor.getAttribute('title') ||
            fileContainer?.getAttribute('data-filename') || fileContainer?.getAttribute('data-file-name') ||
            anchor.innerText || '';
          let fromUrl = '';
          for (const key of ['filename', 'fileName', 'name']) {
            if (url.searchParams.has(key)) { fromUrl = url.searchParams.get(key) || ''; break; }
          }
          if (!fromUrl) {
            try { fromUrl = decodeURIComponent(url.pathname.split('/').filter(Boolean).at(-1) || ''); }
            catch { fromUrl = url.pathname.split('/').filter(Boolean).at(-1) || ''; }
          }
          const name = declaredName && extension.test(declaredName) ? declaredName : fromUrl;
          const attachmentRoute = /\/(?:files?|attachments?|downloads?)(?:\/|$)/i.test(url.pathname);
          const isDownload = anchor.hasAttribute('download') || attachmentRoute || supported.test(name);
          if (!isDownload || !name || (!supported.test(name) && !attachmentRoute && !anchor.hasAttribute('download'))) continue;
          const card = anchor.closest('[role="article"], [data-testid*="card" i], [class*="card" i], article') || anchor.parentElement;
          const cardTitle = String(card?.querySelector('h1,h2,h3,h4,[role="heading"]')?.innerText || '').trim().slice(0, 120);
          results.push({ url: url.toString(), name, cardTitle });
        }
        const unique = new Map();
        for (const item of results) unique.set(item.url, item);
        return Array.from(unique.values());
      });
      return items.map((item) => ({
        ...item,
        key: crypto.createHash('sha256').update([item.url, item.name, item.cardTitle].join('\0')).digest('hex'),
      }));
    });
  }

  async function downloadAttachment(item) {
    const response = await withBrowserPage('worker', async (_page, connected) =>
      connected.context.request.get(item.url, { timeout: 120_000, maxRedirects: 10 }));
    if (!response.ok()) {
      const status = response.status();
      await response.dispose().catch(() => {});
      throw new Error('TaskCards-Datei lieferte HTTP ' + status + '. Prüfe die Anmeldung und den Dateilink.');
    }
    const responseHeaders = response.headers();
    const contentLength = Number(responseHeaders['content-length'] || 0);
    if (contentLength > MAX_FILE_BYTES) {
      await response.dispose().catch(() => {});
      throw Object.assign(new Error('Datei überschreitet das Limit von ' + Math.round(MAX_FILE_BYTES / 1024 / 1024) + ' MB.'), { permanent: true });
    }
    let content;
    try { content = await response.body(); }
    finally { await response.dispose().catch(() => {}); }
    if (!content.length) throw new Error('TaskCards hat eine leere Datei geliefert.');
    if (content.length > MAX_FILE_BYTES) throw Object.assign(new Error('Datei überschreitet das Limit von ' + Math.round(MAX_FILE_BYTES / 1024 / 1024) + ' MB.'), { permanent: true });
    const responseFilename = filenameFromContentDisposition(responseHeaders['content-disposition']);
    const filename = safeName(FILE_EXTENSION.test(item.name) ? item.name : responseFilename || item.name);
    const directory = await fs.mkdtemp(path.join(downloadDir, 'taskcard-source-'));
    const filePath = path.join(directory, filename);
    try {
      await fs.writeFile(filePath, content, { mode: 0o600, flag: 'wx' });
    } catch (error) {
      await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
    return { path: filePath, filename, cleanup: () => fs.rm(directory, { recursive: true, force: true }) };
  }

  async function syncBoard(board) {
    try {
      const files = await scanBoard(board);
      let uploadedNow = 0;
      for (const item of files) {
        const previous = board.seen[item.key];
        if (previous?.status === 'uploaded' || previous?.status === 'already-present' || previous?.status === 'unsupported') continue;
        if (previous?.status === 'retry' && Date.parse(previous.retryAt || '') > Date.now()) continue;
        let temporary;
        try {
          temporary = await downloadAttachment(item);
          const relativePath = ['TaskCards', board.label, item.cardTitle].filter(Boolean).map(safeName).join('/');
          const result = await uploadFileToDrive({ label: board.label, driveUrl: state.driveRootUrl }, temporary.filename, temporary.path, relativePath);
          board.seen[item.key] = { name: temporary.filename, status: result.duplicate ? 'already-present' : 'uploaded', completedAt: new Date().toISOString() };
          if (!result.duplicate) uploadedNow += 1;
          logEvent('info', (result.duplicate ? 'TaskCard-Datei bereits in Google Drive: ' : 'TaskCard-Datei in Google Drive abgelegt: ') + safeName(temporary.filename), { monitor: board.label });
        } catch (error) {
          const attempts = (previous?.attempts || 0) + 1;
          const retryDelay = Math.min(15 * 60_000, 30_000 * (2 ** Math.min(attempts - 1, 5)));
          board.seen[item.key] = {
            name: item.name,
            status: error.permanent ? 'unsupported' : 'retry',
            attempts,
            retryAt: error.permanent ? null : new Date(Date.now() + retryDelay).toISOString(),
            lastError: String(error.message || error).slice(0, 300),
          };
          if (error.permanent || attempts === 1 || attempts % 10 === 0) {
            logEvent(error.permanent ? 'warn' : 'error', 'TaskCard-Import fehlgeschlagen für ' + safeName(item.name) + ': ' + String(error.message || error).slice(0, 260), { monitor: board.label });
          }
        } finally {
          await temporary?.cleanup().catch(() => {});
          await saveState();
        }
      }
      const wasError = Boolean(board.lastError);
      board.lastSyncAt = new Date().toISOString();
      board.lastError = null;
      if (wasError) logEvent('info', 'TaskCard-Prüfung wieder aktiv: ' + safeName(board.label), { monitor: board.label });
      if (uploadedNow) logEvent('info', uploadedNow + ' TaskCard-Datei(en) für ' + safeName(board.label) + ' hochgeladen.', { monitor: board.label });
    } catch (error) {
      const message = String(error.message || error).slice(0, 300);
      if (board.lastError !== message) logEvent('error', 'TaskCard-Prüfung fehlgeschlagen für ' + safeName(board.label) + ': ' + message, { monitor: board.label });
      board.lastError = message;
    }
    await saveState();
  }

  async function syncAll() {
    if (syncRunning || !state.driveRootUrl || !state.boards.length) return;
    syncRunning = true;
    try {
      for (const board of state.boards) await syncBoard(board);
    } finally {
      syncRunning = false;
    }
  }

  async function api(req, res, pathname) {
    const apiPath = pathname.slice((BASE_PATH + '/api').length) || '/';
    if (req.method === 'GET' && apiPath === '/session') return sendJson(res, 200, { authenticated: isAuthenticated(req) });
    if (req.method === 'GET' && apiPath === '/health') return sendJson(res, 200, { ok: true });
    if (req.method === 'POST' && apiPath === '/login') {
      if (!clientOriginAllowed(req)) return sendJson(res, 403, { error: 'Ungültiger Origin.' });
      const client = req.socket.remoteAddress || 'unknown';
      const record = attempts.get(client) || { count: 0, resetAt: Date.now() + 10 * 60_000 };
      if (record.resetAt < Date.now()) { record.count = 0; record.resetAt = Date.now() + 10 * 60_000; }
      if (record.count >= 10) return sendJson(res, 429, { error: 'Zu viele Versuche. Bitte später erneut versuchen.' });
      const body = await readBody(req);
      const expectedPassword = process.env.TASKCARD_APP_PASSWORD || process.env.APP_PASSWORD;
      if (!expectedPassword || expectedPassword.length < 14) return sendJson(res, 503, { error: 'TASKCARD_APP_PASSWORD oder APP_PASSWORD muss auf dem Server mindestens 14 Zeichen lang sein.' });
      const supplied = passwordDigest(String(body.password || ''));
      const expected = passwordDigest(expectedPassword);
      if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
        record.count += 1;
        attempts.set(client, record);
        return sendJson(res, 401, { error: 'Passwort stimmt nicht.' });
      }
      attempts.delete(client);
      setCookie(res, issueSession());
      return sendJson(res, 200, { authenticated: true });
    }
    if (!isAuthenticated(req)) return sendJson(res, 401, { error: 'Bitte anmelden.' });
    if (!clientOriginAllowed(req) && req.method !== 'GET') return sendJson(res, 403, { error: 'Ungültiger Origin.' });
    if (req.method === 'POST' && apiPath === '/logout') {
      clearCookie(res);
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'GET' && apiPath === '/config') {
      return sendJson(res, 200, { driveRootUrl: state.driveRootUrl, boards: state.boards.map(publicBoard), syncRunning });
    }
    if (req.method === 'PUT' && apiPath === '/config') {
      const body = await readBody(req);
      state.driveRootUrl = validateDriveUrl(body.driveRootUrl);
      await saveState();
      if (state.boards.length) triggerSync();
      return sendJson(res, 200, { driveRootUrl: state.driveRootUrl });
    }
    if (req.method === 'POST' && apiPath === '/boards') {
      const body = await readBody(req);
      const url = validateBoardUrl(body.url);
      const label = safeName(body.label || 'TaskCard');
      if (state.boards.some((board) => board.url === url)) return sendJson(res, 409, { error: 'Dieser TaskCard-Link ist bereits gespeichert.' });
      const board = { id: crypto.randomUUID(), label, url, createdAt: new Date().toISOString(), seen: {}, lastSyncAt: null, lastError: null };
      state.boards.push(board);
      await saveState();
      triggerSync();
      return sendJson(res, 201, { board: publicBoard(board) });
    }
    const removeBoard = apiPath.match(/^\/boards\/([^/]+)$/);
    if (req.method === 'DELETE' && removeBoard) {
      const id = decodeURIComponent(removeBoard[1]);
      state.boards = state.boards.filter((board) => board.id !== id);
      await saveState();
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'POST' && apiPath === '/sync') {
      if (!state.driveRootUrl) return sendJson(res, 409, { error: 'Trage zuerst einen Google-Drive-Zielordner ein.' });
      triggerSync();
      return sendJson(res, 202, { ok: true, started: true });
    }
    if (req.method === 'POST' && apiPath === '/browser/open') {
      const body = await readBody(req);
      const board = body.boardId ? state.boards.find((item) => item.id === body.boardId) : null;
      if (body.boardId && !board) return sendJson(res, 404, { error: 'Diese TaskCard wurde nicht gefunden.' });
      await openBrowserPage('taskcards', board?.url || '');
      return sendJson(res, 200, { ok: true });
    }
    return sendJson(res, 404, { error: 'API-Route nicht gefunden.' });
  }

  async function handle(req, res, pathname) {
    if (pathname === BASE_PATH) {
      res.writeHead(308, { Location: BASE_PATH + '/' });
      return res.end();
    }
    if (!pathname.startsWith(BASE_PATH + '/')) return sendText(res, 404, 'Nicht gefunden.');
    if (pathname.startsWith(BASE_PATH + '/api/')) {
      try { return await api(req, res, pathname); }
      catch (error) { return sendJson(res, error.statusCode || 500, { error: String(error.message || 'Interner Fehler').replace(/[\r\n\t]/g, ' ').slice(0, 360) }); }
    }
    if (pathname === BASE_PATH + '/') {
      const body = await fs.readFile(path.join(__dirname, 'public/index.html'));
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      });
      return res.end(body);
    }
    const assets = new Map([
      [BASE_PATH + '/app.js', ['app.js', 'text/javascript; charset=utf-8']],
      [BASE_PATH + '/style.css', ['style.css', 'text/css; charset=utf-8']],
    ]);
    if (assets.has(pathname)) {
      const [filename, contentType] = assets.get(pathname);
      const body = await fs.readFile(path.join(__dirname, 'public', filename));
      res.writeHead(200, { 'Content-Type': contentType, 'Content-Length': body.length, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
      return res.end(body);
    }
    return sendText(res, 404, 'Nicht gefunden.');
  }

  return {
    load,
    handle,
    syncAll,
    hasWork: () => Boolean(state.boards.length && state.driveRootUrl),
    status: () => ({ syncRunning, boards: state.boards.length }),
    save: saveState,
  };
}
