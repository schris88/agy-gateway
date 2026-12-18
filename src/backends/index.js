const fs = require('fs');
const agy = require('./agy');
const codex = require('./codex');
const claude = require('./claude');
const cursor = require('./cursor');
const config = require('../config');
const { parseBackend, BACKENDS } = require('../config');

const registry = Object.fromEntries([agy, codex, claude, cursor].map((b) => [b.id, b]));

function getBackend(name) {
  const id = parseBackend(name);
  const backend = registry[id];
  if (!backend) throw new Error(`Unknown agent backend: ${name}`);
  return backend;
}

function describeAvailability(backend) {
  if (backend.kind === 'cli') {
    const bin = backend.getBin();
    const ready = !!(bin && fs.existsSync(bin));
    return {
      id: backend.id,
      kind: backend.kind,
      label: backend.label,
      ready,
      detail: ready ? bin : `${bin || backend.id} not found`,
    };
  }

  let sdkOk = false;
  try {
    require.resolve('@cursor/sdk');
    sdkOk = true;
  } catch {
    // optional until cursor backend is used
  }
  const keyOk = !!config.cursorApiKey;
  const ready = sdkOk && keyOk;
  let detail = `model ${config.cursorModel}`;
  if (!sdkOk) detail = '@cursor/sdk missing';
  else if (!keyOk) detail = 'CURSOR_API_KEY missing';
  return {
    id: backend.id,
    kind: backend.kind,
    label: backend.label,
    ready,
    detail,
  };
}

function listBackends() {
  return BACKENDS.map((id) => describeAvailability(registry[id]));
}

module.exports = {
  getBackend,
  listBackends,
  describeAvailability,
  registry,
  BACKENDS,
};
