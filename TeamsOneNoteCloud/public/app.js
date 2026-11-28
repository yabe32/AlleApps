const BASE = '/schulsync';
const $ = (id) => document.getElementById(id);
const loginView = $('login-view');
const appView = $('app-view');

async function request(path, options = {}) {
  const response = await fetch(BASE + '/api' + path, {
    credentials: 'same-origin',
    ...options,
    headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(options.headers || {}) },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || 'HTTP ' + response.status);
  return body;
}

function showNotice(message, kind = 'info') {
  const toast = $('toast');
  toast.textContent = message;
  toast.className = 'notice ' + kind;
  window.clearTimeout(showNotice.timeout);
  showNotice.timeout = window.setTimeout(() => toast.classList.add('hidden'), 8000);
}

function setBrowserStatus(data) {
  const status = $('browser-status');
  const remoteUrl = data.remoteUrl || 'https://browseer.duckdns.org';
  $('browser-link').href = remoteUrl;
  $('open-browser').href = remoteUrl;
  status.textContent = data.connected
    ? 'Chromium verbunden · ' + data.pageCount + ' Tab(s)'
    : 'Chromium nicht erreichbar';
  status.classList.toggle('online', Boolean(data.connected));
  status.classList.toggle('offline', !data.connected);
  if (data.error) status.title = data.error;
  else status.removeAttribute('title');
  for (const button of [$('open-teams'), $('open-drive'), $('add-monitor'), $('sync-button')]) {
    button.disabled = !data.connected;
  }
}

function renderMonitors(monitors) {
  const list = $('monitors-list');
  list.replaceChildren();
  $('monitor-count').textContent = String(monitors.length);
  $('monitors-empty').classList.toggle('hidden', monitors.length > 0);
  for (const monitor of monitors) {
    const row = document.createElement('article');
    row.className = 'monitor-row';
    const copy = document.createElement('div');
    copy.className = 'monitor-copy';
    const title = document.createElement('strong');
    title.textContent = monitor.label;
    const status = document.createElement('span');
    if (monitor.lastError) {
      status.textContent = 'Fehler: ' + monitor.lastError;
      status.classList.add('error-text');
    } else if (monitor.pending) {
      status.textContent = monitor.pending + ' Datei(en) warten auf Übertragung';
    } else if (monitor.lastSyncAt) {
      status.textContent = 'Zuletzt geprüft: ' + new Date(monitor.lastSyncAt).toLocaleString('de-DE');
    } else {
      status.textContent = 'Wird überwacht';
    }
    copy.append(title, status);
    const remove = document.createElement('button');
    remove.className = 'link-button';
    remove.type = 'button';
    remove.textContent = 'Entfernen';
    remove.addEventListener('click', async () => {
      if (!window.confirm('Überwachung für „' + monitor.label + '“ entfernen? Bereits in Drive gespeicherte PDFs bleiben erhalten.')) return;
      try {
        await request('/monitors/' + encodeURIComponent(monitor.id), { method: 'DELETE' });
        await refreshData();
        showNotice('Ordnerüberwachung entfernt.', 'success');
      } catch (error) {
        showNotice(error.message, 'error');
      }
    });
    row.append(copy, remove);
    list.append(row);
  }
}

function renderLogs(logs) {
  const list = $('logs-list');
  list.replaceChildren();
  if (!logs.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'Noch keine Aktivitäten.';
    list.append(empty);
    return;
  }
  for (const entry of logs) {
    const row = document.createElement('article');
    row.className = 'log-row ' + (entry.level || 'info');
    const dot = document.createElement('span');
    dot.className = 'log-dot';
    const body = document.createElement('div');
    const message = document.createElement('p');
    message.textContent = entry.message;
    const time = document.createElement('time');
    time.dateTime = entry.at;
    time.textContent = new Date(entry.at).toLocaleString('de-DE');
    body.append(message, time);
    row.append(dot, body);
    list.append(row);
  }
}

async function refreshData() {
  try {
    const [monitorResult, logResult, browserResult] = await Promise.all([
      request('/monitors'),
      request('/logs'),
      request('/browser/status'),
    ]);
    renderMonitors(monitorResult.monitors || []);
    renderLogs(logResult.logs || []);
    setBrowserStatus(browserResult);
  } catch (error) {
    showNotice(error.message, 'error');
  }
}

async function refresh() {
  try {
    const session = await request('/session');
    loginView.classList.toggle('hidden', session.authenticated);
    appView.classList.toggle('hidden', !session.authenticated);
    $('logout-button').classList.toggle('hidden', !session.authenticated);
    $('browser-link').classList.toggle('hidden', !session.authenticated);
    if (!session.authenticated) return;
    if (session.browserRemoteUrl) {
      $('browser-link').href = session.browserRemoteUrl;
      $('open-browser').href = session.browserRemoteUrl;
    }
    await refreshData();
  } catch {
    loginView.classList.remove('hidden');
    appView.classList.add('hidden');
  }
}

$('login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const errorBox = $('login-error');
  errorBox.classList.add('hidden');
  try {
    await request('/login', { method: 'POST', body: JSON.stringify({ password: $('password').value }) });
    $('password').value = '';
    await refresh();
  } catch (error) {
    errorBox.textContent = error.message;
    errorBox.classList.remove('hidden');
  }
});

$('logout-button').addEventListener('click', async () => {
  await request('/logout', { method: 'POST', body: '{}' }).catch(() => {});
  await refresh();
});

for (const [id, target] of [['open-teams', 'teams'], ['open-drive', 'drive']]) {
  $(id).addEventListener('click', async () => {
    const button = $(id);
    button.disabled = true;
    try {
      await request('/browser/open', { method: 'POST', body: JSON.stringify({ target }) });
      showNotice((target === 'teams' ? 'Teams' : 'Google Drive') + ' wurde in Chromium geöffnet. Melde dich dort an, falls nötig.', 'success');
      await refreshData();
    } catch (error) {
      showNotice(error.message, 'error');
    } finally {
      button.disabled = false;
    }
  });
}

$('monitor-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const errorBox = $('form-error');
  errorBox.classList.add('hidden');
  const button = $('add-monitor');
  button.disabled = true;
  button.textContent = 'Ordner wird geprüft …';
  try {
    const result = await request('/monitors', {
      method: 'POST',
      body: JSON.stringify({
        label: $('monitor-label').value,
        sourceUrl: $('source-url').value,
        driveUrl: $('drive-url').value,
      }),
    });
    $('monitor-form').reset();
    await refreshData();
    showNotice('Ordner hinzugefügt. ' + result.existingFiles + ' vorhandene Datei(en) werden nach Google Drive importiert; danach folgen neue Dateien automatisch.', 'success');
  } catch (error) {
    errorBox.textContent = error.message;
    errorBox.classList.remove('hidden');
  } finally {
    button.textContent = 'Ordner hinzufügen';
    button.disabled = false;
  }
});

$('sync-button').addEventListener('click', async () => {
  const button = $('sync-button');
  button.disabled = true;
  try {
    await request('/sync', { method: 'POST', body: '{}' });
    showNotice('Ordnerprüfung gestartet. Der Status aktualisiert sich automatisch.', 'success');
    window.setTimeout(refreshData, 1200);
  } catch (error) {
    showNotice(error.message, 'error');
  } finally {
    button.disabled = false;
  }
});

void refresh();
window.setInterval(() => {
  if (!appView.classList.contains('hidden')) void refreshData();
}, 15_000);
