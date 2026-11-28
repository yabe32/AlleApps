const BASE = '/schulsync';
const $ = (id) => document.getElementById(id);
const loginView = $('login-view');
const appView = $('app-view');
let connections = { microsoft: { connected: false }, google: { connected: false } };
let teams = [];
let channels = [];

async function request(path, options = {}) {
  const response = await fetch(`${BASE}/api${path}`, {
    credentials: 'same-origin',
    ...options,
    headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(options.headers || {}) },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
  return body;
}

function showNotice(message, kind = 'info') {
  const toast = $('toast');
  toast.textContent = message;
  toast.className = `notice ${kind}`;
  window.clearTimeout(showNotice.timeout);
  showNotice.timeout = window.setTimeout(() => toast.classList.add('hidden'), 6500);
}

function showTeamError(message) {
  const element = $('team-error');
  element.textContent = message;
  element.classList.toggle('hidden', !message);
}

function option(label, value = '') {
  const element = document.createElement('option');
  element.textContent = label;
  element.value = value;
  return element;
}

async function loadTeams() {
  showTeamError('');
  $('load-teams').disabled = true;
  $('load-teams').textContent = 'Lädt …';
  try {
    const result = await request('/teams');
    teams = result.teams || [];
    const select = $('team-select');
    select.replaceChildren(option('Team auswählen'));
    for (const team of teams) select.add(option(team.displayName || 'Unbenanntes Team', team.id));
    if (!teams.length) showTeamError('Für dieses Konto wurden keine Teams gefunden.');
  } catch (error) {
    showTeamError(error.message);
  } finally {
    $('load-teams').disabled = false;
    $('load-teams').textContent = 'Teams laden';
  }
}

async function loadChannels(teamId) {
  const select = $('channel-select');
  select.replaceChildren(option('Kanäle werden geladen …'));
  select.disabled = true;
  $('add-monitor').disabled = true;
  channels = [];
  showTeamError('');
  if (!teamId) {
    select.replaceChildren(option('Erst ein Team auswählen'));
    return;
  }
  try {
    const result = await request(`/teams/${encodeURIComponent(teamId)}/channels`);
    channels = result.channels || [];
    select.replaceChildren(option(channels.length ? 'Kanal auswählen' : 'Keine Kanäle gefunden'));
    for (const channel of channels) {
      const suffix = channel.membershipType && channel.membershipType !== 'standard' ? ` · ${channel.membershipType}` : '';
      select.add(option(`${channel.displayName || 'Unbenannter Kanal'}${suffix}`, channel.id));
    }
    select.disabled = channels.length === 0;
  } catch (error) {
    select.replaceChildren(option('Kanäle konnten nicht geladen werden'));
    showTeamError(error.message);
  }
}

function setConnectionStatus(provider, data) {
  const connected = Boolean(data?.connected);
  const name = data?.name ? `Verbunden: ${data.name}` : connected ? 'Verbunden' : 'Nicht verbunden';
  $(`${provider}-status`).textContent = name;
  $(`${provider}-connect`).classList.toggle('hidden', connected);
  $(`${provider}-disconnect`).classList.toggle('hidden', !connected);
  if (provider === 'microsoft') {
    $('load-teams').disabled = !connected;
    $('notebooks-button').disabled = !connected;
    $('watch-section').classList.toggle('muted-section', !connected);
  }
  if (provider === 'google') $('add-monitor').disabled = !connected || !$('channel-select').value;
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
    title.textContent = `${monitor.teamName} / ${monitor.channelName}`;
    const status = document.createElement('span');
    status.textContent = monitor.lastError ? `Fehler: ${monitor.lastError}` : monitor.pending ? `${monitor.pending} Datei(en) ausstehend` : monitor.lastSyncAt ? `Zuletzt geprüft: ${new Date(monitor.lastSyncAt).toLocaleString('de-DE')}` : 'Wird überwacht';
    if (monitor.lastError) status.classList.add('error-text');
    copy.append(title, status);
    const remove = document.createElement('button');
    remove.className = 'link-button';
    remove.type = 'button';
    remove.textContent = 'Entfernen';
    remove.addEventListener('click', async () => {
      if (!window.confirm(`Überwachung für ${monitor.teamName} / ${monitor.channelName} entfernen? Bereits hochgeladene PDFs bleiben in Google Drive.`)) return;
      try { await request(`/monitors/${encodeURIComponent(monitor.id)}`, { method: 'DELETE' }); await refreshData(); }
      catch (error) { showNotice(error.message, 'error'); }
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
    row.className = `log-row ${entry.level || 'info'}`;
    const dot = document.createElement('span');
    dot.className = 'log-dot';
    const body = document.createElement('div');
    const message = document.createElement('p');
    message.textContent = entry.message;
    const time = document.createElement('time');
    time.dateTime = entry.at;
    time.textContent = new Date(entry.at).toLocaleString('de-DE');
    body.append(message, time);
    if (entry.googleUrl) {
      const link = document.createElement('a');
      link.href = entry.googleUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = 'In Google Drive öffnen';
      body.append(link);
    }
    row.append(dot, body);
    list.append(row);
  }
}

async function refreshData() {
  try {
    const [monitorResult, logResult] = await Promise.all([request('/monitors'), request('/logs')]);
    renderMonitors(monitorResult.monitors || []);
    renderLogs(logResult.logs || []);
  } catch (error) { showNotice(error.message, 'error'); }
}

async function refresh() {
  try {
    const session = await request('/session');
    loginView.classList.toggle('hidden', session.authenticated);
    appView.classList.toggle('hidden', !session.authenticated);
    $('logout-button').classList.toggle('hidden', !session.authenticated);
    if (!session.authenticated) return;
    connections = session.connections || connections;
    setConnectionStatus('microsoft', connections.microsoft);
    setConnectionStatus('google', connections.google);
    await refreshData();
    if (new URLSearchParams(location.search).has('connected')) {
      const provider = new URLSearchParams(location.search).get('connected');
      showNotice(`${provider === 'microsoft' ? 'Microsoft' : 'Google'}-Konto wurde verbunden.`, 'success');
      history.replaceState(null, '', `${BASE}/`);
    }
    const oauthError = new URLSearchParams(location.search).get('oauth');
    if (oauthError) {
      showNotice(oauthError === 'denied' ? 'Die OAuth-Freigabe wurde abgebrochen. Prüfe die Berechtigungen und Tenant-Einstellungen.' : 'Die OAuth-Verbindung ist fehlgeschlagen. Details stehen im Serverprotokoll.', 'error');
      history.replaceState(null, '', `${BASE}/`);
    }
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

$('microsoft-connect').addEventListener('click', () => { location.href = `${BASE}/oauth/microsoft/start`; });
$('google-connect').addEventListener('click', () => { location.href = `${BASE}/oauth/google/start`; });

for (const provider of ['microsoft', 'google']) {
  $(`${provider}-disconnect`).addEventListener('click', async () => {
    const label = provider === 'microsoft' ? 'Microsoft' : 'Google';
    if (!window.confirm(`${label}-Konto trennen?`)) return;
    try {
      await request(`/connections/${provider}`, { method: 'DELETE' });
      if (provider === 'microsoft') $('notebooks-list').classList.add('hidden');
      await refresh();
    } catch (error) { showNotice(error.message, 'error'); }
  });
}

$('load-teams').addEventListener('click', loadTeams);
$('team-select').addEventListener('change', (event) => loadChannels(event.target.value));
$('channel-select').addEventListener('change', (event) => { $('add-monitor').disabled = !event.target.value || !connections.google.connected; });
$('add-monitor').addEventListener('click', async () => {
  const team = teams.find((entry) => entry.id === $('team-select').value);
  const channel = channels.find((entry) => entry.id === $('channel-select').value);
  if (!team || !channel) return;
  if (!connections.google.connected) {
    showTeamError('Verbinde zuerst Google Drive.');
    return;
  }
  $('add-monitor').disabled = true;
  try {
    await request('/monitors', { method: 'POST', body: JSON.stringify({ teamId: team.id, teamName: team.displayName, channelId: channel.id }) });
    showNotice('Kanal hinzugefügt. Vorhandene Dateien werden übersprungen; neue Änderungen werden ab jetzt übertragen.', 'success');
    await refreshData();
  } catch (error) { showTeamError(error.message); }
  finally { $('add-monitor').disabled = false; }
});

$('sync-button').addEventListener('click', async () => {
  $('sync-button').disabled = true;
  try {
    await request('/sync', { method: 'POST', body: '{}' });
    showNotice('Synchronisierung gestartet. Der Status wird automatisch aktualisiert.', 'success');
  } catch (error) { showNotice(error.message, 'error'); }
  finally { $('sync-button').disabled = false; }
});

$('notebooks-button').addEventListener('click', async () => {
  const button = $('notebooks-button');
  button.disabled = true;
  button.textContent = 'Lädt …';
  try {
    const result = await request('/notebooks');
    const list = $('notebooks-list');
    list.replaceChildren();
    if (!result.notebooks.length) list.append(document.createTextNode('Keine Notizbücher gefunden.'));
    for (const notebook of result.notebooks) {
      const item = document.createElement('li');
      item.textContent = `${notebook.displayName}${notebook.isDefault ? ' · Standard' : ''}`;
      list.append(item);
    }
    list.classList.remove('hidden');
  } catch (error) { showNotice(error.message, 'error'); }
  finally { button.disabled = false; button.textContent = 'Notizbücher laden'; }
});

void refresh();
window.setInterval(() => { if (!appView.classList.contains('hidden')) void refreshData(); }, 15_000);
