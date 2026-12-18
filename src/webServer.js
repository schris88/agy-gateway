const express = require('express');
const qrcode = require('qrcode');
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { jidNormalizedUser } = require('@whiskeysockets/baileys');
const config = require('./config');
const logger = require('./logger');

const app = express();
let currentQrCode = null;
let connectionStatus = 'DISCONNECTED';
let connectedUser = null;
let gatewayRefProvider = null;
let cachedDashboardToken = null;

app.use(express.json());

function setQrCode(qr) {
  currentQrCode = qr;
}

function setConnectionStatus(status, user = null) {
  connectionStatus = status;
  if (user) {
    connectedUser = user;
    try {
      const { setSelfChatAliases } = require('./backendPrefs');
      const phone = user.id ? jidNormalizedUser(user.id) : null;
      const lid = user.lid ? jidNormalizedUser(user.lid) : null;
      setSelfChatAliases([phone, lid].filter(Boolean));
    } catch (e) {
      logger.warn(`Failed to register self-chat aliases: ${e.message}`);
    }
  }
}

function setGatewayRefProvider(providerFn) {
  gatewayRefProvider = providerFn;
}

function createDashboardGatewayRef() {
  return {
    sendMessage: async () => {},
    sendImageMessage: async () => {},
    sendDocumentMessage: async () => {},
    sendTyping: async () => {},
    getMessageText: () => ''
  };
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getDashboardTokenFilePath() {
  return path.join(config.authDir, 'dashboard_token');
}

function getDashboardToken() {
  if (config.dashboardToken) {
    return config.dashboardToken;
  }
  if (cachedDashboardToken) {
    return cachedDashboardToken;
  }

  const tokenFile = getDashboardTokenFilePath();
  try {
    if (fs.existsSync(tokenFile)) {
      const existing = fs.readFileSync(tokenFile, 'utf-8').trim();
      if (existing) {
        cachedDashboardToken = existing;
        return cachedDashboardToken;
      }
    }
    fs.mkdirSync(config.authDir, { recursive: true });
    const generated = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(tokenFile, generated, { mode: 0o600 });
    cachedDashboardToken = generated;
    return cachedDashboardToken;
  } catch (e) {
    logger.warn(`Failed to persist dashboard token to ${tokenFile}: ${e.message}`);
    cachedDashboardToken = crypto.randomBytes(32).toString('hex');
    return cachedDashboardToken;
  }
}

function requireDashboardAuth(req, res, next) {
  const expected = getDashboardToken();
  const headerToken = req.get('X-Dashboard-Token');
  const authHeader = req.get('Authorization') || '';
  const bearerToken = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
  const provided = (headerToken || bearerToken || '').trim();

  if (!provided) {
    return res.status(401).json({ error: 'Unauthorized: valid X-Dashboard-Token or Bearer token required' });
  }

  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');
  if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
    return res.status(401).json({ error: 'Unauthorized: valid X-Dashboard-Token or Bearer token required' });
  }

  next();
}

// ─── API: Status & Active Tasks ───────────────────────────────────────────────
app.get('/api/status', (req, res) => {
  try {
    const { getAllActiveTasks, describeBackendStatus } = require('./agyRunner');
    const tasks = getAllActiveTasks();
    const uptimeMin = Math.round(process.uptime() / 60);
    const totalMem = Math.round(os.totalmem() / (1024 * 1024 * 1024) * 10) / 10;
    const freeMem = Math.round(os.freemem() / (1024 * 1024 * 1024) * 10) / 10;
    const usedMem = Math.round((totalMem - freeMem) * 10) / 10;
    const selfJid = connectedUser?.id ? jidNormalizedUser(connectedUser.id) : '';
    const backend = describeBackendStatus(selfJid || 'dashboard@local');
    const healthy = connectionStatus === 'CONNECTED' && backend.ready;
    res.json({
      healthy,
      connectionStatus,
      connectedUser: connectedUser ? { name: connectedUser.name, id: selfJid } : null,
      uptimeMin,
      usedMem,
      totalMem,
      activeTasks: tasks,
      backend,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── API: Switch agent backend / model for a chat ─────────────────────────────
app.post('/api/backend', requireDashboardAuth, (req, res) => {
  try {
    const {
      setChatBackend,
      clearChatBackend,
      setChatModel,
      describeBackendStatus,
      BACKENDS,
    } = require('./agyRunner');
    const { jid, backend, model, clearBackend } = req.body || {};
    if (!jid || typeof jid !== 'string') {
      return res.status(400).json({ error: 'jid required' });
    }
    const normalizedJid = jidNormalizedUser(jid);
    const value = backend == null ? '' : String(backend).trim().toLowerCase();

    if (clearBackend || value === 'default' || value === 'env' || value === 'clear') {
      clearChatBackend(normalizedJid);
    } else if (value) {
      if (!BACKENDS.includes(value)) {
        return res.status(400).json({ error: `Unknown backend "${backend}". Allowed: ${BACKENDS.join(', ')}` });
      }
      setChatBackend(normalizedJid, value);
    }

    // Model can be set for a specific backend (defaults to active/selected)
    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'model')) {
      const modelBackend = value && BACKENDS.includes(value)
        ? value
        : require('./agyRunner').resolveBackend(normalizedJid);
      setChatModel(normalizedJid, modelBackend, model);
    }

    const status = describeBackendStatus(normalizedJid);
    logger.info(
      `Dashboard prefs for ${normalizedJid}: active=${status.active} model=${status.model || 'default'} override=${status.chatOverride || 'none'}`,
    );
    res.json({ success: true, ...status });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── API: Cancel Task ─────────────────────────────────────────────────────────
app.post('/api/task/cancel', requireDashboardAuth, (req, res) => {
  try {
    const { cancelChatActivity } = require('./commandHandler');
    const { jid } = req.body || {};
    if (!jid || typeof jid !== 'string') {
      return res.status(400).json({ error: 'jid required' });
    }
    const normalizedJid = jidNormalizedUser(jid);
    const cancelled = cancelChatActivity(normalizedJid) || cancelChatActivity(jid);
    if (cancelled) {
      logger.info(`Task for ${normalizedJid} cancelled via Web Dashboard`);
      res.json({ success: true });
    } else {
      res.status(404).json({ error: 'No active task for this JID' });
    }
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── API: Start Task ──────────────────────────────────────────────────────────
app.post('/api/task/start', requireDashboardAuth, async (req, res) => {
  try {
    if (connectionStatus !== 'CONNECTED') {
      return res.status(503).json({ error: 'WhatsApp gateway is not connected yet' });
    }
    const { handleIncomingMessage } = require('./commandHandler');
    const { prompt, jid } = req.body || {};
    if (!prompt || typeof prompt !== 'string' || !jid || typeof jid !== 'string') {
      return res.status(400).json({ error: 'prompt and jid required' });
    }
    const targetJid = jidNormalizedUser(jid);
    const gatewayRef = gatewayRefProvider ? gatewayRefProvider() : createDashboardGatewayRef();
    await handleIncomingMessage(targetJid, prompt, gatewayRef);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── Dashboard HTML ───────────────────────────────────────────────────────────
app.get('/', async (req, res) => {
  if (connectionStatus === 'CONNECTED') {
    const uptimeMin = Math.round(process.uptime() / 60);
    const totalMem = Math.round(os.totalmem() / (1024 * 1024 * 1024) * 10) / 10;
    const freeMem = Math.round(os.freemem() / (1024 * 1024 * 1024) * 10) / 10;
    const usedMem = Math.round((totalMem - freeMem) * 10) / 10;
    const cpus = os.cpus();
    const cpuModel = cpus.length > 0 ? cpus[0].model : 'Raspberry Pi 5 CPU';
    const cpuCount = cpus.length;
    const selfJid = connectedUser?.id ? jidNormalizedUser(connectedUser.id) : '';
    const safeUserName = escapeHtml(connectedUser?.name || 'WhatsApp User');
    const safeUserId = escapeHtml(selfJid ? selfJid.split('@')[0] : 'Paired');
    const safeCpuModel = escapeHtml(cpuModel.slice(0, 20));
    const safePlatform = escapeHtml(`${os.type()} ${os.arch()}`);
    const safeSelfJidJson = JSON.stringify(selfJid);
    // Dashboard HTML is LAN-only; bootstrap the API token so users don't paste it manually.
    // Cursor SDK login (CURSOR_API_KEY) is separate from this dashboard API token.
    const safeDashboardTokenJson = JSON.stringify(getDashboardToken());

    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>AGY WhatsApp Gateway Dashboard</title>
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@300;400;600;700&display=swap" rel="stylesheet">
  <style>
    :root {
      --bg: #0f172a; --card: #1e293b; --accent: #3b82f6;
      --green: #10b981; --red: #ef4444; --yellow: #f59e0b;
      --text: #f8fafc; --muted: #94a3b8;
    }
    * { box-sizing: border-box; }
    body { font-family: 'Inter', sans-serif; background: var(--bg); color: var(--text); margin: 0; display: flex; flex-direction: column; align-items: center; min-height: 100vh; }
    .header { width: 100%; background: rgba(30,41,59,0.8); backdrop-filter: blur(10px); border-bottom: 1px solid rgba(255,255,255,0.1); padding: 20px 0; text-align: center; }
    .header h1 { margin: 0; font-size: 1.6rem; font-weight: 700; background: linear-gradient(135deg, #60a5fa, #a855f7); -webkit-background-clip: text; -webkit-text-fill-color: transparent; }
    .container { max-width: 960px; width: 90%; margin: 30px auto; display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 20px; }
    .card { background: var(--card); border-radius: 16px; padding: 24px; border: 1px solid rgba(255,255,255,0.08); box-shadow: 0 10px 25px rgba(0,0,0,0.3); }
    .card.full-width { grid-column: 1 / -1; }
    .card h2 { font-size: 1rem; margin-top: 0; margin-bottom: 15px; color: var(--muted); text-transform: uppercase; letter-spacing: 1px; }
    .status-badge { display: inline-flex; align-items: center; padding: 6px 14px; border-radius: 20px; font-size: 0.85rem; font-weight: 600; background: rgba(16,185,129,0.15); color: var(--green); border: 1px solid rgba(16,185,129,0.3); }
    .status-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--green); margin-right: 8px; box-shadow: 0 0 8px var(--green); animation: pulse 2s infinite; }
    @keyframes pulse { 0%,100%{opacity:1} 50%{opacity:0.4} }
    .stat-val { font-size: 1.8rem; font-weight: 700; margin: 10px 0 5px; color: #fff; }
    .stat-label { font-size: 0.85rem; color: var(--muted); }
    .list-item { display: flex; justify-content: space-between; align-items: center; padding: 8px 0; border-bottom: 1px solid rgba(255,255,255,0.05); font-size: 0.9rem; }
    .list-item:last-child { border-bottom: none; }
    #tasks-container { min-height: 40px; }
    .task-item { background: rgba(59,130,246,0.07); border: 1px solid rgba(59,130,246,0.2); border-radius: 10px; padding: 12px 16px; margin-bottom: 10px; display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
    .task-info { flex: 1; overflow: hidden; }
    .task-prompt { font-weight: 600; font-size: 0.9rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .task-meta { font-size: 0.78rem; color: var(--muted); margin-top: 4px; }
    .task-tool { font-size: 0.78rem; color: var(--yellow); margin-top: 3px; }
    .cancel-btn { background: rgba(239,68,68,0.15); border: 1px solid rgba(239,68,68,0.4); color: var(--red); border-radius: 8px; padding: 6px 12px; font-size: 0.8rem; font-weight: 600; cursor: pointer; white-space: nowrap; transition: background 0.2s; flex-shrink: 0; }
    .cancel-btn:hover { background: rgba(239,68,68,0.3); }
    .no-tasks { color: var(--muted); font-size: 0.9rem; padding: 8px 0; margin: 0; }
    .launch-form { display: flex; gap: 10px; flex-wrap: wrap; }
    .launch-form input { flex: 1; min-width: 200px; background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.12); border-radius: 10px; padding: 10px 14px; color: var(--text); font-size: 0.9rem; font-family: 'Inter', sans-serif; outline: none; transition: border-color 0.2s; }
    .launch-form input:focus { border-color: var(--accent); }
    .token-row { display: flex; gap: 10px; flex-wrap: wrap; margin-bottom: 12px; align-items: center; }
    .token-row input { flex: 1; max-width: 340px; min-width: 180px; background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.12); border-radius: 10px; padding: 8px 12px; color: var(--text); font-size: 0.82rem; font-family: 'Inter', sans-serif; outline: none; }
    .token-btn { background: rgba(255,255,255,0.08); border: 1px solid rgba(255,255,255,0.16); border-radius: 10px; padding: 8px 14px; color: var(--text); font-size: 0.82rem; font-weight: 600; cursor: pointer; }
    .token-btn:hover { background: rgba(255,255,255,0.14); }
    .launch-btn { background: linear-gradient(135deg, #3b82f6, #6366f1); border: none; border-radius: 10px; padding: 10px 20px; color: #fff; font-size: 0.9rem; font-weight: 600; cursor: pointer; transition: opacity 0.2s; }
    .launch-btn:hover { opacity: 0.85; }
    #launch-status, #backend-status { margin-top: 10px; font-size: 0.85rem; min-height: 20px; }
    .status-badge.warn { background: rgba(245,158,11,0.15); color: var(--yellow); border-color: rgba(245,158,11,0.35); }
    .status-badge.warn .status-dot { background: var(--yellow); box-shadow: 0 0 8px var(--yellow); }
    .status-badge.bad { background: rgba(239,68,68,0.15); color: var(--red); border-color: rgba(239,68,68,0.35); }
    .status-badge.bad .status-dot { background: var(--red); box-shadow: 0 0 8px var(--red); }
    .backend-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 12px; margin-top: 12px; }
    .backend-card { background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.12); border-radius: 12px; padding: 14px; color: var(--text); text-align: left; transition: border-color 0.15s, background 0.15s; }
    .backend-card:hover { border-color: rgba(96,165,250,0.45); }
    .backend-card.active { border-color: rgba(16,185,129,0.55); background: rgba(16,185,129,0.12); }
    .backend-card.unavailable { opacity: 0.7; }
    .backend-card .name { font-weight: 700; font-size: 0.95rem; display: block; }
    .backend-card .meta { font-size: 0.72rem; color: var(--muted); margin-top: 4px; line-height: 1.35; word-break: break-all; }
    .backend-card .select-btn { margin-top: 10px; width: 100%; background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.14); border-radius: 8px; padding: 7px 10px; color: var(--text); font-size: 0.8rem; font-weight: 600; cursor: pointer; }
    .backend-card.active .select-btn { background: rgba(16,185,129,0.2); border-color: rgba(16,185,129,0.45); }
    .backend-card label { display: block; margin-top: 10px; font-size: 0.72rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
    .backend-card select, .backend-card .custom-model { width: 100%; margin-top: 6px; background: rgba(0,0,0,0.25); border: 1px solid rgba(255,255,255,0.12); border-radius: 8px; padding: 8px 10px; color: var(--text); font-size: 0.82rem; font-family: inherit; }
    .backend-actions { display: flex; gap: 10px; flex-wrap: wrap; margin-top: 12px; align-items: center; }
  </style>
</head>
<body>
  <div class="header">
    <h1>🍓 AGY WhatsApp Gateway Dashboard</h1>
    <p style="margin: 5px 0 0; color: var(--muted); font-size: 0.9rem;">Raspberry Pi 5 Server Daemon</p>
  </div>
  <div class="container">

    <div class="card">
      <h2>Connection Status</h2>
      <div id="health-badge" class="status-badge"><div class="status-dot"></div> <span id="health-label">Connected &amp; Online</span></div>
      <div style="margin-top:15px;">
        <div class="list-item"><span>User Name:</span> <strong>${safeUserName}</strong></div>
        <div class="list-item"><span>User ID:</span> <strong>${safeUserId}</strong></div>
        <div class="list-item"><span>Gateway Mode:</span> <strong>Self-Chat / Daemon</strong></div>
        <div class="list-item"><span>Healthy:</span> <strong id="healthy-flag">…</strong></div>
      </div>
    </div>

    <div class="card">
      <h2>Raspberry Pi 5 Hardware</h2>
      <div class="stat-val">${usedMem} GB <span style="font-size:1rem;color:var(--muted);">/ ${totalMem} GB RAM</span></div>
      <div class="stat-label">Memory Usage</div>
      <div style="margin-top:15px;">
        <div class="list-item"><span>Processor:</span> <strong>${cpuCount} Cores (${safeCpuModel})</strong></div>
        <div class="list-item"><span>Daemon Uptime:</span> <strong id="uptime">${uptimeMin} min</strong></div>
        <div class="list-item"><span>Platform:</span> <strong>${safePlatform}</strong></div>
      </div>
    </div>

    <div class="card full-width">
      <h2>🧰 Agent Backend &amp; Models</h2>
      <div class="list-item"><span>Active:</span> <strong id="backend-active">…</strong></div>
      <div class="list-item"><span>Active model:</span> <strong id="backend-model">…</strong></div>
      <div class="list-item"><span>Chat override:</span> <strong id="backend-override">…</strong></div>
      <div class="list-item"><span>Env default:</span> <strong id="backend-env">…</strong></div>
      <div class="list-item"><span>Detail:</span> <strong id="backend-detail" style="text-align:right;max-width:70%;">…</strong></div>
      <div id="backend-grid" class="backend-grid"></div>
      <div class="backend-actions">
        <button class="token-btn" id="backend-clear-btn">Use env default</button>
        <span id="backend-status"></span>
      </div>
    </div>

    <div class="card full-width">
      <h2>⚡ Active Execution Tasks <span id="task-count" style="color:var(--accent);font-size:0.85rem;"></span></h2>
      <div id="tasks-container"><p class="no-tasks">No tasks running.</p></div>
    </div>

    <div class="card full-width">
      <h2>🚀 Launch New Task</h2>
      <div class="token-row">
        <input type="password" id="api-token" placeholder="Auto-filled from Pi (override optional)" autocomplete="off" />
        <button class="token-btn" id="save-token-btn">Save Token</button>
        <span style="font-size:0.75rem;color:var(--muted);">API token is issued by this server — Cursor SDK login is separate.</span>
      </div>
      <div class="launch-form">
        <input type="text" id="launch-prompt" placeholder="Enter prompt..." autocomplete="off" />
        <button class="launch-btn" id="launch-btn">▶ Start Task</button>
      </div>
      <div id="launch-status"></div>
    </div>

  </div>
  <script>
    const SELF_JID = ${safeSelfJidJson};
    const BOOTSTRAP_TOKEN = ${safeDashboardTokenJson};
    const TOKEN_STORAGE_KEY = 'agy_dashboard_token';

    function escapeHtml(str) {
      return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    function getSavedToken() {
      const stored = localStorage.getItem(TOKEN_STORAGE_KEY) || '';
      return stored || BOOTSTRAP_TOKEN || '';
    }

    function saveToken() {
      const val = document.getElementById('api-token').value.trim();
      if (val) localStorage.setItem(TOKEN_STORAGE_KEY, val);
      else localStorage.removeItem(TOKEN_STORAGE_KEY);
      const st = document.getElementById('launch-status');
      st.style.color = '#10b981';
      st.textContent = val ? '🔐 Token saved in browser.' : '🔓 Cleared — using server bootstrap token.';
      setTimeout(() => { st.textContent = ''; }, 3000);
    }

    function fmt(ms) {
      const s = Math.floor(ms / 1000);
      return s < 60 ? s + 's' : Math.floor(s/60) + 'm ' + (s%60) + 's';
    }

    function authHeaders() {
      return { 'Content-Type': 'application/json', 'X-Dashboard-Token': getSavedToken() };
    }

    function showAuthHint(el) {
      el.style.color = '#ef4444';
      el.textContent = '⚠ Unauthorized: enter your dashboard token above and Save Token.';
    }

    function renderHealth(data) {
      const badge = document.getElementById('health-badge');
      const label = document.getElementById('health-label');
      const flag = document.getElementById('healthy-flag');
      const connected = data.connectionStatus === 'CONNECTED';
      const ready = !!(data.backend && data.backend.ready);
      const healthy = !!data.healthy;
      badge.classList.remove('warn', 'bad');
      if (healthy) {
        label.textContent = 'Healthy — Connected';
        flag.textContent = 'Yes';
      } else if (connected && !ready) {
        badge.classList.add('warn');
        label.textContent = 'Connected — Backend not ready';
        flag.textContent = 'Degraded';
      } else {
        badge.classList.add('bad');
        label.textContent = connected ? 'Connected' : (data.connectionStatus || 'Disconnected');
        flag.textContent = 'No';
      }
    }

    function currentModelFor(backend, id) {
      const saved = (backend.models && backend.models[id]) || '';
      if (saved) return saved;
      if (id === backend.active && backend.model) return backend.model;
      if (id === 'cursor') return 'auto';
      return '';
    }

    function modelOptionsHtml(backend, id) {
      const catalog = (backend.catalogs && backend.catalogs[id]) || [{ id: '', label: 'Default' }];
      const selected = currentModelFor(backend, id);
      const ids = new Set(catalog.map(o => o.id));
      let opts = catalog.map(o => {
        const val = o.id;
        const sel = val === selected ? ' selected' : '';
        const label = o.label || (val || 'Default');
        return '<option value="' + escapeHtml(val) + '"' + sel + '>' + escapeHtml(label) + '</option>';
      }).join('');
      if (selected && !ids.has(selected)) {
        opts += '<option value="' + escapeHtml(selected) + '" selected>' + escapeHtml(selected) + ' (custom)</option>';
      }
      opts += '<option value="__custom__">Custom…</option>';
      return opts;
    }

    let lastBackendSig = '';
    function renderBackend(backend) {
      if (!backend) return;
      document.getElementById('backend-active').textContent = backend.active || '—';
      document.getElementById('backend-model').textContent = backend.model || 'default';
      document.getElementById('backend-override').textContent = backend.chatOverride || 'none';
      document.getElementById('backend-env').textContent = backend.envDefault || 'agy';
      document.getElementById('backend-detail').textContent = backend.detail || '—';
      const grid = document.getElementById('backend-grid');
      const backends = backend.backends || [];
      const sig = JSON.stringify({
        active: backend.active,
        model: backend.model,
        models: backend.models,
        ready: backends.map(b => [b.id, b.ready, b.detail]),
      });
      if (sig === lastBackendSig && grid.children.length) return;
      lastBackendSig = sig;
      grid.innerHTML = backends.map(b => {
        const active = b.id === backend.active;
        const cls = 'backend-card' + (active ? ' active' : '') + (b.ready ? '' : ' unavailable');
        const modelVal = currentModelFor(backend, b.id);
        return '<div class="' + cls + '" data-backend="' + escapeHtml(b.id) + '">' +
          '<span class="name">' + escapeHtml(b.label || b.id) + (active ? ' ✓' : '') + '</span>' +
          '<div class="meta">' + escapeHtml(b.kind) + ' · ' + (b.ready ? 'ready' : 'unavailable') + '<br>' + escapeHtml(b.detail || '') + '</div>' +
          '<button type="button" class="select-btn" data-action="select" data-backend="' + escapeHtml(b.id) + '">' +
            (active ? 'Selected' : 'Use this backend') +
          '</button>' +
          '<label for="model-' + escapeHtml(b.id) + '">Model</label>' +
          '<select id="model-' + escapeHtml(b.id) + '" class="model-select" data-backend="' + escapeHtml(b.id) + '">' +
            modelOptionsHtml(backend, b.id) +
          '</select>' +
          '<input type="text" class="custom-model" data-backend="' + escapeHtml(b.id) + '" placeholder="custom model id" style="display:none;margin-top:6px" value="' + escapeHtml(modelVal) + '" />' +
        '</div>';
      }).join('');
    }

    async function pollStatus() {
      try {
        const data = await fetch('/api/status').then(r => r.json());
        renderHealth(data);
        renderBackend(data.backend);
        const tasks = data.activeTasks || [];
        document.getElementById('task-count').textContent = tasks.length ? '(' + tasks.length + ')' : '';
        const c = document.getElementById('tasks-container');
        if (!tasks.length) {
          c.innerHTML = '<p class="no-tasks">No tasks running.</p>';
        } else {
          c.innerHTML = tasks.map(t => {
            const safePrompt = escapeHtml(t.prompt);
            const safeJid = escapeHtml(t.jid);
            const safeJidLabel = escapeHtml(String(t.jid || '').split('@')[0]);
            const safeBackend = escapeHtml(t.backendId || '?');
            const safeModel = escapeHtml(t.model || 'default');
            const safeTool = t.lastStatusText ? '<div class="task-tool">' + escapeHtml(t.lastStatusText.replace(/\\*/g, '')) + '</div>' : '';
            return '<div class="task-item">' +
              '<div class="task-info">' +
                '<div class="task-prompt" title="' + safePrompt + '">' + (t.isGoal ? '🎯 ' : '') + safePrompt + '</div>' +
                '<div class="task-meta">⏱ ' + fmt(t.durationMs) + ' &nbsp;|&nbsp; ' + safeBackend + ' / ' + safeModel + ' &nbsp;|&nbsp; ' + safeJidLabel + '</div>' +
                safeTool +
              '</div>' +
              '<button class="cancel-btn" data-jid="' + safeJid + '">✖ Cancel</button>' +
            '</div>';
          }).join('');
        }
        if (data.uptimeMin !== undefined) document.getElementById('uptime').textContent = data.uptimeMin + ' min';
      } catch(e) {
        const badge = document.getElementById('health-badge');
        badge.classList.add('bad');
        document.getElementById('health-label').textContent = 'Status unreachable';
        document.getElementById('healthy-flag').textContent = 'No';
      }
    }

    async function updatePrefs(payload, okMsg) {
      const st = document.getElementById('backend-status');
      if (!SELF_JID) {
        st.style.color = '#ef4444';
        st.textContent = '⚠ No self-chat JID yet.';
        return;
      }
      st.style.color = '#94a3b8';
      st.textContent = '⏳ Updating...';
      try {
        const res = await fetch('/api/backend', {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({ jid: SELF_JID, ...payload })
        });
        const data = await res.json().catch(() => ({}));
        if (res.status === 401) {
          showAuthHint(st);
          return;
        }
        if (!res.ok || !data.success) {
          st.style.color = '#ef4444';
          st.textContent = '⚠ ' + (data.error || 'Failed');
          return;
        }
        st.style.color = '#10b981';
        st.textContent = okMsg || ('✅ ' + data.active + ' / ' + (data.model || 'default'));
        renderBackend(data);
        setTimeout(() => { st.textContent = ''; }, 4000);
      } catch (e) {
        st.style.color = '#ef4444';
        st.textContent = '⚠ ' + e.message;
      }
    }

    async function cancelTask(jid) {
      const res = await fetch('/api/task/cancel', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ jid })
      }).catch(() => null);
      if (res && res.status === 401) {
        showAuthHint(document.getElementById('launch-status'));
      }
      pollStatus();
    }

    async function launchTask() {
      const input = document.getElementById('launch-prompt');
      const st = document.getElementById('launch-status');
      const prompt = input.value.trim();
      if (!prompt) return;
      st.style.color = '#94a3b8'; st.textContent = '⏳ Launching...';
      try {
        const res = await fetch('/api/task/start', {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({ prompt, jid: SELF_JID })
        });
        const data = await res.json();
        if (res.status === 401) {
          showAuthHint(st);
          return;
        }
        if (res.ok && data.success) {
          st.style.color = '#10b981'; st.textContent = '✅ Task launched!';
          input.value = '';
          setTimeout(pollStatus, 500);
        } else {
          st.style.color = '#ef4444'; st.textContent = '⚠ ' + (data.error || 'Failed');
        }
      } catch(e) {
        st.style.color = '#ef4444'; st.textContent = '⚠ ' + e.message;
      }
      setTimeout(() => { st.textContent = ''; }, 5000);
    }

    document.getElementById('api-token').value = getSavedToken();
    if (!localStorage.getItem(TOKEN_STORAGE_KEY) && BOOTSTRAP_TOKEN) {
      localStorage.setItem(TOKEN_STORAGE_KEY, BOOTSTRAP_TOKEN);
    }
    document.getElementById('save-token-btn').addEventListener('click', saveToken);
    document.getElementById('launch-btn').addEventListener('click', launchTask);
    document.getElementById('launch-prompt').addEventListener('keydown', e => { if (e.key === 'Enter') launchTask(); });
    document.getElementById('backend-clear-btn').addEventListener('click', () => updatePrefs({ clearBackend: true }, '✅ Using env default'));
    document.getElementById('backend-grid').addEventListener('click', e => {
      const btn = e.target.closest('[data-action="select"]');
      if (btn && btn.dataset.backend) {
        updatePrefs({ backend: btn.dataset.backend }, '✅ Backend set to ' + btn.dataset.backend);
      }
    });
    document.getElementById('backend-grid').addEventListener('change', e => {
      const sel = e.target.closest('select.model-select');
      if (!sel || !sel.dataset.backend) return;
      const card = sel.closest('.backend-card');
      const custom = card && card.querySelector('input.custom-model');
      if (sel.value === '__custom__') {
        if (custom) {
          custom.style.display = 'block';
          custom.focus();
        }
        return;
      }
      if (custom) custom.style.display = 'none';
      updatePrefs(
        { backend: sel.dataset.backend, model: sel.value },
        '✅ ' + sel.dataset.backend + ' model → ' + (sel.value || 'default')
      );
    });
    document.getElementById('backend-grid').addEventListener('keydown', e => {
      const input = e.target.closest('input.custom-model');
      if (!input || e.key !== 'Enter' || !input.dataset.backend) return;
      updatePrefs(
        { backend: input.dataset.backend, model: input.value.trim() },
        '✅ ' + input.dataset.backend + ' model → ' + (input.value.trim() || 'default')
      );
    });
    document.getElementById('tasks-container').addEventListener('click', e => {
      const btn = e.target.closest('.cancel-btn');
      if (btn && btn.dataset.jid) {
        cancelTask(btn.dataset.jid);
      }
    });
    pollStatus();
    setInterval(pollStatus, 3000);
  </script>
</body>
</html>`);
    return;
  }

  if (!currentQrCode) {
    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="refresh" content="3">
  <title>AGY Gateway - Initializing...</title>
  <style>
    body { font-family: sans-serif; background: #0f172a; color: #fff; display: flex; flex-direction: column; align-items: center; justify-content: center; height: 100vh; margin: 0; }
    .loader { border: 4px solid #1e293b; border-top: 4px solid #3b82f6; border-radius: 50%; width: 40px; height: 40px; animation: spin 1s linear infinite; margin-bottom: 20px; }
    @keyframes spin { 0% { transform: rotate(0deg); } 100% { transform: rotate(360deg); } }
  </style>
</head>
<body>
  <div class="loader"></div>
  <h2>Initializing WhatsApp Gateway...</h2>
  <p style="color:#94a3b8;">Generating QR Code, please wait...</p>
</body>
</html>`);
    return;
  }

  try {
    const qrDataUrl = await qrcode.toDataURL(currentQrCode);
    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="refresh" content="15">
  <title>AGY Gateway - Scan QR Code</title>
  <style>
    body { font-family: sans-serif; background: #0f172a; color: #fff; display: flex; flex-direction: column; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
    .card { background: #1e293b; border-radius: 20px; padding: 30px; text-align: center; box-shadow: 0 10px 30px rgba(0,0,0,0.5); max-width: 400px; }
    img { border-radius: 12px; margin: 20px 0; background: white; padding: 15px; }
    h2 { margin: 0; color: #60a5fa; }
    p { color: #94a3b8; font-size: 0.9rem; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="card">
    <h2>📱 Link WhatsApp Account</h2>
    <p>Open WhatsApp &rarr; <b>Linked Devices</b> &rarr; <b>Link a Device</b> and scan:</p>
    <img src="${qrDataUrl}" alt="WhatsApp QR Code" width="260" height="260" />
    <p style="font-size:0.8rem;color:#64748b;">Page refreshes automatically every 15s</p>
  </div>
</body>
</html>`);
  } catch (err) {
    res.status(500).send('Error rendering QR code');
  }
});

function startWebServer() {
  getDashboardToken();
  const server = app.listen(config.port, config.webHost, () => {
    logger.info(`🌐 Web Dashboard & QR server running on http://${config.webHost}:${config.port}`);
    if (config.dashboardToken) {
      logger.info('🔐 Dashboard API token configured via DASHBOARD_TOKEN env var.');
    } else {
      logger.info(`🔐 Dashboard API token stored at ${getDashboardTokenFilePath()}`);
    }
  });
  return server;
}

module.exports = {
  app,
  startWebServer,
  setQrCode,
  setConnectionStatus,
  setGatewayRefProvider,
  createDashboardGatewayRef,
  getDashboardToken
};
