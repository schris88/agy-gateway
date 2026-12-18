const { spawn } = require('child_process');
const fs = require('fs');
const readline = require('readline');
const logger = require('./logger');
const config = require('./config');
const { getBackend, listBackends } = require('./backends');
const { applyNormalizedEvent } = require('./backends/normalize');
const { formatHumanReadableProgress } = require('./backends/progress');
const {
  resolveBackend,
  resolveModel,
  getChatBackend,
  setChatBackend,
  clearChatBackend,
  getChatModel,
  setChatModel,
  describeChatPrefs,
  BACKENDS,
} = require('./backendPrefs');

const activeTasks = new Map();
const MAX_STDERR_CHARS = 16384;

function killProcessTree(child, signal) {
  if (!child || !child.pid) return;
  if (process.platform !== 'win32') {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fallback to direct child signal if process group no longer exists
    }
  }
  try {
    child.kill(signal);
  } catch {}
}

function assertBinaryExists(backend) {
  if (backend.kind !== 'cli') return;
  const bin = backend.getBin();
  if (bin.includes('/') || bin.includes('\\')) {
    if (!fs.existsSync(bin)) {
      throw new Error(`${backend.label}: Binary nicht gefunden unter ${bin}`);
    }
  }
}

function finishTask(jid, taskState, onComplete, onError, code, stderrOutput) {
  if (activeTasks.get(jid) === taskState) activeTasks.delete(jid);
  if (taskState.cancelled) {
    logger.info(`Task for ${jid} was cancelled by user.`);
    return;
  }
  if (code === 0 && taskState.fullText) {
    onComplete(taskState.fullText.trim(), taskState.conversationId, { tokenUsage: taskState.tokenUsage });
  } else if (code === 0) {
    onComplete('✅ Task finished with no text output.', taskState.conversationId, { tokenUsage: taskState.tokenUsage });
  } else {
    logger.error(`${taskState.backendId} process exited with code ${code}: ${stderrOutput}`);
    onError(new Error(`${taskState.backendId} process exited with code ${code}. ${stderrOutput.slice(-200)}`));
  }
}

function startCliTask(backend, taskState, prompt, options, onProgress, onComplete, onError) {
  assertBinaryExists(backend);
  const bin = backend.getBin();
  const args = backend.buildArgs(prompt, options);
  logger.info(`Starting ${backend.id} for ${taskState.jid}: ${bin} ${args.join(' ')}`);

  const child = spawn(bin, args, {
    cwd: config.workspaceDir,
    env: process.env,
    detached: process.platform !== 'win32',
  });
  taskState.child = child;

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    try {
      const data = JSON.parse(line.trim());
      const event = backend.normalizeEvent(data);
      if (event) applyNormalizedEvent(taskState, event, onProgress);
    } catch {
      logger.warn({ line }, `Failed to parse JSON stream line from ${backend.id}`);
    }
  });

  let stderrOutput = '';
  child.stderr.on('data', (data) => {
    stderrOutput += data.toString();
    if (stderrOutput.length > MAX_STDERR_CHARS) stderrOutput = stderrOutput.slice(-MAX_STDERR_CHARS);
  });

  child.on('close', (code) => {
    taskState.exited = true;
    rl.close();
    finishTask(taskState.jid, taskState, onComplete, onError, code, stderrOutput);
  });

  child.on('error', (err) => {
    taskState.exited = true;
    rl.close();
    if (activeTasks.get(taskState.jid) === taskState) activeTasks.delete(taskState.jid);
    if (taskState.cancelled) return;
    logger.error({ err }, `Failed to start ${backend.id} binary for ${taskState.jid}`);
    onError(err);
  });
}

/**
 * Spawns an agent execution task (AGY / Codex / Claude CLI or Cursor SDK).
 */
function startTask(jid, prompt, options = {}, onProgress, onComplete, onError, onCancel) {
  if (activeTasks.has(jid)) {
    throw new Error('A task is already running in this chat. Please wait until it finishes or use /cancel to stop it.');
  }

  const backendId = resolveBackend(jid, options);
  const backend = getBackend(backendId);
  const model = resolveModel(jid, backendId, options);
  if (model && !options.model) options = { ...options, model };

  const taskState = {
    jid,
    prompt,
    backendId,
    model: model || null,
    child: null,
    agent: null,
    run: null,
    startTime: Date.now(),
    isGoal: !!options.isGoal,
    conversationId: null,
    lastStatusText: '',
    fullText: '',
    cancelled: false,
    exited: false,
    onCancel: onCancel || options.onCancel,
  };
  activeTasks.set(jid, taskState);

  if (backend.kind === 'sdk') {
    Promise.resolve()
      .then(() => backend.start(taskState, prompt, options, onProgress, onComplete, onError))
      .then(() => {
        if (activeTasks.get(jid) === taskState) activeTasks.delete(jid);
      })
      .catch((err) => {
        taskState.exited = true;
        if (activeTasks.get(jid) === taskState) activeTasks.delete(jid);
        if (!taskState.cancelled) onError(err instanceof Error ? err : new Error(String(err)));
      });
    return taskState;
  }

  try {
    startCliTask(backend, taskState, prompt, options, onProgress, onComplete, onError);
  } catch (err) {
    activeTasks.delete(jid);
    throw err;
  }
  return taskState;
}

function cancelTask(jid) {
  const task = activeTasks.get(jid);
  if (!task) return false;

  task.cancelled = true;
  if (activeTasks.get(jid) === task) activeTasks.delete(jid);

  if (typeof task.onCancel === 'function') {
    try {
      task.onCancel();
    } catch (e) {
      logger.warn(`Error executing task onCancel for ${jid}: ${e.message}`);
    }
  }

  if (task.backendId === 'cursor') {
    const backend = getBackend('cursor');
    Promise.resolve(backend.cancel(task)).catch((e) => logger.warn(`Cursor cancel failed: ${e.message}`));
  }

  if (task.child && !task.exited) {
    logger.info(`Killing process ${task.child.pid} for chat ${jid}`);
    killProcessTree(task.child, 'SIGTERM');
    const killTimer = setTimeout(() => {
      if (!task.exited) killProcessTree(task.child, 'SIGKILL');
    }, 2000);
    killTimer.unref?.();
  }
  return true;
}

function cancelAllTasks() {
  for (const jid of Array.from(activeTasks.keys())) cancelTask(jid);
}

function isTaskRunning(jid) {
  return activeTasks.has(jid);
}

function getActiveTask(jid) {
  return activeTasks.get(jid);
}

function getAllActiveTasks() {
  const tasks = [];
  activeTasks.forEach((task, jid) => {
    tasks.push({
      jid,
      prompt: task.prompt,
      backendId: task.backendId,
      model: task.model || null,
      isGoal: task.isGoal,
      durationMs: Date.now() - task.startTime,
      conversationId: task.conversationId,
      lastStatusText: task.lastStatusText || '',
    });
  });
  return tasks;
}

function describeBackendStatus(jid) {
  const prefs = describeChatPrefs(jid);
  const backends = listBackends();
  const activeInfo = backends.find((b) => b.id === prefs.active) || null;
  const modelPart = prefs.model ? ` · model ${prefs.model}` : '';
  const detail = activeInfo
    ? `${activeInfo.label} — ${activeInfo.detail}${modelPart}`
    : `${prefs.active}${modelPart}`;
  return {
    ...prefs,
    detail,
    ready: activeInfo ? !!activeInfo.ready : false,
    backends,
  };
}

module.exports = {
  startTask,
  cancelTask,
  cancelAllTasks,
  isTaskRunning,
  getActiveTask,
  getAllActiveTasks,
  resolveBackend,
  resolveModel,
  getChatBackend,
  setChatBackend,
  clearChatBackend,
  getChatModel,
  setChatModel,
  describeBackendStatus,
  formatHumanReadableProgress,
  BACKENDS,
};
