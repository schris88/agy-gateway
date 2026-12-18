const config = require('../config');
const { normalizeCodexEvent } = require('./normalize');

function buildArgs(prompt, options = {}) {
  const args = [
    'exec',
    '--json',
    '--dangerously-bypass-approvals-and-sandbox',
    '-C',
    config.workspaceDir,
  ];
  if (options.model) args.push('-m', options.model);
  if (options.continueConvId) {
    // Resume previous Codex thread when conversation id is known.
    args.push('resume', options.continueConvId, prompt);
    return args;
  }
  args.push(prompt);
  return args;
}

module.exports = {
  id: 'codex',
  kind: 'cli',
  label: 'Codex CLI',
  getBin: () => config.codexBinPath,
  buildArgs,
  normalizeEvent: normalizeCodexEvent,
};
