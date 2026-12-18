const fs = require('fs');
const path = require('path');
const config = require('./config');
const { BACKENDS } = require('./config');
const logger = require('./logger');
const { MODEL_CATALOGS, getModelCatalog } = require('./modelsCatalog');

/** @type {Map<string, { backend: string|null, models: Record<string, string> }>} */
const memory = new Map();
/** Self-chat aliases (phone JID + LID) so dashboard prefs apply to WhatsApp @lid chats. */
let selfAliases = new Set();
let preferredSelfJid = null;
let loaded = false;

function setSelfChatAliases(jids = []) {
  const normalized = jids
    .filter(Boolean)
    .map((j) => String(j).trim())
    .filter(Boolean);
  selfAliases = new Set(normalized);
  preferredSelfJid =
    normalized.find((j) => j.endsWith('@s.whatsapp.net')) || normalized[0] || null;
}

/**
 * Map LID/phone self-chat JIDs onto one stable prefs key (prefer phone JID).
 */
function prefsKey(jid) {
  const key = String(jid || '').trim();
  if (!key) return key;
  if (preferredSelfJid && (selfAliases.has(key) || key === preferredSelfJid)) {
    return preferredSelfJid;
  }
  return key;
}

function emptyModels() {
  return Object.fromEntries(BACKENDS.map((id) => [id, '']));
}

function normalizeEntry(raw) {
  if (typeof raw === 'string') {
    const value = raw.trim().toLowerCase();
    return {
      backend: BACKENDS.includes(value) ? value : null,
      models: emptyModels(),
    };
  }
  if (!raw || typeof raw !== 'object') {
    return { backend: null, models: emptyModels() };
  }
  const backendRaw = String(raw.backend || '')
    .trim()
    .toLowerCase();
  const models = emptyModels();
  if (raw.models && typeof raw.models === 'object') {
    for (const id of BACKENDS) {
      if (raw.models[id] != null && String(raw.models[id]).trim()) {
        models[id] = String(raw.models[id]).trim();
      }
    }
  }
  // Legacy single-model field applied to active backend
  if (raw.model != null && String(raw.model).trim() && BACKENDS.includes(backendRaw)) {
    models[backendRaw] = String(raw.model).trim();
  }
  return {
    backend: BACKENDS.includes(backendRaw) ? backendRaw : null,
    models,
  };
}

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
      for (const [jid, value] of Object.entries(raw)) {
        memory.set(jid, normalizeEntry(value));
      }
    }
  } catch (e) {
    logger.warn(`Failed to load backend prefs: ${e.message}`);
  }
}

function save() {
  try {
    if (!fs.existsSync(config.authDir)) fs.mkdirSync(config.authDir, { recursive: true });
    const out = {};
    for (const [jid, entry] of memory.entries()) {
      out[jid] = {
        backend: entry.backend,
        models: entry.models,
      };
    }
    fs.writeFileSync(prefsFile(), JSON.stringify(out, null, 2));
  } catch (e) {
    logger.warn(`Failed to save backend prefs: ${e.message}`);
  }
}

function ensureEntry(jid) {
  load();
  const key = prefsKey(jid);
  if (!memory.has(key)) {
    memory.set(key, { backend: null, models: emptyModels() });
  }
  return memory.get(key);
}

function getChatBackend(jid) {
  load();
  return memory.get(prefsKey(jid))?.backend || null;
}

function setChatBackend(jid, backend) {
  const entry = ensureEntry(prefsKey(jid));
  const value = String(backend || '')
    .trim()
    .toLowerCase();
  if (!BACKENDS.includes(value)) {
    throw new Error(`Unknown backend "${backend}". Allowed: ${BACKENDS.join(', ')}`);
  }
  entry.backend = value;
  save();
  return value;
}

function clearChatBackend(jid) {
  load();
  const key = prefsKey(jid);
  const entry = memory.get(key);
  if (!entry) return false;
  entry.backend = null;
  save();
  return true;
}

function getChatModel(jid, backendId) {
  load();
  const id = String(backendId || '')
    .trim()
    .toLowerCase();
  if (!BACKENDS.includes(id)) return null;
  const value = memory.get(prefsKey(jid))?.models?.[id];
  return value ? String(value) : null;
}

function setChatModel(jid, backendId, model) {
  const entry = ensureEntry(prefsKey(jid));
  const id = String(backendId || '')
    .trim()
    .toLowerCase();
  if (!BACKENDS.includes(id)) {
    throw new Error(`Unknown backend "${backendId}". Allowed: ${BACKENDS.join(', ')}`);
  }
  const value = model == null ? '' : String(model).trim();
  entry.models[id] = value;
  save();
  return value || null;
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

function defaultModelForBackend(backendId) {
  if (backendId === 'cursor') return config.cursorModel || 'auto';
  return '';
}

/**
 * Resolve model for a chat+backend: explicit options → chat pref → env/default.
 */
function resolveModel(jid, backendId, options = {}) {
  if (options.model != null && String(options.model).trim()) {
    return String(options.model).trim();
  }
  const pref = getChatModel(jid, backendId);
  if (pref) return pref;
  const fallback = defaultModelForBackend(backendId);
  return fallback || undefined;
}

function describeChatPrefs(jid) {
  load();
  const key = prefsKey(jid);
  const entry = memory.get(key) || { backend: null, models: emptyModels() };
  const active = resolveBackend(jid);
  const model = resolveModel(jid, active) || null;
  return {
    active,
    chatOverride: entry.backend,
    envDefault: config.agentBackend,
    model,
    models: { ...emptyModels(), ...entry.models },
    catalogs: Object.fromEntries(BACKENDS.map((id) => [id, getModelCatalog(id)])),
    prefsKey: key,
  };
}

module.exports = {
  getChatBackend,
  setChatBackend,
  clearChatBackend,
  getChatModel,
  setChatModel,
  resolveBackend,
  resolveModel,
  describeChatPrefs,
  setSelfChatAliases,
  prefsKey,
  BACKENDS,
  MODEL_CATALOGS,
};
