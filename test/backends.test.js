const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const agyBackend = require('../src/backends/agy');
const codexBackend = require('../src/backends/codex');
const claudeBackend = require('../src/backends/claude');
const {
  normalizeAgyEvent,
  normalizeCodexEvent,
  normalizeClaudeEvent,
  applyNormalizedEvent,
} = require('../src/backends/normalize');

test('agy argv builder keeps stream-json and permissions skip', () => {
  const args = agyBackend.buildArgs('hello', {
    effort: 'high',
    mode: 'plan',
    model: 'gemini',
    continueConvId: 'conv-1',
  });
  assert.deepEqual(args.slice(0, 3), ['--output-format', 'stream-json', '--dangerously-skip-permissions']);
  assert.ok(args.includes('--effort') && args.includes('high'));
  assert.ok(args.includes('--mode') && args.includes('plan'));
  assert.ok(args.includes('--model') && args.includes('gemini'));
  assert.ok(args.includes('--conversation') && args.includes('conv-1'));
  assert.equal(args.at(-2), '-p');
  assert.equal(args.at(-1), 'hello');
});

test('codex argv builder uses exec --json and sandbox bypass', () => {
  const args = codexBackend.buildArgs('fix it', { model: 'o3' });
  assert.equal(args[0], 'exec');
  assert.ok(args.includes('--json'));
  assert.ok(args.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.ok(args.includes('-m') && args.includes('o3'));
  assert.equal(args.at(-1), 'fix it');
});

test('claude argv builder uses print stream-json', () => {
  const args = claudeBackend.buildArgs('hi', { model: 'sonnet', continueConvId: 's1' });
  assert.equal(args[0], '-p');
  assert.equal(args[1], 'hi');
  assert.ok(args.includes('--output-format') && args.includes('stream-json'));
  assert.ok(args.includes('--dangerously-skip-permissions'));
  assert.ok(args.includes('--resume') && args.includes('s1'));
});

test('normalize AGY stream events', () => {
  assert.deepEqual(normalizeAgyEvent({ event: 'init', conversation_id: 'c1' }), {
    type: 'init',
    conversationId: 'c1',
  });
  assert.deepEqual(
    normalizeAgyEvent({
      event: 'step_update',
      step_update: {
        state: 'ACTIVE',
        step_type: 'tool',
        tool_name: 'run_command',
        tool_info: { parameters: { CommandLine: 'git status' } },
      },
    }),
    { type: 'tool', toolName: 'run_command', params: { CommandLine: 'git status' } },
  );
  assert.deepEqual(
    normalizeAgyEvent({ event: 'result', result: { response: 'done', usage: { total: 3 } } }),
    { type: 'result', text: 'done', tokenUsage: { total: 3 } },
  );
});

test('normalize Codex and Claude JSONL events', () => {
  assert.deepEqual(normalizeCodexEvent({ type: 'thread.started', thread_id: 't1' }), {
    type: 'init',
    conversationId: 't1',
  });
  assert.deepEqual(
    normalizeCodexEvent({
      type: 'item.completed',
      item: { type: 'agent_message', text: 'hello' },
    }),
    { type: 'text_delta', text: 'hello' },
  );
  assert.deepEqual(normalizeClaudeEvent({ type: 'system', session_id: 'sess' }), {
    type: 'init',
    conversationId: 'sess',
  });
  assert.deepEqual(
    normalizeClaudeEvent({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'yo' } }),
    { type: 'text_delta', text: 'yo' },
  );
});

test('applyNormalizedEvent updates task state and progress', () => {
  const state = { cancelled: false, fullText: '', lastStatusText: '', conversationId: null };
  const progress = [];
  applyNormalizedEvent(state, { type: 'init', conversationId: 'abc' }, (m) => progress.push(m));
  assert.equal(state.conversationId, 'abc');
  applyNormalizedEvent(
    state,
    { type: 'tool', toolName: 'run_command', params: { CommandLine: 'git status' } },
    (m) => progress.push(m),
  );
  assert.equal(progress.length, 1);
  applyNormalizedEvent(state, { type: 'text_delta', text: 'Hi' }, () => {});
  applyNormalizedEvent(state, { type: 'result', text: 'Final', tokenUsage: { n: 1 } }, () => {});
  assert.equal(state.fullText, 'Final');
  assert.deepEqual(state.tokenUsage, { n: 1 });
});

test('chat backend override beats env default and persists', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-backend-prefs-'));
  const prevAuth = process.env.AUTH_DIR;
  const prevBackend = process.env.AGENT_BACKEND;
  const prevCursorModel = process.env.CURSOR_MODEL;
  process.env.AUTH_DIR = tmp;
  process.env.AGENT_BACKEND = 'agy';
  process.env.CURSOR_MODEL = 'auto';

  // Re-require modules with fresh env
  delete require.cache[require.resolve('../src/config')];
  delete require.cache[require.resolve('../src/modelsCatalog')];
  delete require.cache[require.resolve('../src/backendPrefs')];
  const prefs = require('../src/backendPrefs');

  assert.equal(prefs.resolveBackend('jid-1'), 'agy');
  assert.equal(prefs.setChatBackend('jid-1', 'codex'), 'codex');
  assert.equal(prefs.resolveBackend('jid-1'), 'codex');
  assert.equal(prefs.getChatBackend('jid-1'), 'codex');

  prefs.setChatModel('jid-1', 'codex', 'o3');
  assert.equal(prefs.getChatModel('jid-1', 'codex'), 'o3');
  assert.equal(prefs.resolveModel('jid-1', 'codex'), 'o3');

  prefs.setChatBackend('jid-1', 'cursor');
  assert.equal(prefs.resolveModel('jid-1', 'cursor'), 'auto');
  prefs.setChatModel('jid-1', 'cursor', 'composer-2.5');
  assert.equal(prefs.resolveModel('jid-1', 'cursor'), 'composer-2.5');

  const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'backend_prefs.json'), 'utf8'));
  assert.equal(saved['jid-1'].backend, 'cursor');
  assert.equal(saved['jid-1'].models.codex, 'o3');
  assert.equal(saved['jid-1'].models.cursor, 'composer-2.5');

  assert.throws(() => prefs.setChatBackend('jid-1', 'nope'), /Unknown backend/);
  prefs.clearChatBackend('jid-1');
  assert.equal(prefs.resolveBackend('jid-1'), 'agy');

  // Self-chat LID must resolve to the same prefs as phone JID (dashboard vs WhatsApp)
  prefs.setSelfChatAliases(['4917643318140@s.whatsapp.net', '167087146332305@lid']);
  prefs.setChatBackend('4917643318140@s.whatsapp.net', 'cursor');
  assert.equal(prefs.resolveBackend('167087146332305@lid'), 'cursor');
  assert.equal(prefs.prefsKey('167087146332305@lid'), '4917643318140@s.whatsapp.net');

  process.env.AUTH_DIR = prevAuth;
  process.env.AGENT_BACKEND = prevBackend;
  process.env.CURSOR_MODEL = prevCursorModel;
  delete require.cache[require.resolve('../src/config')];
  delete require.cache[require.resolve('../src/modelsCatalog')];
  delete require.cache[require.resolve('../src/backendPrefs')];
});
