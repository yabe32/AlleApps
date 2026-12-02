const $ = (id) => document.getElementById(id);
const API = '/taskcard/api';
let loggedIn = false;
let refreshTimer;

async function request(path, options = {}) {
  const response = await fetch(API + path, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Anfrage fehlgeschlagen.');
  return data;
}

function showNotice(message, kind = 'success') {
  const notice = $('toast');
  notice.textContent = message;
  notice.className = 'notice ' + kind;
  window.clearTimeout(showNotice.timer);
  showNotice.timer = window.setTimeout(() => notice.classList.add('hidden'), 6000);
}

function showFormError(id, message) {
  const element = $(id);
  element.textContent = message;
  element.classList.toggle('hidden', !message);
}

function setAuthenticated(value) {
  loggedIn = value;
  $('login-view').classList.toggle('hidden', value);
  $('app-view').classList.toggle('hidden', !value);
  $('logout').classList.toggle('hidden', !value);
  $('open-browser').classList.toggle('hidden', !value);
}

function formatTime(value) {
  if (!value) return 'Noch nicht geprüft';
  return 'Zuletzt geprüft: ' + new Date(value).toLocaleString('de-DE');
}

function renderBoards(boards) {
  const list = $('boards');
  list.replaceChildren();
  $('board-count').textContent = String(boards.length);
  $('boards-empty').classList.toggle('hidden', boards.length !== 0);
  for (const board of boards) {
    const row = document.createElement('article');
    row.className = 'board-card';
    const details = document.createElement('div');
    details.className = 'board-details';
    const title = document.createElement('h3');
    title.textContent = board.label;
    const link = document.createElement('a');
    link.href = board.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = 'TaskCard öffnen';
    const status = document.createElement('p');
    status.className = board.lastError ? 'board-status error-text' : 'board-status';
    status.textContent = board.lastError || (board.discovered + ' Dateien erkannt · ' + board.uploaded + ' hochgeladen · ' + formatTime(board.lastSyncAt));
    details.append(title, link, status);
    const actions = document.createElement('div');
    actions.className = 'board-actions';
    const openInBrowser = document.createElement('button');
    openInBrowser.className = 'quiet-button';
    openInBrowser.type = 'button';
    openInBrowser.textContent = 'Im Server-Chromium öffnen';
    openInBrowser.addEventListener('click', async () => {
      try {
        await request('/browser/open', { method: 'POST', body: JSON.stringify({ boardId: board.id }) });
        showNotice('„' + board.label + '“ wurde im Server-Chromium geöffnet.');
      } catch (error) { showNotice(error.message, 'error'); }
    });
    const remove = document.createElement('button');
    remove.className = 'link-button';
    remove.type = 'button';
    remove.textContent = 'Entfernen';
    remove.addEventListener('click', async () => {
      if (!window.confirm('TaskCard „' + board.label + '“ aus der Sammlung entfernen? Dateien in Google Drive bleiben erhalten.')) return;
      try {
        await request('/boards/' + encodeURIComponent(board.id), { method: 'DELETE' });
        await refreshData();
        showNotice('TaskCard-Link entfernt. Bereits hochgeladene Drive-Dateien bleiben erhalten.');
      } catch (error) { showNotice(error.message, 'error'); }
    });
    actions.append(openInBrowser, remove);
    row.append(details, actions);
    list.append(row);
  }
}

async function refreshData() {
  if (!loggedIn) return;
  try {
    const data = await request('/config');
    if (document.activeElement !== $('drive-url')) $('drive-url').value = data.driveRootUrl || '';
    renderBoards(data.boards || []);
    $('sync-now').disabled = Boolean(data.syncRunning);
    $('sync-now').textContent = data.syncRunning ? 'Synchronisierung läuft …' : 'Jetzt synchronisieren';
  } catch (error) {
    if (/anmelden/i.test(error.message)) {
      setAuthenticated(false);
      window.clearInterval(refreshTimer);
    } else showNotice(error.message, 'error');
  }
}

async function initialize() {
  try {
    const session = await request('/session');
    setAuthenticated(Boolean(session.authenticated));
    if (session.authenticated) {
      await refreshData();
      window.clearInterval(refreshTimer);
      refreshTimer = window.setInterval(refreshData, 15_000);
    }
  } catch (error) {
    setAuthenticated(false);
    showNotice(error.message, 'error');
  }
}

$('login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  showFormError('login-error', '');
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    await request('/login', { method: 'POST', body: JSON.stringify({ password: $('password').value }) });
    $('password').value = '';
    setAuthenticated(true);
    await refreshData();
    refreshTimer = window.setInterval(refreshData, 15_000);
  } catch (error) { showFormError('login-error', error.message); }
  finally { button.disabled = false; }
});

$('drive-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  showFormError('drive-error', '');
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    await request('/config', { method: 'PUT', body: JSON.stringify({ driveRootUrl: $('drive-url').value.trim() }) });
    await refreshData();
    showNotice('Google-Drive-Zielordner gespeichert.');
  } catch (error) { showFormError('drive-error', error.message); }
  finally { button.disabled = false; }
});

$('board-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  showFormError('board-error', '');
  const button = $('add-board');
  button.disabled = true;
  try {
    const result = await request('/boards', {
      method: 'POST',
      body: JSON.stringify({ label: $('board-label').value.trim(), url: $('board-url').value.trim() }),
    });
    $('board-form').reset();
    await refreshData();
    showNotice('„' + result.board.label + '“ gespeichert. Die automatische Synchronisierung startet.');
  } catch (error) { showFormError('board-error', error.message); }
  finally { button.disabled = false; }
});

$('sync-now').addEventListener('click', async () => {
  try {
    await request('/sync', { method: 'POST', body: '{}' });
    await refreshData();
    showNotice('Synchronisierung gestartet.');
  } catch (error) { showNotice(error.message, 'error'); }
});

$('open-browser').addEventListener('click', async () => {
  try {
    await request('/browser/open', { method: 'POST', body: '{}' });
    showNotice('TaskCards wurde im Server-Chromium geöffnet.');
  } catch (error) { showNotice(error.message, 'error'); }
});

$('logout').addEventListener('click', async () => {
  try { await request('/logout', { method: 'POST', body: '{}' }); }
  catch {}
  window.clearInterval(refreshTimer);
  setAuthenticated(false);
});

void initialize();
