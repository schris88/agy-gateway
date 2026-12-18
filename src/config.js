const path = require('path');
const fs = require('fs');
const os = require('os');
const { execSync } = require('child_process');
require('dotenv').config();

const BACKENDS = ['agy', 'codex', 'claude', 'cursor'];

function findBinary(envKey, names) {
  const envPath = process.env[envKey];
  if (envPath && fs.existsSync(envPath)) return envPath;
  for (const name of names) {
    const local = path.join(os.homedir(), '.local/bin', name);
    if (fs.existsSync(local)) return local;
  }
  for (const name of names) {
    try {
      const lookupCmd = process.platform === 'win32' ? `where ${name}` : `which ${name}`;
      const resolved = execSync(lookupCmd, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] })
        .split(/\r?\n/)[0]
        .trim();
      if (resolved && fs.existsSync(resolved)) return resolved;
    } catch {
      // ignore
    }
  }
  return names[0];
}

function parseBackend(raw) {
  const value = String(raw || 'agy')
    .trim()
    .toLowerCase();
  return BACKENDS.includes(value) ? value : 'agy';
}

const allowedNumbersRaw = (process.env.WHATSAPP_ALLOWED_NUMBERS || '').trim();
const parsedProgressInterval = parseInt(process.env.PROGRESS_INTERVAL_MS || '4000', 10);

const config = {
  agentBackend: parseBackend(process.env.AGENT_BACKEND),
  backends: BACKENDS,
  agyBinPath: findBinary('AGY_BIN_PATH', ['agy']),
  codexBinPath: findBinary('CODEX_BIN_PATH', ['codex']),
  claudeBinPath: findBinary('CLAUDE_BIN_PATH', ['claude']),
  cursorApiKey: (process.env.CURSOR_API_KEY || process.env.CURSOR_AUTH_TOKEN || '').trim(),
  cursorModel: (process.env.CURSOR_MODEL || 'auto').trim(),
  // GUI Chromium on the Pi (Outlook/Teams) — not the headless 9222 instance
  cursorChromeCdpUrl: (process.env.CURSOR_CHROME_CDP_URL || 'http://127.0.0.1:9223').trim(),
  cursorMcpEnabled: process.env.CURSOR_MCP_ENABLED !== 'false',
  whatsappAllowSelf: process.env.WHATSAPP_ALLOW_SELF !== 'false',
  whatsappAllowGroups: process.env.WHATSAPP_ALLOW_GROUPS === 'true',
  whatsappAllowedNumbers:
    allowedNumbersRaw === '*'
      ? ['*']
      : allowedNumbersRaw
          .split(',')
          .map((n) => n.trim().replace(/[^0-9*]/g, ''))
          .filter(Boolean),
  port: parseInt(process.env.PORT || '3000', 10) || 3000,
  webHost: (process.env.WEB_HOST || '0.0.0.0').trim(),
  dashboardToken: (process.env.DASHBOARD_TOKEN || '').trim(),
  authDir: path.resolve(process.env.AUTH_DIR || './auth_info_baileys'),
  workspaceDir: path.resolve(process.env.WORKSPACE_DIR || process.cwd()),
  tmpDir: path.resolve(process.env.TMP_DIR || os.tmpdir()),
  obsidianMemoryPath: (process.env.OBSIDIAN_MEMORY_PATH || '').trim(),
  obsidianVaultDir: (process.env.OBSIDIAN_VAULT_DIR || '').trim(),
  progressIntervalMs: Math.max(1000, Number.isFinite(parsedProgressInterval) ? parsedProgressInterval : 4000),
  maxMessageLength: 4000,
  archiveEnabled: process.env.WHATSAPP_ARCHIVE_ENABLED !== 'false',
  mongodbUri: (process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017').trim(),
  mongodbDb: (process.env.MONGODB_DB || 'agy_whatsapp_archive').trim(),
  archiveRetentionDays: Math.max(1, parseInt(process.env.ARCHIVE_RETENTION_DAYS || '180', 10) || 180),
  archiveTranscribeAudio: process.env.ARCHIVE_TRANSCRIBE_AUDIO !== 'false',
  archiveExcludeJids: (process.env.WHATSAPP_ARCHIVE_EXCLUDE_JIDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
};

module.exports = config;
module.exports.BACKENDS = BACKENDS;
module.exports.parseBackend = parseBackend;
module.exports.findBinary = findBinary;
