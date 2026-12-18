const config = require('../config');
const { normalizeAgyEvent } = require('./normalize');

function buildArgs(prompt, options = {}) {
  const args = ['--output-format', 'stream-json', '--dangerously-skip-permissions'];
  if (options.effort) args.push('--effort', options.effort);
  if (options.mode) args.push('--mode', options.mode);
  if (options.model) args.push('--model', options.model);
  if (options.continueConvId) args.push('--conversation', options.continueConvId);
  args.push('-p', prompt);
  return args;
}

module.exports = {
  id: 'agy',
  kind: 'cli',
  label: 'AGY (Antigravity)',
  getBin: () => config.agyBinPath,
  buildArgs,
  normalizeEvent: normalizeAgyEvent,
};
