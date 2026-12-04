import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createTaskcardApp } from '../Taskcard/app.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT || 3003);
const DATA_DIR = process.env.DATA_DIR || '/data';
const DOWNLOAD_DIR = process.env.DOWNLOAD_DIR || '/schulsync-downloads';
const BASE_PATH = normalizeBasePath(process.env.BASE_PATH || '/schulsync');
const TASKCARD_BASE_PATH = '/taskcard';
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || 'https://webgbt.duckdns.org/schulsync').replace(/\/$/, '');
const BROWSER_REMOTE_URL = (process.env.BROWSER_REMOTE_URL || 'https://browseer.duckdns.org').replace(/\/$/, '');
const BROWSER_CDP_ENDPOINT = process.env.BROWSER_CDP_ENDPOINT || 'http://browser:9223';
const MAX_FILE_BYTES = Number(process.env.MAX_FILE_MB || 40) * 1024 * 1024;
const AUTO_SYNC_INTERVAL_MS = 5 * 60 * 60 * 1000;
const COOKIE_NAME = 'schulsync_session';
const SESSION_MAX_AGE_SECONDS = 12 * 60 * 60;
const CDP_CONNECT_TIMEOUT_MS = 20_000;
const stateFile = path.join(DATA_DIR, 'browser-state.json');
const sessionKeyFile = path.join(DATA_DIR, '.session-key');
const loginAttempts = new Map();
let syncRunning = false;
let state;
let sessionKey;
let stateWriteQueue = Promise.resolve();
let browser;
let browserContext;
let downloadBehaviorReady = false;
let interactivePage;
let workerPage;
let pagePoolContext;
let pagePoolQueue = Promise.resolve();
let browserPageQueue = Promise.resolve();
let preferredInteractiveTarget = 'teams';
let preferredInteractiveUrl = 'https://teams.microsoft.com/v2/';
let drivePageLocation = null;
let interactivePageNeedsAttention = false;
let taskcardApp;

function normalizeBasePath(value) {
  const clean = '/' + String(value || '').split('/').filter(Boolean).join('/');
  return clean === '/' ? '' : clean;
}

function emptyState() {
  return { driveRootUrl: '', monitors: [], logs: [] };
}

async function loadKey(file) {
  try {
    const key = await fs.readFile(file);
    if (key.length !== 32) throw new Error('Der gespeicherte Sitzungs-Schlüssel hat eine ungültige Länge.');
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
  await fs.mkdir(DOWNLOAD_DIR, { recursive: true, mode: 0o770 });
  sessionKey = await loadKey(sessionKeyFile);
  let migrated = false;
  try {
    const parsed = JSON.parse(await fs.readFile(stateFile, 'utf8'));
    state = {
      ...emptyState(),
      ...parsed,
      driveRootUrl: typeof parsed.driveRootUrl === 'string' ? parsed.driveRootUrl : '',
      monitors: Array.isArray(parsed.monitors) ? parsed.monitors : [],
      logs: Array.isArray(parsed.logs) ? parsed.logs : [],
    };
    for (const monitor of state.monitors) {
      monitor.seen ||= {};
      monitor.pending ||= [];
      if (monitor.queuePolicyVersion !== 1) {
        const activeKeys = new Set();
        const pending = [];
        for (const item of monitor.pending) {
          if (item.queueType) {
            activeKeys.add(item.key);
            pending.push(item);
            continue;
          }
          if (!item.key) continue;
          const previous = monitor.seen[item.key] || {};
          if (!['uploaded', 'already-present', 'unsupported'].includes(previous.status)) {
            monitor.seen[item.key] = {
              ...previous,
              name: item.name || previous.name,
              relativePath: item.relativePath || previous.relativePath || '',
              status: 'baseline',
              discoveredAt: previous.discoveredAt || monitor.startedAt,
            };
          }
        }
        monitor.pending = pending;
        for (const [key, previous] of Object.entries(monitor.seen)) {
          if (previous?.status === 'queued' && !activeKeys.has(key)) {
            monitor.seen[key] = { ...previous, status: 'baseline' };
          }
        }
        monitor.queuePolicyVersion = 1;
        migrated = true;
      }
      if (migratePendingFileKeys(monitor)) migrated = true;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    state = emptyState();
    await saveState();
  }
  if (migrated) await saveState();
}

async function saveState() {
  const snapshot = JSON.stringify(state, null, 2) + '\n';
  stateWriteQueue = stateWriteQueue.catch(() => {}).then(async () => {
    const temporary = stateFile + '.' + process.pid + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
    await fs.writeFile(temporary, snapshot, { mode: 0o600, flag: 'wx' });
    await fs.rename(temporary, stateFile);
  });
  return stateWriteQueue;
}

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
  const payload = parts[0] + '.' + parts[1];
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
  res.setHeader('Set-Cookie', COOKIE_NAME + '=' + encodeURIComponent(token) + '; Path=' + (BASE_PATH || '/') + '; HttpOnly; Secure; SameSite=Lax; Max-Age=' + SESSION_MAX_AGE_SECONDS);
}

function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', COOKIE_NAME + '=; Path=' + (BASE_PATH || '/') + '; HttpOnly; Secure; SameSite=Lax; Max-Age=0');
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
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('Ungültiges JSON.'), { statusCode: 400 });
  }
}

function publicError(error) {
  return String(error?.message || 'Interner Fehler').replace(/[\r\n\t]/g, ' ').slice(0, 360);
}

function logEvent(level, message, fields = {}) {
  state.logs.unshift({ at: new Date().toISOString(), level, message: String(message).slice(0, 300), ...fields });
  state.logs = state.logs.slice(0, 150);
  void saveState().catch((error) => console.error('state save failed:', error.message));
  console.log('[' + level + '] ' + message);
}

function clientOriginAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).origin === new URL(PUBLIC_BASE_URL).origin;
  } catch {
    return false;
  }
}

function scryptPassword(value) {
  return crypto.scryptSync(value, sessionKey, 64);
}

function requireHttpsUrl(value, allowedHost) {
  if (typeof value !== 'string' || value.length > 2048) throw Object.assign(new Error('Bitte eine gültige Web-Adresse eintragen.'), { statusCode: 400 });
  let url;
  try {
    url = new URL(value);
  } catch {
    throw Object.assign(new Error('Die Web-Adresse ist ungültig.'), { statusCode: 400 });
  }
  if (url.protocol !== 'https:' || url.username || url.password || !allowedHost(url.hostname.toLowerCase())) {
    throw Object.assign(new Error('Diese Adresse ist nicht erlaubt. Verwende HTTPS und eine offizielle Teams-/SharePoint- bzw. Google-Drive-Adresse.'), { statusCode: 400 });
  }
  return url.toString();
}

function validateSharePointUrl(value) {
  return requireHttpsUrl(value, (host) => host.endsWith('.sharepoint.com'));
}

function validateDriveUrl(value) {
  const url = requireHttpsUrl(value, (host) => host === 'drive.google.com');
  if (!/\/drive\/(?:u\/\d+\/)?folders\/[^/]+/.test(new URL(url).pathname)) {
    throw Object.assign(new Error('Bitte die URL eines konkreten Google-Drive-Ordners verwenden.'), { statusCode: 400 });
  }
  return url;
}

function normalizedFilePath(value) {
  return String(value || '').normalize('NFC').replace(/\\/g, '/').split('/')
    .map((part) => part.trim()).filter(Boolean).join('/').toLocaleLowerCase('en-US');
}

function normalizedFileName(value) {
  return String(value || '').normalize('NFC').replace(/\\/g, '/').split('/').pop()
    .trim().toLocaleLowerCase('en-US');
}

function hasFinalFileStatus(status) {
  return ['uploaded', 'already-present', 'unsupported'].includes(status);
}

function migratePendingFileKeys(monitor) {
  monitor.seen ||= {};
  const pendingByKey = new Map();
  let changed = false;

  for (const item of monitor.pending || []) {
    if (!item?.name) continue;
    const oldKey = item.key;
    const newKey = fingerprint(item);
    const previous = monitor.seen[oldKey] || {};
    const existing = monitor.seen[newKey] || {};
    if (oldKey !== newKey) changed = true;

    if (hasFinalFileStatus(existing.status) || hasFinalFileStatus(previous.status)) {
      const finalState = hasFinalFileStatus(existing.status) ? existing : previous;
      monitor.seen[newKey] = {
        ...previous,
        ...existing,
        ...finalState,
        name: item.name,
        relativePath: item.relativePath || '',
      };
      if (oldKey && oldKey !== newKey) delete monitor.seen[oldKey];
      changed = true;
      continue;
    }

    item.key = newKey;
    monitor.seen[newKey] = {
      ...previous,
      ...existing,
      name: item.name,
      relativePath: item.relativePath || '',
      status: 'queued',
      queueType: item.queueType || existing.queueType || previous.queueType || 'new',
    };
    if (oldKey && oldKey !== newKey) delete monitor.seen[oldKey];

    const duplicate = pendingByKey.get(newKey);
    if (duplicate) {
      duplicate.attempts = Math.max(duplicate.attempts || 0, item.attempts || 0);
      const currentRetry = Date.parse(duplicate.retryAt || '') || 0;
      const incomingRetry = Date.parse(item.retryAt || '') || 0;
      if (incomingRetry > currentRetry) duplicate.retryAt = item.retryAt;
      changed = true;
    } else {
      pendingByKey.set(newKey, item);
    }
  }

  const nextPending = Array.from(pendingByKey.values());
  if (nextPending.length !== (monitor.pending || []).length) changed = true;
  monitor.pending = nextPending;
  return changed;
}

function reconcileLegacyFileKeys(monitor, files) {
  monitor.seen ||= {};
  let changed = false;
  const filesByName = new Map();
  for (const file of files) {
    const name = normalizedFileName(file.name);
    if (!filesByName.has(name)) filesByName.set(name, []);
    filesByName.get(name).push(file);
  }

  for (const file of files) {
    const name = normalizedFileName(file.name);
    const relativePath = normalizedFilePath(file.relativePath);
    const sameNameFiles = filesByName.get(name) || [];
    const matches = Object.entries(monitor.seen).filter(([key, previous]) => {
      if (key === file.key || !previous?.name || normalizedFileName(previous.name) !== name) return false;
      if (typeof previous.relativePath === 'string') {
        return normalizedFilePath(previous.relativePath) === relativePath;
      }
      return sameNameFiles.length === 1;
    });

    if (!Object.prototype.hasOwnProperty.call(monitor.seen, file.key) && matches.length === 0) continue;
    let current = monitor.seen[file.key] || {};
    const rank = (status) => hasFinalFileStatus(status) ? 3 : status === 'queued' ? 2 : status === 'baseline' ? 1 : 0;
    for (const [oldKey, previous] of matches) {
      if (rank(previous.status) > rank(current.status)) current = previous;
      delete monitor.seen[oldKey];
      changed = true;
    }

    if (monitor.seen[file.key] !== current || current.name !== file.name || current.relativePath !== (file.relativePath || '')) {
      monitor.seen[file.key] = {
        ...current,
        name: file.name,
        relativePath: file.relativePath || '',
      };
      changed = true;
    }
  }

  const finalKeys = new Set(files.filter((file) => hasFinalFileStatus(monitor.seen[file.key]?.status)).map((file) => file.key));
  if (finalKeys.size) {
    const pending = monitor.pending || [];
    monitor.pending = pending.filter((item) => !finalKeys.has(item.key));
    if (monitor.pending.length !== pending.length) changed = true;
  }
  return changed;
}

async function configureDownloadBehavior(currentBrowser) {
  if (downloadBehaviorReady) return;
  const session = await currentBrowser.newBrowserCDPSession();
  try {
    await session.send('Browser.setDownloadBehavior', {
      behavior: 'allowAndName',
      downloadPath: DOWNLOAD_DIR,
      eventsEnabled: true,
    });
  } finally {
    await session.detach().catch(() => {});
  }
  downloadBehaviorReady = true;
}

function pageHost(page) {
  try { return new URL(page.url()).hostname.toLowerCase(); } catch { return ''; }
}

async function applyBrowserPagePool(context) {
  let pages = context.pages().filter((page) => !page.isClosed());
  const hasManagedPages = pagePoolContext === context && pages.includes(interactivePage) && pages.includes(workerPage);
  if (hasManagedPages) {
    for (const page of pages) {
      if (page !== interactivePage && page !== workerPage) await page.close().catch(() => {});
    }
    return;
  }

  const teamsPage = pages.find((page) => pageHost(page) === 'teams.microsoft.com' || pageHost(page).endsWith('.teams.microsoft.com'));
  const sharePointPage = pages.find((page) => pageHost(page).endsWith('.sharepoint.com'));
  const drivePage = pages.find((page) => ['drive.google.com', 'accounts.google.com'].includes(pageHost(page)));
  const taskcardsPage = pages.find((page) => pageHost(page) === 'taskcards.de' || pageHost(page).endsWith('.taskcards.de'));
  let nextInteractive = teamsPage || drivePage || taskcardsPage || pages.find((page) => page !== sharePointPage) || null;
  let nextWorker = sharePointPage && sharePointPage !== nextInteractive
    ? sharePointPage
    : pages.find((page) => page !== nextInteractive) || null;

  if (!nextInteractive) nextInteractive = await context.newPage();
  if (!nextWorker || nextWorker === nextInteractive) nextWorker = await context.newPage();

  pages = context.pages().filter((page) => !page.isClosed());
  for (const page of pages) {
    if (page !== nextInteractive && page !== nextWorker) await page.close().catch(() => {});
  }
  interactivePage = nextInteractive;
  workerPage = nextWorker;
  pagePoolContext = context;
  drivePageLocation = null;
  interactivePageNeedsAttention = false;
  preferredInteractiveTarget = teamsPage === nextInteractive ? 'teams' : drivePage === nextInteractive ? 'drive' : taskcardsPage === nextInteractive ? 'taskcards' : 'teams';
  preferredInteractiveUrl = nextInteractive.url() || (preferredInteractiveTarget === 'taskcards' ? 'https://www.taskcards.de/' : 'https://teams.microsoft.com/v2/');
}

function ensureBrowserPagePool(context) {
  const task = pagePoolQueue.catch(() => {}).then(() => applyBrowserPagePool(context));
  pagePoolQueue = task.then(() => undefined, () => undefined);
  return task;
}

function withBrowserPage(slot, operation) {
  const task = browserPageQueue.catch(() => {}).then(async () => {
    const connected = await getBrowser();
    const page = slot === 'interactive' ? interactivePage : workerPage;
    if (!page || page.isClosed()) throw new Error('Das wiederverwendbare Chromium-Fenster ist nicht verfügbar.');
    return operation(page, connected);
  });
  browserPageQueue = task.then(() => undefined, () => undefined);
  return task;
}

async function getBrowser() {
  if (browser?.isConnected() && browserContext) {
    await configureDownloadBehavior(browser);
    await ensureBrowserPagePool(browserContext);
    return { browser, context: browserContext };
  }
  const endpoint = BROWSER_CDP_ENDPOINT.replace(/\/+$/, '');
  const versionResponse = await fetch(endpoint + '/json/version', { signal: AbortSignal.timeout(CDP_CONNECT_TIMEOUT_MS) });
  if (!versionResponse.ok) throw new Error('Chromium-DevTools antwortet mit HTTP ' + versionResponse.status + '.');
  const version = await versionResponse.json();
  if (!version.webSocketDebuggerUrl) throw new Error('Chromium hat keine DevTools-WebSocket-Adresse geliefert.');
  const socketUrl = new URL(version.webSocketDebuggerUrl);
  const relayUrl = new URL(endpoint);
  socketUrl.protocol = relayUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  socketUrl.hostname = relayUrl.hostname;
  socketUrl.port = relayUrl.port;
  browser = await chromium.connectOverCDP(socketUrl.toString(), { timeout: CDP_CONNECT_TIMEOUT_MS });
  browserContext = browser.contexts()[0];
  if (!browserContext) {
    await browser.close().catch(() => {});
    browser = null;
    browserContext = null;
    throw new Error('Chromium ist erreichbar, aber es wurde kein Browser-Profil gefunden.');
  }
  browser.on('disconnected', () => {
    browser = null;
    browserContext = null;
    downloadBehaviorReady = false;
    interactivePage = null;
    workerPage = null;
    pagePoolContext = null;
    drivePageLocation = null;
    interactivePageNeedsAttention = false;
    preferredInteractiveTarget = 'teams';
    preferredInteractiveUrl = 'https://teams.microsoft.com/v2/';
  });
  await configureDownloadBehavior(browser);
  await ensureBrowserPagePool(browserContext);
  const managedContext = browserContext;
  managedContext.on('page', () => {
    if (pagePoolContext === managedContext) {
      void ensureBrowserPagePool(managedContext).catch((error) => console.error('Chromium-Tabbegrenzung fehlgeschlagen:', error.message));
    }
  });

  return { browser, context: browserContext };
}

async function openBrowserPage(target, destinationOverride = '') {
  const destinations = {
    teams: 'https://teams.microsoft.com/v2/',
    drive: 'https://drive.google.com/drive/my-drive',
    taskcards: 'https://www.taskcards.de/',
  };
  if (!Object.hasOwn(destinations, target)) throw Object.assign(new Error('Unbekanntes Browser-Ziel.'), { statusCode: 400 });
  if (destinationOverride) {
    let url;
    try { url = new URL(destinationOverride); }
    catch { throw Object.assign(new Error('Der TaskCard-Link ist ungültig.'), { statusCode: 400 }); }
    if (target !== 'taskcards' || url.protocol !== 'https:' || !(url.hostname === 'taskcards.de' || url.hostname.endsWith('.taskcards.de'))) {
      throw Object.assign(new Error('Dieses Browser-Ziel ist nicht erlaubt.'), { statusCode: 400 });
    }
    destinations[target] = url.toString();
  }
  return withBrowserPage('interactive', async (page) => {
    await page.goto(destinations[target], { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
    preferredInteractiveTarget = target;
    preferredInteractiveUrl = destinations[target];
    drivePageLocation = null;
    interactivePageNeedsAttention = false;
    return { opened: true, target };
  });
}

function isMicrosoftLogin(pageUrl) {
  const url = new URL(pageUrl);
  return url.hostname === 'login.microsoftonline.com' || /\/_layouts\/15\/authenticate\.aspx/i.test(url.pathname);
}

async function resumeSharePointMicrosoftSession(page, monitor) {
  const promptPattern = /melden sie sich bei ihrem microsoft[- ]konto an, um fortzufahren|sign in to your microsoft account to continue/i;
  const prompt = page.getByText(promptPattern).first();
  if (!await prompt.isVisible().catch(() => false)) return false;

  let container = page;
  const dialog = page.getByRole('dialog').filter({ hasText: promptPattern }).first();
  if (await dialog.isVisible().catch(() => false)) container = dialog;

  let signInButton = container.getByRole('button', { name: /^(?:anmelden|sign in)$/i }).first();
  if (!await signInButton.isVisible().catch(() => false)) {
    signInButton = container.getByRole('link', { name: /^(?:anmelden|sign in)$/i }).first();
  }
  if (!await signInButton.isVisible().catch(() => false)) {
    throw new Error('SharePoint fordert eine Microsoft-Anmeldung an, aber die Schaltfläche „Anmelden“ wurde nicht gefunden.');
  }

  await signInButton.click({ timeout: 10_000 });
  await prompt.waitFor({ state: 'hidden', timeout: 20_000 }).catch(() => {});
  await page.waitForLoadState('domcontentloaded', { timeout: 8_000 }).catch(() => {});
  await page.locator('[role="row"], [data-automationid*="DetailsRow"], [role="grid"], [role="treegrid"]').first()
    .waitFor({ state: 'visible', timeout: 12_000 }).catch(() => {});
  if (await prompt.isVisible().catch(() => false)) {
    throw new Error('SharePoint zeigt nach „Anmelden“ weiterhin die Microsoft-Anmeldung an.');
  }

  logEvent('info', 'Microsoft-Anmeldehinweis erkannt; „Anmelden“ wurde im gespeicherten Chromium-Profil gedrückt.', { monitor: monitor?.label || 'SharePoint' });
  return true;
}

function isGoogleLogin(pageUrl) {
  return new URL(pageUrl).hostname === 'accounts.google.com';
}

const supportedExtensions = new Set([
  '.pdf', '.doc', '.docx', '.docm', '.odt', '.rtf', '.txt', '.html', '.htm',
  '.xls', '.xlsx', '.xlsm', '.ods', '.ppt', '.pptx', '.pptm', '.odp',
  '.png', '.jpg', '.jpeg',
]);

function safeFileName(value) {
  const clean = String(value || 'Datei')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  return (clean || 'Datei').slice(0, 160);
}

function pdfFileName(sourceName) {
  const stem = path.basename(sourceName).replace(/\.[^.]+$/, '') || 'Datei';
  return safeFileName(stem).slice(0, 156) + '.pdf';
}

function fingerprint(file) {
  return crypto.createHash('sha256')
    .update([normalizedFilePath(file.relativePath), normalizedFileName(file.name)].join('\0'))
    .digest('hex');
}

function sharePointFolderPath(value) {
  const url = new URL(value);
  let folderPath = url.searchParams.get('id') || url.searchParams.get('RootFolder') ||
    url.pathname.replace(/\/Forms\/AllItems\.aspx$/i, '');
  try {
    folderPath = decodeURIComponent(folderPath);
  } catch {}
  if (/^https?:\/\//i.test(folderPath)) {
    try { folderPath = new URL(folderPath).pathname; } catch {}
  }
  return folderPath
    .replace(/^\/:f:\/r(?=\/)/i, '')
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/\/$/, '');
}

function sharePointFolderIdentity(value) {
  const url = new URL(value);
  return url.origin.toLowerCase() + '|' + sharePointFolderPath(value).toLowerCase();
}

function sharePointFolderVisitKey(value, relativePath) {
  return normalizedFilePath(relativePath) + '|' + sharePointFolderIdentity(value);
}

function isSharePointFolderLink(candidate, reference) {
  try {
    const candidateUrl = new URL(candidate);
    const referenceUrl = new URL(reference);
    return candidateUrl.protocol === 'https:' && referenceUrl.protocol === 'https:' &&
      candidateUrl.hostname.toLowerCase() === referenceUrl.hostname.toLowerCase() &&
      candidateUrl.hostname.toLowerCase().endsWith('.sharepoint.com');
  } catch {
    return false;
  }
}

function relativeSharePointFolderPath(root, folder) {
  const rootPath = sharePointFolderPath(root);
  const folderPath = sharePointFolderPath(folder);
  if (!rootPath || !folderPath || folderPath.toLowerCase() === rootPath.toLowerCase()) return '';
  if (folderPath.toLowerCase().startsWith(rootPath.toLowerCase() + '/')) {
    return folderPath.slice(rootPath.length + 1);
  }
  return '';
}

async function scanSharePointFolder(monitor) {
  return withBrowserPage('worker', async (page) => {
    try {
    const folders = [{ url: monitor.sourceUrl, relativePath: '' }];
    const visitedFolders = new Set();
    const visitedFolderListings = new Set();
    const queuedFolders = new Set([sharePointFolderVisitKey(monitor.sourceUrl, '')]);
    const foundFiles = new Map();

    for (let folderIndex = 0; folderIndex < folders.length; folderIndex += 1) {
      const currentFolder = folders[folderIndex];
      const folderKey = sharePointFolderVisitKey(currentFolder.url, currentFolder.relativePath);
      if (visitedFolders.has(folderKey)) continue;
      visitedFolders.add(folderKey);

      await page.goto(currentFolder.url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      await page.waitForLoadState('networkidle', { timeout: 3_000 }).catch(() => {});
      await resumeSharePointMicrosoftSession(page, monitor);
      await page.locator('[role="row"], [data-automationid*="DetailsRow"]').first().waitFor({ timeout: 12_000 }).catch(() => {});
      await page.waitForTimeout(700);

      await resumeSharePointMicrosoftSession(page, monitor);
      if (isMicrosoftLogin(page.url())) {
        throw new Error('Die Microsoft-Anmeldung ist abgelaufen oder noch nicht erfolgt. Melde dich im Chromium-Browser an und starte die Pruefung erneut.');
      }

      const listing = await page.evaluate(() => {
        const filePattern = /\.[a-z0-9]{1,8}$/i;
        const sizePattern = /^\d+(?:[,.]\d+)?\s*(?:KB|MB|GB|B)$/i;
        const rowNodes = Array.from(document.querySelectorAll('[data-automationid*="DetailsRow"], [role="row"]'));
        const rows = Array.from(new Set(rowNodes));
        const files = [];
        const folders = [];

        for (const [rowIndex, row] of rows.entries()) {
          if (row.querySelector('[role="columnheader"]')) continue;
          const lines = String(row.innerText || '').split('\n').map((value) => value.trim()).filter(Boolean);
          const iconMarkers = Array.from(row.querySelectorAll('[data-icon-name], [data-automationid], [alt]'))
            .flatMap((element) => ['data-icon-name', 'data-automationid', 'alt']
              .map((attribute) => element.getAttribute(attribute) || ''));
          const rowMarkers = Array.from(row.attributes).map((attribute) => attribute.value || '');
          const accessibleLabels = Array.from(row.querySelectorAll('[aria-label], [title]'))
            .flatMap((element) => ['aria-label', 'title'].map((attribute) => element.getAttribute(attribute) || ''))
            .concat([row.getAttribute('aria-label') || '', row.getAttribute('title') || '']);
          const folderMarker = row.getAttribute('data-is-folder') === 'true' ||
            [...iconMarkers, ...rowMarkers].some((value) => /folder|ordner/i.test(value)) ||
            accessibleLabels.some((value) => /^(?:open\s+)?(?:folder|ordner)(?:\s+icon)?$/i.test(value.trim()));
          const links = Array.from(row.querySelectorAll('a[href]'));
          const fileNameCandidates = [
            ...links.flatMap((item) => [item.innerText, item.getAttribute('aria-label'), item.getAttribute('title')]),
            ...lines,
            ...accessibleLabels,
          ].map((value) => String(value || '').trim()).filter((value) => filePattern.test(value));
          const fileName = fileNameCandidates.find((value) => !/^sharepoint(?: \(\d+\))?\.[a-z0-9]{1,8}$/i.test(value)) || fileNameCandidates[0];
          const isFolderHref = (item) => /(?:\/:f:\/r\/|[?&](?:id|RootFolder)=)/i.test(item.getAttribute('href') || '');
          const explicitFolderLink = links.find((item) => isFolderHref(item)) || null;

          if (fileName && !folderMarker && !explicitFolderLink) {
            const anchor = links.find((item) => item.innerText.trim() === fileName || item.getAttribute('aria-label')?.trim() === fileName || item.getAttribute('title')?.trim() === fileName) ||
              links.find((item) => filePattern.test(item.innerText.trim()));
            const modified = lines.find((value) => /\b\d{1,2}[:.]\d{2}\b/.test(value) || /\b\d{1,2}\.\s*[A-Za-z\u00c4\u00d6\u00dc\u00e4\u00f6\u00fc]+\s*\d{4}\b/.test(value)) || '';
            const size = lines.find((value) => sizePattern.test(value)) || '';
            files.push({ name: fileName, href: anchor ? anchor.href : '', modified, size });
            continue;
          }

          const labelLink = explicitFolderLink || links.find((item) => {
            const label = String(item.innerText || item.getAttribute('aria-label') || '').trim();
            return label && !filePattern.test(label);
          });
          const folderLink = explicitFolderLink || (folderMarker ? labelLink : null);
          const plainFolderName = lines.find((value) => (folderMarker || explicitFolderLink || !filePattern.test(value)) && !sizePattern.test(value) &&
            !/\b\d{1,2}[:.]\d{2}\b/.test(value) && !/^(?:name|modified|modified by|geändert|geändert von)$/i.test(value));
          const folderCandidate = folderMarker || Boolean(explicitFolderLink) || (!fileName && Boolean(plainFolderName));
          if (!folderCandidate) continue;
          const folderLinkName = String(folderLink?.innerText || folderLink?.getAttribute('aria-label') || '').trim();
          const folderName = (explicitFolderLink && folderLinkName) || plainFolderName || folderLinkName || '';
          if (folderName) folders.push({ name: folderName, href: folderLink?.href || '', rowIndex });
        }

        if (!files.length) {
          for (const row of rows) {
            for (const anchor of Array.from(row.querySelectorAll('a[href]'))) {
              const candidates = [anchor.innerText, anchor.getAttribute('aria-label'), anchor.getAttribute('title'), anchor.getAttribute('download')]
                .map((value) => String(value || '').trim()).filter((value) => filePattern.test(value));
              const name = candidates.find((value) => !/^sharepoint(?: \(\d+\))?\.[a-z0-9]{1,8}$/i.test(value)) || candidates[0];
              if (name) files.push({ name, href: anchor.href, modified: '', size: '' });
            }
          }
        }

        const uniqueFiles = new Map();
        for (const file of files) {
          const identity = String(file.name || '').normalize('NFC').trim().toLocaleLowerCase('en-US');
          if (!uniqueFiles.has(identity)) uniqueFiles.set(identity, file);
        }
        const uniqueFolders = new Map();
        for (const folder of folders) uniqueFolders.set([folder.name, folder.href].join('\0'), folder);
        return {
          files: Array.from(uniqueFiles.values()),
          folders: Array.from(uniqueFolders.values()),
          text: (document.body?.innerText || '').slice(0, 5000),
          hasFolderList: Boolean(document.querySelector('[role="grid"], [role="treegrid"], [data-automationid*="DetailsList"], [data-automationid*="DetailsRow"]')),
        };
      });

      if (listing.files.length === 0 && listing.folders.length === 0 && !listing.hasFolderList &&
          !/folder is empty|ordner ist leer|no items|keine dateien|keine elemente/i.test(listing.text)) {
        if (currentFolder.relativePath) {
          logEvent('warn', 'Möglicher SharePoint-Unterordner hat keine erkennbare Dateiliste: ' + safeFileName(currentFolder.relativePath), { monitor: monitor.label });
          continue;
        }
        throw new Error('Die SharePoint-Dateiliste konnte nicht erkannt werden. Oeffne den Teams-Dateiordner in SharePoint und kopiere die URL dieses Ordners.');
      }

      const listingSignature = crypto.createHash('sha256').update(JSON.stringify({
        files: listing.files.map((file) => [file.name, file.href]).sort(),
        folders: listing.folders.map((folder) => [folder.name, folder.href]).sort(),
      })).digest('hex');
      const listingVisitKey = sharePointFolderIdentity(page.url()) + '|' + listingSignature;
      if (visitedFolderListings.has(listingVisitKey)) {
        logEvent('warn', 'SharePoint zeigte dieselbe Ordnerliste erneut; doppelter Pfad wird übersprungen: ' + safeFileName(currentFolder.relativePath || monitor.label), { monitor: monitor.label });
        continue;
      }
      visitedFolderListings.add(listingVisitKey);

      const actualFolderUrl = page.url();
      const relativePath = currentFolder.relativePath || relativeSharePointFolderPath(monitor.sourceUrl, actualFolderUrl);
      for (const file of listing.files) {
        const result = {
          name: file.name,
          modified: file.modified,
          size: file.size,
          href: file.href,
          folderUrl: actualFolderUrl,
          relativePath,
        };
        result.key = fingerprint(result);
        foundFiles.set(result.key, result);
      }

      for (const child of listing.folders) {
        let childUrl = '';
        const parentUrl = page.url();
        const row = page.locator('[data-automationid*="DetailsRow"], [role="row"]').nth(child.rowIndex);
        await row.dblclick({ timeout: 5_000 }).catch(() => {});
        await page.waitForURL((url) => url.toString() !== parentUrl, { timeout: 4_000 }).catch(() => {});
        const clickedUrl = page.url();
        if (clickedUrl !== parentUrl && isSharePointFolderLink(clickedUrl, parentUrl)) childUrl = clickedUrl;
        if (clickedUrl !== parentUrl) {
          await page.goto(parentUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
          await page.waitForLoadState('networkidle', { timeout: 3_000 }).catch(() => {});
          await page.locator('[role="row"], [data-automationid*="DetailsRow"]').first().waitFor({ timeout: 12_000 }).catch(() => {});
        }
        if (!childUrl && child.href) {
          try {
            const candidate = new URL(child.href, actualFolderUrl).toString();
            if (candidate !== actualFolderUrl && isSharePointFolderLink(candidate, currentFolder.url)) childUrl = candidate;
          } catch {}
        }

        if (!childUrl) {
          logEvent('warn', 'SharePoint-Unterordner konnte nicht geöffnet werden: ' + safeFileName(child.name), { monitor: monitor.label });
          continue;
        }
        const childRelativePath = [relativePath, child.name].filter(Boolean).join('/');
        const childKey = sharePointFolderVisitKey(childUrl, childRelativePath);
        if (queuedFolders.has(childKey)) continue;
        queuedFolders.add(childKey);
        folders.push({ url: childUrl, relativePath: childRelativePath });
      }
    }

      monitor.foldersScanned = visitedFolders.size;
      monitor.filesScanned = foundFiles.size;
      logEvent('info', 'SharePoint-Prüfung: ' + visitedFolders.size + ' Ordner, ' + foundFiles.size + ' Datei(en) einschließlich Unterordner gefunden.', { monitor: monitor.label });
      return Array.from(foundFiles.values());
    } catch (error) {
      throw error;
    }
  });
}

function downloadNameKey(value) {
  return path.basename(String(value || '')).normalize('NFC').trim().toLocaleLowerCase('en-US');
}

function isGenericSharePointName(value) {
  return /^sharepoint(?: \(\d+\))?(?:\.[a-z0-9]{1,8})?$/i.test(path.basename(String(value || '').trim()));
}

function waitForCdpDownload(session, expectedFilename, signal) {
  const expected = downloadNameKey(expectedFilename);
  const expectedIsGeneric = isGenericSharePointName(expectedFilename);
  return new Promise((resolve, reject) => {
    let guid = null;
    let timer;
    const finish = (callback, value) => {
      clearTimeout(timer);
      session.off('Browser.downloadWillBegin', onBegin);
      session.off('Browser.downloadProgress', onProgress);
      signal?.removeEventListener('abort', onAbort);
      callback(value);
    };
    const onBegin = (event) => {
      const suggested = downloadNameKey(event.suggestedFilename);
      const genericSharePointName = /^sharepoint(?: \(\d+\))?(?:\.[a-z0-9]{1,8})?$/i.test(suggested);
      const namedSharePointDownload = expectedIsGeneric && /\.[a-z0-9]{1,8}$/i.test(suggested);
      if (!guid && (suggested === expected || genericSharePointName || namedSharePointDownload)) guid = event.guid;
    };
    const onProgress = (event) => {
      if (!guid || event.guid !== guid) return;
      if (event.state === 'completed') finish(resolve, event);
      else if (event.state === 'canceled') finish(reject, new Error('Chromium hat den SharePoint-Download abgebrochen.'));
    };
    const onAbort = () => finish(reject, signal.reason || new Error('Chromium-Download wurde abgebrochen.'));
    session.on('Browser.downloadWillBegin', onBegin);
    session.on('Browser.downloadProgress', onProgress);
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => finish(reject, new Error('Chromium hat den SharePoint-Download nicht als abgeschlossen gemeldet.')), 120_000);
  });
}

async function waitForDownloadedFile(download) {
  if (!/^[a-zA-Z0-9-]{16,100}$/.test(download.guid || '')) throw new Error('Chromium hat eine ungültige Download-ID geliefert.');
  const downloadRoot = path.resolve(DOWNLOAD_DIR);
  const candidates = [download.filePath, path.join(downloadRoot, download.guid)]
    .filter(Boolean)
    .map((candidate) => path.resolve(candidate))
    .filter((candidate, index, all) => candidate.startsWith(downloadRoot + path.sep) && all.indexOf(candidate) === index);
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    for (const filename of candidates) {
      const stat = await fs.stat(filename).catch(() => null);
      if (stat?.isFile() && stat.size > 0) return filename;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('Chromium meldet den Download als fertig, aber die Datei fehlt im gemeinsamen Downloadvolume.');
}

async function downloadSharePointFile(monitor, item) {
  return withBrowserPage('worker', async (page, connected) => {
    let downloadSession;
    let downloadTempPath;
    let stagingDir;
    let cdpDownload;
    let movedSuccessfully = false;
    try {
      const sourceFolderUrl = item.folderUrl || monitor.sourceUrl;
      if (page.url() !== sourceFolderUrl) {
        await page.goto(sourceFolderUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      }
      await page.waitForLoadState('networkidle', { timeout: 12_000 }).catch(() => {});
      await resumeSharePointMicrosoftSession(page, monitor);
      if (isMicrosoftLogin(page.url())) {
        throw new Error('Die Microsoft-Anmeldung ist abgelaufen. Melde dich im Chromium-Browser erneut an.');
      }
      const row = page.getByRole('row').filter({ hasText: item.sourceName || item.name }).first();
      await row.waitFor({ state: 'visible', timeout: 20_000 });
      await row.hover();
      const menuButton = row.locator('button[aria-label*="more options" i], button[aria-label*="weitere optionen" i], button[aria-label*="weitere aktionen" i]').first();
      if (await menuButton.count()) {
        await menuButton.click();
      } else {
        await row.press('Shift+F10').catch(() => {});
      }
      const downloadAction = page.getByRole('menuitem', { name: /download|herunterladen/i }).first();
      await downloadAction.waitFor({ state: 'visible', timeout: 10_000 });
      downloadSession = await connected.browser.newBrowserCDPSession();
      await downloadSession.send('Browser.setDownloadBehavior', {
        behavior: 'allowAndName',
        downloadPath: DOWNLOAD_DIR,
        eventsEnabled: true,
      });
      const downloadAbort = new AbortController();
      const cdpDownloadPromise = waitForCdpDownload(downloadSession, item.name, downloadAbort.signal);
      let download;
      try {
        [download, cdpDownload] = await Promise.all([
          page.waitForEvent('download', { timeout: 90_000 }),
          cdpDownloadPromise,
          downloadAction.click(),
        ]);
      } catch (error) {
        downloadAbort.abort(error);
        throw error;
      }
      const failure = await download.failure();
      if (failure) throw new Error('SharePoint-Download fehlgeschlagen: ' + failure);
      const suggestedName = String(download.suggestedFilename() || '').trim();
      if (isGenericSharePointName(item.name) && suggestedName && !isGenericSharePointName(suggestedName)) {
        item.uploadName = safeFileName(suggestedName);
        logEvent('info', 'Originaldateiname aus dem Download übernommen: ' + item.uploadName, { monitor: monitor.label });
      }
      downloadTempPath = await waitForDownloadedFile(cdpDownload);
      stagingDir = await fs.mkdtemp(path.join(DOWNLOAD_DIR, 'schulsync-source-'));
      const filePath = path.join(stagingDir, safeFileName(item.uploadName || item.name));
      await fs.rename(downloadTempPath, filePath);
      downloadTempPath = null;
      const stat = await fs.stat(filePath);
      if (!stat.size) throw new Error('Der SharePoint-Download ist leer.');
      if (stat.size > MAX_FILE_BYTES) {
        throw new Error('Datei überschreitet das Limit von ' + Math.round(MAX_FILE_BYTES / 1024 / 1024) + ' MB.');
      }
      movedSuccessfully = true;
      return filePath;
    } finally {
      await downloadSession?.detach().catch(() => {});
      if (downloadTempPath) await fs.rm(downloadTempPath, { force: true }).catch(() => {});
      if (!movedSuccessfully && stagingDir) await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      if (!movedSuccessfully && cdpDownload) await fs.rm(path.join(DOWNLOAD_DIR, cdpDownload.guid), { force: true }).catch(() => {});
    }
  });
}

async function convertToPdf(filename, sourcePath) {
  const extension = path.extname(filename).toLowerCase();
  if (extension === '.pdf') return { path: sourcePath, cleanup: async () => {} };
  if (!supportedExtensions.has(extension)) {
    throw Object.assign(new Error('Dateityp ' + (extension || '(ohne Endung)') + ' wird nicht nach PDF umgewandelt.'), { permanent: true });
  }

  const temporaryDir = await fs.mkdtemp(path.join(os.tmpdir(), 'schulsync-'));
  const input = path.join(temporaryDir, 'source' + extension);
  let uploadPath;
  try {
    await fs.copyFile(sourcePath, input);
    await new Promise((resolve, reject) => {
      const profile = 'file://' + path.join(temporaryDir, 'lo-profile');
      const child = spawn('libreoffice', ['--headless', '-env:UserInstallation=' + profile, '--convert-to', 'pdf', '--outdir', temporaryDir, input], { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill('SIGKILL');
        reject(new Error('PDF-Umwandlung dauerte zu lange (Zeitlimit 90 Sekunden).'));
      }, 90_000);
      child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-1200); });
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
        else reject(new Error('LibreOffice-Umwandlung fehlgeschlagen' + (stderr ? ': ' + stderr.trim() : '.')));
      });
    });
    const convertedPath = path.join(temporaryDir, 'source.pdf');
    const stat = await fs.stat(convertedPath);
    if (stat.size > MAX_FILE_BYTES) throw new Error('Das erzeugte PDF überschreitet das Limit von ' + Math.round(MAX_FILE_BYTES / 1024 / 1024) + ' MB.');
    uploadPath = path.join(DOWNLOAD_DIR, 'schulsync-upload-' + crypto.randomUUID() + '.pdf');
    await fs.copyFile(convertedPath, uploadPath);
    return {
      path: uploadPath,
      cleanup: async () => {
        await fs.rm(temporaryDir, { recursive: true, force: true }).catch(() => {});
        await fs.rm(uploadPath, { force: true }).catch(() => {});
      },
    };
  } catch (error) {
    await fs.rm(temporaryDir, { recursive: true, force: true }).catch(() => {});
    if (uploadPath) await fs.rm(uploadPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function driveListing(page) {
  const listings = page.locator('[role="grid"], [role="treegrid"]');
  return await listings.count() ? listings.last() : page;
}

async function findVisibleDriveItem(page, name) {
  const listing = await driveListing(page);
  const matches = listing.getByText(name, { exact: true });
  const count = await matches.count();
  for (let index = 0; index < count; index += 1) {
    const item = matches.nth(index);
    if (await item.isVisible().catch(() => false)) return item;
  }
  return null;
}

async function waitForDriveItem(page, name, timeout = 30_000) {
  const listing = await driveListing(page);
  const item = listing.getByText(name, { exact: true }).first();
  await item.waitFor({ state: 'visible', timeout });
  return item;
}

async function waitForDriveUploadNotice(page, timeout = 120_000) {
  const notices = page.getByText(/upload complete|uploaded|hochgeladen|upload abgeschlossen/i);
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const count = await notices.count();
    for (let index = 0; index < count; index += 1) {
      if (await notices.nth(index).isVisible().catch(() => false)) return;
    }
    await page.waitForTimeout(500);
  }
  throw new Error('Google Drive hat den Upload nicht als abgeschlossen bestätigt.');
}

async function waitForDriveReady(page) {
  const newButton = page.getByRole('button', { name: /^(?:\+ ?)?(?:new|neu|create new|neu erstellen)$/i }).first();
  await newButton.waitFor({ state: 'visible', timeout: 45_000 });
}

async function enterDriveFolder(page, folderName) {
  const item = await waitForDriveItem(page, folderName);
  const previousUrl = page.url();
  await item.dblclick();
  await page.waitForFunction((url) => window.location.href !== url, previousUrl, { timeout: 20_000 });
  await waitForDriveReady(page);
}

async function createDriveFolder(page, folderName, monitor) {
  const newButton = page.getByRole('button', { name: /^(?:\+ ?)?(?:new|neu|create new|neu erstellen)$/i }).first();
  await newButton.click();
  const folderAction = page.getByRole('menuitem', { name: /new folder|neuer ordner/i }).first();
  await folderAction.waitFor({ state: 'visible', timeout: 10_000 });
  await folderAction.click();

  const dialog = page.getByRole('dialog').last();
  await dialog.waitFor({ state: 'visible', timeout: 10_000 });
  const nameInput = dialog.getByRole('textbox').first();
  await nameInput.fill(folderName);
  await dialog.getByRole('button', { name: /^(?:create|erstellen)$/i }).click();
  await dialog.waitFor({ state: 'hidden', timeout: 20_000 }).catch(() => {});
  logEvent('info', 'Google-Drive-Unterordner angelegt: ' + safeFileName(folderName), { monitor: monitor.label });
  await waitForDriveItem(page, folderName, 30_000);
}

async function ensureDrivePath(page, relativePath, monitor) {
  const folderParts = String(relativePath || '').split('/').filter(Boolean).map(safeFileName);
  for (const folderName of folderParts) {
    let folder = await findVisibleDriveItem(page, folderName);
    if (!folder) {
      await createDriveFolder(page, folderName, monitor);
      folder = await findVisibleDriveItem(page, folderName);
    }
    if (!folder) throw new Error('Google-Drive-Ordner ist nach dem Anlegen nicht sichtbar: ' + folderName);
    await enterDriveFolder(page, folderName);
  }
}

async function uploadFileToDrive(monitor, filename, filePath, relativePath = '') {
  return withBrowserPage('interactive', async (page) => {
    let uploadTempDir;
    try {
      const folderParts = String(relativePath || '').split('/').filter(Boolean).map(safeFileName);
      let baseDriveUrl = monitor.driveUrl;
      if (monitor.driveRootManaged) {
        const rootUrl = validateDriveUrl(state.driveRootUrl);
        if (!monitor.driveFolderUrl) {
          await page.goto(rootUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
          await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
          if (isGoogleLogin(page.url())) {
            throw new Error('Die Google-Anmeldung ist abgelaufen oder noch nicht erfolgt. Melde dich im Chromium-Browser an und starte die Prüfung erneut.');
          }
          await waitForDriveReady(page);
          const subjectFolderName = safeFileName(monitor.driveFolderName || monitor.label);
          await ensureDrivePath(page, subjectFolderName, monitor);
          monitor.driveFolderUrl = validateDriveUrl(page.url());
          await saveState();
          logEvent('info', 'Google-Drive-Fachordner gespeichert: ' + subjectFolderName, { monitor: monitor.label });
        }
        baseDriveUrl = monitor.driveFolderUrl;
      }
      const locationKey = JSON.stringify([baseDriveUrl, folderParts]);
      const alreadyAtDestination = drivePageLocation?.key === locationKey && page.url() === drivePageLocation.url;
      if (!alreadyAtDestination) {
        await page.goto(baseDriveUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
        await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
      }
      if (isGoogleLogin(page.url())) {
        throw new Error('Die Google-Anmeldung ist abgelaufen oder noch nicht erfolgt. Melde dich im Chromium-Browser an und starte die Prüfung erneut.');
      }
      await waitForDriveReady(page);
      if (!alreadyAtDestination) {
        await ensureDrivePath(page, relativePath, monitor);
        drivePageLocation = { key: locationKey, url: page.url() };
      }
      const newName = safeFileName(filename);
      if (await findVisibleDriveItem(page, newName)) {
        interactivePageNeedsAttention = false;
        return { duplicate: true, name: newName };
      }
      uploadTempDir = await fs.mkdtemp(path.join(DOWNLOAD_DIR, 'schulsync-upload-'));
      const stagedPath = path.join(uploadTempDir, newName);
      await fs.copyFile(filePath, stagedPath);
      const newButton = page.getByRole('button', { name: /^(?:\+ ?)?(?:new|neu|create new|neu erstellen)$/i }).first();
      await newButton.waitFor({ state: 'visible', timeout: 20_000 });
      await newButton.click();
      const uploadAction = page.getByRole('menuitem', { name: /file upload|datei(?:en)? hochladen/i }).first();
      await uploadAction.waitFor({ state: 'visible', timeout: 10_000 });
      const [chooser] = await Promise.all([
        page.waitForEvent('filechooser', { timeout: 15_000 }),
        uploadAction.click(),
      ]);
      await chooser.setFiles(stagedPath);
      logEvent('info', 'Datei an Google Drive übergeben; warte auf sichtbaren Upload: ' + safeFileName(newName), { monitor: monitor.label });
      await waitForDriveUploadNotice(page, 120_000);
      await waitForDriveItem(page, newName, 30_000);
      interactivePageNeedsAttention = false;
      return { duplicate: false, name: newName };
    } catch (error) {
      interactivePageNeedsAttention = true;
      throw error;
    } finally {
      if (uploadTempDir) await fs.rm(uploadTempDir, { recursive: true, force: true }).catch(() => {});
    }
  });
}

async function uploadPdfToDrive(monitor, filename, pdfPath, relativePath = '') {
  return uploadFileToDrive(monitor, pdfFileName(filename), pdfPath, relativePath);
}

async function processQueuedFile(monitor, item) {
  let sourcePath;
  let converted;
  let filename = item.uploadName || item.name;
  try {
    logEvent('info', 'Datei wird aus SharePoint geladen: ' + safeFileName(filename), { monitor: monitor.label });
    sourcePath = await downloadSharePointFile(monitor, item);
    filename = item.uploadName || item.name;
    logEvent('info', 'SharePoint-Download abgeschlossen: ' + safeFileName(filename), { monitor: monitor.label });
    converted = await convertToPdf(filename, sourcePath);
    logEvent('info', 'Google-Drive-Upload startet: ' + safeFileName(filename), { monitor: monitor.label });
    const result = await uploadPdfToDrive(monitor, filename, converted.path, item.relativePath || '');
    item.status = result.duplicate ? 'already-present' : 'uploaded';
    item.completedAt = new Date().toISOString();
    logEvent('info', result.duplicate
      ? 'Datei war bereits in Google Drive: ' + safeFileName(result.name)
      : 'PDF in Google Drive abgelegt: ' + safeFileName(result.name), { monitor: monitor.label });
  } finally {
    if (converted?.path !== sourcePath) await converted?.cleanup().catch(() => {});
    if (sourcePath) await fs.rm(path.dirname(sourcePath), { recursive: true, force: true }).catch(() => {});
  }
}

function enqueueNewFiles(monitor, files, queueType = 'new') {
  monitor.seen ||= {};
  monitor.pending ||= [];
  let added = 0;
  for (const file of files) {
    const previous = monitor.seen[file.key];
    if (previous && !(queueType === 'backfill' && previous.status === 'baseline')) continue;
    monitor.seen[file.key] = {
      ...previous,
      name: file.name,
      relativePath: file.relativePath || '',
      status: 'queued',
      queueType,
      discoveredAt: previous?.discoveredAt || new Date().toISOString(),
    };
    monitor.pending.push({
      key: file.key,
      name: file.name,
      modified: file.modified,
      size: file.size,
      folderUrl: file.folderUrl,
      relativePath: file.relativePath || '',
      queueType,
      attempts: 0,
      retryAt: null,
    });
    added += 1;
  }
  return added;
}

function markExistingFilesAsBaseline(monitor, files) {
  monitor.seen ||= {};
  const activeKeys = new Set((monitor.pending || []).map((item) => item.key));
  let added = 0;
  for (const file of files) {
    const previous = monitor.seen[file.key];
    if (activeKeys.has(file.key) || ['uploaded', 'already-present', 'unsupported'].includes(previous?.status)) continue;
    if (!previous || previous.status === 'queued') {
      monitor.seen[file.key] = {
        ...previous,
        name: file.name,
        relativePath: file.relativePath || '',
        status: 'baseline',
        discoveredAt: previous?.discoveredAt || monitor.startedAt,
      };
      added += 1;
    } else if (previous.status === 'baseline') {
      previous.relativePath = file.relativePath || '';
    }
  }
  monitor.existingFilesPolicyVersion = 1;
  return added;
}

async function syncMonitor(monitor) {
  try {
    const previousError = monitor.lastError;
    const files = await scanSharePointFolder(monitor);
    monitor.lastSyncAt = new Date().toISOString();
    monitor.seen ||= {};
    monitor.pending ||= [];
    reconcileLegacyFileKeys(monitor, files);
    if (monitor.existingFilesPolicyVersion !== 1) {
      const baselineCount = markExistingFilesAsBaseline(monitor, files);
      logEvent('info', 'Vorhandene Dateien werden übersprungen und können je Fach manuell importiert werden (' + baselineCount + ' neu erkannt).', { monitor: monitor.label });
    }
    for (const file of files) {
      const previous = monitor.seen[file.key];
      if (previous?.status === 'baseline') previous.relativePath = file.relativePath || '';
    }
    const newFiles = files.filter((file) => !monitor.seen[file.key]);
    const newFileCount = enqueueNewFiles(monitor, newFiles);
    if (newFileCount) logEvent('info', newFileCount + ' neue Datei(en) werden nach Google Drive übertragen.', { monitor: monitor.label });
    await saveState();
    if (previousError) logEvent('info', 'Ordnerprüfung wieder aktiv: ' + safeFileName(monitor.label), { monitor: monitor.label });
    monitor.lastError = null;

    for (let index = 0; index < monitor.pending.length;) {
      const item = monitor.pending[index];
      if (item.retryAt && Date.parse(item.retryAt) > Date.now()) {
        index += 1;
        continue;
      }
      try {
        await processQueuedFile(monitor, item);
        monitor.seen[item.key] = {
          name: item.name,
          relativePath: item.relativePath || '',
          status: item.status,
          completedAt: item.completedAt,
        };
        monitor.pending.splice(index, 1);
        await saveState();
      } catch (error) {
        item.attempts = (item.attempts || 0) + 1;
        item.lastError = publicError(error);
        if (error.permanent) {
          monitor.seen[item.key] = {
            name: item.name,
            relativePath: item.relativePath || '',
            status: 'unsupported',
            completedAt: new Date().toISOString(),
          };
          monitor.pending.splice(index, 1);
          logEvent('warn', 'Dateityp übersprungen: ' + safeFileName(item.name) + ' — ' + item.lastError, { monitor: monitor.label });
          continue;
        }
        const delay = Math.min(15 * 60_000, 30_000 * (2 ** Math.min(item.attempts - 1, 5)));
        item.retryAt = new Date(Date.now() + delay).toISOString();
        if (item.attempts === 1 || item.attempts % 10 === 0) {
          logEvent('warn', 'Erneuter Versuch für ' + safeFileName(item.name) + ': ' + item.lastError, { monitor: monitor.label });
        }
        index += 1;
      }
    }

    monitor.lastError = null;
  } catch (error) {
    const message = publicError(error);
    if (monitor.lastError !== message) {
      logEvent('error', 'Ordnerprüfung fehlgeschlagen für ' + safeFileName(monitor.label) + ': ' + message, { monitor: monitor.label });
    }
    monitor.lastError = message;
  }
  await saveState();
}

async function syncAll() {
  if (syncRunning || (!state.monitors.length && !taskcardApp?.hasWork())) return;
  syncRunning = true;
  try {
    for (const monitor of state.monitors) await syncMonitor(monitor);
    await taskcardApp?.syncAll();
  } finally {
    if (['teams', 'taskcards'].includes(preferredInteractiveTarget) && !interactivePageNeedsAttention) {
      try {
        await withBrowserPage('interactive', async (page) => {
          const host = pageHost(page);
          const expectedHosts = preferredInteractiveTarget === 'teams'
            ? host === 'teams.microsoft.com' || host.endsWith('.teams.microsoft.com')
            : host === 'taskcards.de' || host.endsWith('.taskcards.de');
          if (!expectedHosts) {
            await page.goto(preferredInteractiveUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
            drivePageLocation = null;
          }
        });
      } catch (error) {
        logEvent('warn', 'Der Teams-Tab konnte nach der Übertragung nicht wiederhergestellt werden: ' + publicError(error));
      }
    }
    syncRunning = false;
  }
}

function publicMonitor(monitor) {
  return {
    id: monitor.id,
    label: monitor.label,
    driveFolderUrl: monitor.driveFolderUrl || monitor.driveUrl || null,
    driveFolderManaged: Boolean(monitor.driveRootManaged),
    foldersScanned: monitor.foldersScanned || 0,
    startedAt: monitor.startedAt,
    lastSyncAt: monitor.lastSyncAt || null,
    pending: monitor.pending?.length || 0,
    baselineCount: Object.values(monitor.seen || {}).filter((item) => item?.status === 'baseline').length,
    lastError: monitor.lastError || null,
  };
}

async function api(req, res, pathname) {
  const apiPath = pathname.slice((BASE_PATH + '/api').length) || '/';
  if (req.method === 'GET' && apiPath === '/health') return sendJson(res, 200, { ok: true });
  if (req.method === 'GET' && apiPath === '/session') {
    return sendJson(res, 200, { authenticated: isAuthenticated(req), browserRemoteUrl: BROWSER_REMOTE_URL });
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
  if (req.method === 'GET' && apiPath === '/browser/status') {
    try {
      const connected = await getBrowser();
      return sendJson(res, 200, { connected: true, pageCount: connected.context.pages().length, remoteUrl: BROWSER_REMOTE_URL });
    } catch (error) {
      return sendJson(res, 200, { connected: false, remoteUrl: BROWSER_REMOTE_URL, error: publicError(error) });
    }
  }
  if (req.method === 'POST' && apiPath === '/browser/open') {
    const body = await readBody(req);
    await openBrowserPage(String(body.target || ''));
    return sendJson(res, 200, { ok: true });
  }
  if (req.method === 'GET' && apiPath === '/settings') {
    return sendJson(res, 200, { driveRootUrl: state.driveRootUrl || '' });
  }
  if (req.method === 'PUT' && apiPath === '/settings') {
    const body = await readBody(req);
    state.driveRootUrl = validateDriveUrl(body.driveRootUrl);
    await saveState();
    return sendJson(res, 200, { driveRootUrl: state.driveRootUrl });
  }
  if (req.method === 'GET' && apiPath === '/monitors') {
    return sendJson(res, 200, { monitors: state.monitors.map(publicMonitor) });
  }
  if (req.method === 'POST' && apiPath === '/monitors') {
    const body = await readBody(req);
    const sourceUrl = validateSharePointUrl(body.sourceUrl);
    if (!state.driveRootUrl) {
      return sendJson(res, 409, { error: 'Speichere zuerst einmalig den Google-Drive-Stammordner.' });
    }
    validateDriveUrl(state.driveRootUrl);
    const label = safeFileName(body.label || 'Schulordner');
    if (state.monitors.some((item) => item.sourceUrl === sourceUrl)) {
      return sendJson(res, 409, { error: 'Diese Ordnerverbindung wird bereits überwacht.' });
    }
    const monitor = {
      id: crypto.randomUUID(),
      label,
      sourceUrl,
      driveRootManaged: true,
      driveFolderName: label,
      driveFolderUrl: null,
      startedAt: new Date().toISOString(),
      recursiveBaselineInitialized: true,
      existingFilesPolicyVersion: 1,
      queuePolicyVersion: 1,
      pending: [],
      seen: {},
    };
    const currentFiles = await scanSharePointFolder(monitor);
    for (const file of currentFiles) {
      monitor.seen[file.key] = {
        name: file.name,
        relativePath: file.relativePath || '',
        status: 'baseline',
        discoveredAt: monitor.startedAt,
      };
    }
    monitor.lastSyncAt = new Date().toISOString();
    state.monitors.push(monitor);
    await saveState();
    logEvent('info', 'Ordner wird überwacht: ' + label + '. ' + currentFiles.length + ' vorhandene Datei(en) bleiben zunächst übersprungen; der Bestandsimport startet per Knopfdruck.', { monitor: label });
    return sendJson(res, 201, { monitor: publicMonitor(monitor), existingFiles: currentFiles.length });
  }
  const importExisting = apiPath.match(/^\/monitors\/([^/]+)\/import-existing$/);
  if (req.method === 'POST' && importExisting) {
    const id = decodeURIComponent(importExisting[1]);
    const monitor = state.monitors.find((item) => item.id === id);
    if (!monitor) return sendJson(res, 404, { error: 'Diese Ordnerüberwachung wurde nicht gefunden.' });
    const files = await scanSharePointFolder(monitor);
    if (monitor.existingFilesPolicyVersion !== 1) markExistingFilesAsBaseline(monitor, files);
    const activeKeys = new Set((monitor.pending || []).map((item) => item.key));
    const candidates = files.filter((file) => {
      if (activeKeys.has(file.key)) return false;
      const status = monitor.seen?.[file.key]?.status;
      return !['uploaded', 'already-present', 'unsupported', 'queued'].includes(status);
    });
    const queuedFiles = enqueueNewFiles(monitor, candidates, 'backfill');
    monitor.lastSyncAt = new Date().toISOString();
    await saveState();
    logEvent('info', queuedFiles
      ? 'Manueller Bestandsimport gestartet: ' + queuedFiles + ' Datei(en) für ' + safeFileName(monitor.label) + '.'
      : 'Keine noch nicht importierten Dateien für ' + safeFileName(monitor.label) + ' gefunden.', { monitor: monitor.label });
    if (queuedFiles) void syncAll();
    return sendJson(res, 202, { ok: true, queuedFiles, existingFiles: files.length, monitor: publicMonitor(monitor) });
  }
  const removeMonitor = apiPath.match(/^\/monitors\/([^/]+)$/);
  if (req.method === 'DELETE' && removeMonitor) {
    const id = decodeURIComponent(removeMonitor[1]);
    state.monitors = state.monitors.filter((monitor) => monitor.id !== id);
    await saveState();
    return sendJson(res, 200, { ok: true });
  }
  if (req.method === 'POST' && apiPath === '/sync') {
    if (!state.monitors.length) return sendJson(res, 409, { error: 'Füge zuerst einen Ordner hinzu.' });
    void syncAll();
    return sendJson(res, 202, { ok: true, started: true });
  }
  if (req.method === 'GET' && apiPath === '/logs') {
    return sendJson(res, 200, { logs: state.logs.slice(0, 50) });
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
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return sendText(res, 400, 'Ungültiger URL-Pfad.');
  }
  if (pathname === TASKCARD_BASE_PATH || pathname.startsWith(TASKCARD_BASE_PATH + '/')) {
    return taskcardApp.handle(req, res, pathname);
  }
  if (pathname === BASE_PATH && BASE_PATH) {
    res.writeHead(308, { Location: BASE_PATH + '/' });
    return res.end();
  }
  if (!pathname.startsWith(BASE_PATH + '/') && pathname !== BASE_PATH) return sendText(res, 404, 'Nicht gefunden.');
  if (pathname.startsWith(BASE_PATH + '/api/')) {
    try {
      return await api(req, res, pathname);
    } catch (error) {
      const status = error.statusCode || (error.message?.includes('nicht angemeldet') ? 401 : 500);
      return sendJson(res, status, { error: publicError(error) });
    }
  }
  if (pathname === BASE_PATH + '/' || pathname === BASE_PATH) {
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
  const relative = pathname.slice(BASE_PATH.length);
  if (assets.has(relative)) {
    const [filename, contentType] = assets.get(relative);
    const body = await fs.readFile(path.join(__dirname, filename));
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': body.length,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    return res.end(body);
  }
  return sendText(res, 404, 'Nicht gefunden.');
}

if (!process.env.APP_PASSWORD || process.env.APP_PASSWORD.length < 14) {
  console.error('APP_PASSWORD fehlt oder ist kürzer als 14 Zeichen. Bitte /root/schulsync/.env einrichten.');
  process.exit(1);
}

try {
  await loadState();
  taskcardApp = createTaskcardApp({
    dataDir: DATA_DIR,
    downloadDir: DOWNLOAD_DIR,
    sessionKey,
    publicBaseUrl: PUBLIC_BASE_URL,
    withBrowserPage,
    uploadFileToDrive,
    logEvent,
    triggerSync: () => { void syncAll(); },
    openBrowserPage,
  });
  await taskcardApp.load();
} catch (error) {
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
server.listen(PORT, HOST, () => console.log('SchulSync und TaskCard listening on ' + HOST + ':' + PORT + BASE_PATH + ' und ' + TASKCARD_BASE_PATH));

const syncTimer = setInterval(() => { void syncAll(); }, AUTO_SYNC_INTERVAL_MS);
syncTimer.unref();
setInterval(() => {
  const now = Date.now();
  for (const [key, attempts] of loginAttempts) if (attempts.resetAt < now) loginAttempts.delete(key);
}, 60_000).unref();

async function shutdown() {
  clearInterval(syncTimer);
  await saveState().catch(() => {});
  if (browser?.isConnected()) await browser.close().catch(() => {});
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
