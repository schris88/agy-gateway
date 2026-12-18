const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const childProcess = require('node:child_process');

// Isolate test artifacts in a temporary directory before loading project modules
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-gateway-test-'));
const testAuthDir = path.join(tempRoot, 'auth');
const testTmpDir = path.join(tempRoot, 'tmp');
const testHomeDir = path.join(tempRoot, 'home');
fs.mkdirSync(testAuthDir, { recursive: true });
fs.mkdirSync(testTmpDir, { recursive: true });
fs.mkdirSync(testHomeDir, { recursive: true });

process.env.AUTH_DIR = testAuthDir;
process.env.TMP_DIR = testTmpDir;
process.env.LOG_LEVEL = 'silent';
process.env.WHATSAPP_ALLOW_SELF = 'true';
process.env.WHATSAPP_ALLOW_GROUPS = 'false';
process.env.WHATSAPP_ALLOWED_NUMBERS = '';

const config = require('../src/config');
const { markdownToWhatsApp, splitMessage } = require('../src/formatter');
const { isJidAllowed, sanitizeFilename, getMimeType } = require('../src/gateway');
const {
  parseRateLimitWaitTime,
  formatWaitDuration,
  extractImagePaths,
  findGeneratedFilesForTask
} = require('../src/commandHandler');
const scheduler = require('../src/scheduler');
const { app, getDashboardToken, setConnectionStatus } = require('../src/webServer');

test.after(() => {
  scheduler.resetSchedulerForTests();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

// ─── formatter.js ────────────────────────────────────────────────────────────
test('markdownToWhatsApp preserves $& and $1 inside code blocks and inline code', () => {
  const input = 'Use `$&` and `$1` in awk:\n```bash\necho "$& $1 $` $\'"\n```';
  const out = markdownToWhatsApp(input);
  assert.ok(out.includes('`$&`'));
  assert.ok(out.includes('`$1`'));
  assert.ok(out.includes('echo "$& $1 $` $\'"'));
});

test('markdownToWhatsApp converts bold, italic, and links properly', () => {
  const input = '# Header\n**bold** and *italic* and [Docs](https://example.com)';
  const out = markdownToWhatsApp(input);
  assert.ok(out.includes('*Header*'));
  assert.ok(out.includes('*bold*'));
  assert.ok(out.includes('_italic_'));
  assert.ok(out.includes('Docs (https://example.com)'));
});

test('splitMessage closes and reopens code fences across chunks', () => {
  const longLines = Array.from({ length: 20 }, (_, i) => `const line_${i} = "abcdefghij";`).join('\n');
  const input = `\`\`\`js\n${longLines}\n\`\`\``;
  const chunks = splitMessage(input, 120);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    const fenceCount = (chunk.match(/```/g) || []).length;
    assert.equal(fenceCount % 2, 0, `Unbalanced code fence in chunk:\n${chunk}`);
  }
});

// ─── gateway.js ──────────────────────────────────────────────────────────────
test('isJidAllowed handles self-chat JID/LID, blocks external fromMe, and prevents short-number substring match', () => {
  const meUser = { id: '491701234567:12@s.whatsapp.net', lid: '123456789012345@lid' };

  // Self-chat via phone JID and LID
  assert.equal(isJidAllowed('491701234567@s.whatsapp.net', true, meUser), true);
  assert.equal(isJidAllowed('123456789012345@lid', true, meUser), true);

  // Own message in someone else's chat must never trigger
  assert.equal(isJidAllowed('491709999999@s.whatsapp.net', true, meUser), false);

  // Groups blocked by default
  assert.equal(isJidAllowed('120363000000000@g.us', false, meUser), false);

  // External whitelist checks
  const prevNums = [...config.whatsappAllowedNumbers];
  const prevGroups = config.whatsappAllowGroups;
  try {
    config.whatsappAllowedNumbers = ['491761234567'];
    assert.equal(isJidAllowed('491761234567@s.whatsapp.net', false, meUser), true);
    // Short number should NOT substring-match
    assert.equal(isJidAllowed('567@s.whatsapp.net', false, meUser), false);
    assert.equal(isJidAllowed('491760000000@s.whatsapp.net', false, meUser), false);

    // Group exact matching when groups enabled
    config.whatsappAllowGroups = true;
    config.whatsappAllowedNumbers = ['120363111222333'];
    assert.equal(isJidAllowed('120363111222333@g.us', false, meUser), true);
    assert.equal(isJidAllowed('120363111222333999@g.us', false, meUser), false);
  } finally {
    config.whatsappAllowedNumbers = prevNums;
    config.whatsappAllowGroups = prevGroups;
  }
});

test('sanitizeFilename strips traversal paths and getMimeType resolves common extensions', () => {
  assert.equal(sanitizeFilename('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeFilename('..\\..\\secret file?.pdf'), 'secret_file_.pdf');
  assert.equal(sanitizeFilename('..'), 'document');

  assert.equal(getMimeType('/tmp/report.pdf'), 'application/pdf');
  assert.equal(getMimeType('/tmp/data.csv'), 'text/csv');
  assert.equal(getMimeType('/tmp/archive.unknownext'), 'application/octet-stream');
});

// ─── commandHandler.js ───────────────────────────────────────────────────────
test('parseRateLimitWaitTime avoids port 4290 false positives and formatWaitDuration handles 60000ms', () => {
  assert.equal(parseRateLimitWaitTime('Server listening on port 4290').isRateLimit, false);
  assert.equal(parseRateLimitWaitTime('HTTP status 429: Too Many Requests').isRateLimit, true);
  assert.equal(parseRateLimitWaitTime('RESOURCE_EXHAUSTED quota exceeded').isRateLimit, true);

  assert.equal(formatWaitDuration(60000), '1 minute');
  assert.equal(formatWaitDuration(120000), '2 minutes');
  assert.equal(formatWaitDuration(90000), '1m 30s');
  assert.equal(formatWaitDuration(45000), '45 seconds');
});

test('extractImagePaths ignores incoming whatsapp_ images and includes generated ones', () => {
  const incomingImg = path.join(testTmpDir, 'whatsapp_img_123.jpg');
  const generatedImg = path.join(testTmpDir, 'generated_chart.png');
  fs.writeFileSync(incomingImg, 'fake');
  fs.writeFileSync(generatedImg, 'fake');

  const text = `Analyzed ![in](${incomingImg}) and created ${generatedImg}`;
  const found = extractImagePaths(text);
  assert.equal(found.includes(incomingImg), false);
  assert.equal(found.includes(generatedImg), true);
});

test('findGeneratedFilesForTask scans ~/.gemini/antigravity/brain/<convId> and scratch/', (t) => {
  const convId = 'conv-test-123';
  const scratchDir = path.join(testHomeDir, '.gemini', 'antigravity', 'brain', convId, 'scratch');
  const sysDir = path.join(testHomeDir, '.gemini', 'antigravity', 'brain', convId, '.system_generated');
  fs.mkdirSync(scratchDir, { recursive: true });
  fs.mkdirSync(sysDir, { recursive: true });

  const outPdf = path.join(scratchDir, 'summary.pdf');
  const outPng = path.join(scratchDir, 'plot.png');
  const ignoredFile = path.join(sysDir, 'internal.txt');
  fs.writeFileSync(outPdf, 'pdf');
  fs.writeFileSync(outPng, 'png');
  fs.writeFileSync(ignoredFile, 'skip');

  t.mock.method(os, 'homedir', () => testHomeDir);
  const res = findGeneratedFilesForTask(convId, Date.now() - 5000);
  assert.ok(res.documents.includes(outPdf));
  assert.ok(res.images.includes(outPng));
  assert.equal(res.documents.includes(ignoredFile), false);
});

// ─── scheduler.js ────────────────────────────────────────────────────────────
test('scheduler deduplicates loadReminders, handles >24.85d delays, and scopes cancel by JID', () => {
  scheduler.resetSchedulerForTests();
  const jidA = '1111111@s.whatsapp.net';
  const jidB = '2222222@s.whatsapp.net';
  const mockGateway = { sendMessage: async () => {} };

  // >24.85 days (30d) must not throw or fire immediately
  const longRem = scheduler.addReminder(jidA, '30d', 'Long reminder', mockGateway);
  assert.equal(scheduler.getRemindersForJid(jidA).length, 1);

  // JID-scoped cancel: wrong JID cannot cancel
  assert.equal(scheduler.cancelReminder(longRem.id, jidB), false);
  assert.equal(scheduler.cancelReminder(longRem.id, jidA), true);

  // Repeated loadReminders calls must not duplicate existing active reminders
  scheduler.addReminder(jidA, '10m', 'Persisted reminder', mockGateway);
  scheduler.loadReminders(mockGateway);
  scheduler.loadReminders(mockGateway);
  assert.equal(scheduler.getRemindersForJid(jidA).length, 1);

  scheduler.resetSchedulerForTests();
});

// ─── agyRunner.js ────────────────────────────────────────────────────────────
test('cancelTask + immediate restart does not let old process close evict new task', () => {
  const spawnedChildren = [];
  const origSpawn = childProcess.spawn;
  childProcess.spawn = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.pid = 10000 + spawnedChildren.length;
    child.kill = () => {};
    spawnedChildren.push(child);
    return child;
  };

  try {
    const runnerPath = require.resolve('../src/agyRunner');
    delete require.cache[runnerPath];
    const agyRunner = require('../src/agyRunner');

    const jid = 'race@s.whatsapp.net';
    agyRunner.startTask(jid, 'first task', {}, () => {}, () => {}, () => {}, () => {});
    assert.equal(agyRunner.isTaskRunning(jid), true);

    // Cancel first task, immediately start second task before first child exits
    assert.equal(agyRunner.cancelTask(jid), true);
    const secondTask = agyRunner.startTask(jid, 'second task', {}, () => {}, () => {}, () => {}, () => {});
    assert.equal(agyRunner.isTaskRunning(jid), true);

    // Old child emits close late — must NOT evict secondTask
    spawnedChildren[0].emit('close', 143);
    assert.equal(agyRunner.isTaskRunning(jid), true);
    assert.equal(agyRunner.getActiveTask(jid), secondTask);

    // Clean up second task
    spawnedChildren[1].emit('close', 0);
    assert.equal(agyRunner.isTaskRunning(jid), false);
  } finally {
    childProcess.spawn = origSpawn;
    delete require.cache[require.resolve('../src/agyRunner')];
  }
});

// ─── webServer.js ────────────────────────────────────────────────────────────
test('webServer enforces X-Dashboard-Token auth on /api/task/* endpoints', async () => {
  const token = getDashboardToken();
  assert.ok(token && token.length >= 32);

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    // Unauthenticated requests must be rejected with 401
    const unauthStart = await fetch(`${baseUrl}/api/task/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'hi', jid: '123@s.whatsapp.net' })
    });
    assert.equal(unauthStart.status, 401);

    const unauthCancel = await fetch(`${baseUrl}/api/task/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jid: '123@s.whatsapp.net' })
    });
    assert.equal(unauthCancel.status, 401);

    // Authenticated cancel passes auth middleware (returns 404 for nonexistent task)
    const authCancel = await fetch(`${baseUrl}/api/task/cancel`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Dashboard-Token': token
      },
      body: JSON.stringify({ jid: '123@s.whatsapp.net' })
    });
    assert.equal(authCancel.status, 404);

    // Authenticated start when disconnected returns 503 instead of 401
    setConnectionStatus('DISCONNECTED');
    const authStart = await fetch(`${baseUrl}/api/task/start`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({ prompt: 'hi', jid: '123@s.whatsapp.net' })
    });
    assert.equal(authStart.status, 503);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('webServer exposes backend status and allows authenticated backend switch', async () => {
  const token = getDashboardToken();
  const jid = '491701234567@s.whatsapp.net';
  setConnectionStatus('CONNECTED', { name: 'Test', id: jid });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    const statusRes = await fetch(`${baseUrl}/api/status`);
    assert.equal(statusRes.status, 200);
    const status = await statusRes.json();
    assert.equal(typeof status.healthy, 'boolean');
    assert.ok(status.backend);
    assert.ok(Array.isArray(status.backend.backends));
    assert.ok(status.backend.backends.some((b) => b.id === 'agy' && typeof b.ready === 'boolean'));

    const unauth = await fetch(`${baseUrl}/api/backend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jid, backend: 'codex' }),
    });
    assert.equal(unauth.status, 401);

    assert.ok(status.backend.catalogs);
    assert.ok(Array.isArray(status.backend.catalogs.agy));
    assert.ok(Array.isArray(status.backend.catalogs.cursor));

    const setRes = await fetch(`${baseUrl}/api/backend`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Dashboard-Token': token,
      },
      body: JSON.stringify({ jid, backend: 'codex', model: 'o3' }),
    });
    assert.equal(setRes.status, 200);
    const setBody = await setRes.json();
    assert.equal(setBody.success, true);
    assert.equal(setBody.active, 'codex');
    assert.equal(setBody.chatOverride, 'codex');
    assert.equal(setBody.model, 'o3');
    assert.equal(setBody.models.codex, 'o3');

    const clearRes = await fetch(`${baseUrl}/api/backend`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Dashboard-Token': token,
      },
      body: JSON.stringify({ jid, clearBackend: true }),
    });
    assert.equal(clearRes.status, 200);
    const clearBody = await clearRes.json();
    assert.equal(clearBody.success, true);
    assert.equal(clearBody.chatOverride, null);
    assert.equal(clearBody.active, config.agentBackend);
  } finally {
    setConnectionStatus('DISCONNECTED');
    await new Promise((resolve) => server.close(resolve));
  }
});
