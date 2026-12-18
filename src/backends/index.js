const agy = require('./agy');
const codex = require('./codex');
const claude = require('./claude');
const cursor = require('./cursor');
const { parseBackend, BACKENDS } = require('../config');

const registry = Object.fromEntries([agy, codex, claude, cursor].map((b) => [b.id, b]));

function getBackend(name) {
  const id = parseBackend(name);
  const backend = registry[id];
  if (!backend) throw new Error(`Unknown agent backend: ${name}`);
  return backend;
}

function listBackends() {
  return BACKENDS.map((id) => {
    const b = registry[id];
    return { id, kind: b.kind, label: b.label };
  });
}

module.exports = {
  getBackend,
  listBackends,
  registry,
  BACKENDS,
};
