const fs = require('fs');
const path = require('path');
const config = require('./config');
const { BACKENDS } = require('./config');
const logger = require('./logger');

const memory = new Map();
let loaded = false;

function prefsFile() {
  return path.join(config.authDir, 'backend_prefs.json');
}

function load() {
  if (loaded) return;
  loaded = true;
  try {
    const file = prefsFile();
    if (!fs.existsSync(file)) return;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && typeof raw === 'object') {
      for (const [jid, backend] of Object.entries(raw)) {
        const value = String(backend || '')
          .trim()
          .toLowerCase();
        if (BACKENDS.includes(value)) memory.set(jid, value);
      }
    }
  } catch (e) {
    logger.warn(`Failed to load backend prefs: ${e.message}`);
  }
}

function save() {
  try {
    if (!fs.existsSync(config.authDir)) fs.mkdirSync(config.authDir, { recursive: true });
    fs.writeFileSync(prefsFile(), JSON.stringify(Object.fromEntries(memory.entries()), null, 2));
  } catch (e) {
    logger.warn(`Failed to save backend prefs: ${e.message}`);
  }
}

function getChatBackend(jid) {
  load();
  return memory.get(jid) || null;
}

function setChatBackend(jid, backend) {
  load();
  const value = String(backend || '')
    .trim()
    .toLowerCase();
  if (!BACKENDS.includes(value)) {
    throw new Error(`Unknown backend "${backend}". Allowed: ${BACKENDS.join(', ')}`);
  }
  memory.set(jid, value);
  save();
  return value;
}

function clearChatBackend(jid) {
  load();
  const had = memory.delete(jid);
  if (had) save();
  return had;
}

function resolveBackend(jid, options = {}) {
  if (options.backend) {
    const value = String(options.backend)
      .trim()
      .toLowerCase();
    if (!BACKENDS.includes(value)) {
      throw new Error(`Unknown backend "${options.backend}". Allowed: ${BACKENDS.join(', ')}`);
    }
    return value;
  }
  return getChatBackend(jid) || config.agentBackend || 'agy';
}

module.exports = {
  getChatBackend,
  setChatBackend,
  clearChatBackend,
  resolveBackend,
  BACKENDS,
};
