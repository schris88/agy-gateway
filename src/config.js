const path = require('path');
const fs = require('fs');
const os = require('os');
const { execSync } = require('child_process');
require('dotenv').config();

function findAgyBinary() {
  if (process.env.AGY_BIN_PATH && fs.existsSync(process.env.AGY_BIN_PATH)) {
    return process.env.AGY_BIN_PATH;
  }
  const defaultLocalPath = path.join(os.homedir(), '.local/bin/agy');
  if (fs.existsSync(defaultLocalPath)) {
    return defaultLocalPath;
  }
  try {
    const lookupCmd = process.platform === 'win32' ? 'where agy' : 'which agy';
    const resolved = execSync(lookupCmd, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split(/\r?\n/)[0]
      .trim();
    if (resolved && fs.existsSync(resolved)) {
      return resolved;
    }
  } catch (e) {
    // Ignore error if lookup fails
  }
  return 'agy'; // Fallback to PATH
}

const allowedNumbersRaw = (process.env.WHATSAPP_ALLOWED_NUMBERS || '').trim();
const parsedProgressInterval = parseInt(process.env.PROGRESS_INTERVAL_MS || '4000', 10);

const config = {
  agyBinPath: findAgyBinary(),
  whatsappAllowSelf: process.env.WHATSAPP_ALLOW_SELF !== 'false', // Default true for self chat
  whatsappAllowGroups: process.env.WHATSAPP_ALLOW_GROUPS === 'true', // Default false (ignore group chats)
  whatsappAllowedNumbers: allowedNumbersRaw === '*'
    ? ['*']
    : allowedNumbersRaw
        .split(',')
        .map(n => n.trim().replace(/[^0-9*]/g, ''))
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
    .map(s => s.trim())
    .filter(Boolean),
};

module.exports = config;
