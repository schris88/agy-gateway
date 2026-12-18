const config = require('../config');
const { normalizeClaudeEvent } = require('./normalize');

function buildArgs(prompt, options = {}) {
  const args = ['-p', prompt, '--output-format', 'stream-json', '--dangerously-skip-permissions'];
  if (options.model) args.push('--model', options.model);
  if (options.continueConvId) args.push('--resume', options.continueConvId);
  // Best-effort plan mode mapping when Claude CLI supports it.
  if (options.mode === 'plan') args.push('--permission-mode', 'plan');
  return args;
}

module.exports = {
  id: 'claude',
  kind: 'cli',
  label: 'Claude Code CLI',
  getBin: () => config.claudeBinPath,
  buildArgs,
  normalizeEvent: normalizeClaudeEvent,
};
