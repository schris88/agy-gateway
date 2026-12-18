const config = require('../config');
const logger = require('../logger');
const { normalizeCursorMessage, applyNormalizedEvent } = require('./normalize');

function loadSdk() {
  try {
    return require('@cursor/sdk');
  } catch (err) {
    throw new Error(
      'Cursor SDK (@cursor/sdk) ist nicht installiert. Bitte `npm install @cursor/sdk` im Gateway-Verzeichnis ausführen.',
    );
  }
}

/**
 * Start a Cursor SDK local agent run that mirrors CLI callback semantics.
 * Returns a handle with cancel() and stores agentId on taskState.conversationId when available.
 */
async function startCursorTask(taskState, prompt, options, onProgress, onComplete, onError) {
  const { Agent, CursorAgentError } = loadSdk();
  const apiKey = config.cursorApiKey;
  if (!apiKey) {
    throw new Error('CURSOR_API_KEY fehlt. Bitte in .env setzen, um das Cursor-Backend zu nutzen.');
  }

  const modelId = options.model || config.cursorModel;
  const model =
    modelId === 'composer-2.5-fast'
      ? { id: 'composer-2.5', params: [{ id: 'fast', value: 'true' }] }
      : { id: modelId };

  // SDK defaults to settingSources: [] — user ~/.cursor/mcp.json is NOT loaded unless opted in.
  // Inline chrome-devtools against the GUI Chromium CDP (Outlook/Teams live there).
  const mcpServers = config.cursorMcpEnabled
    ? {
        'chrome-devtools': {
          type: 'stdio',
          command: 'npx',
          args: ['-y', 'chrome-devtools-mcp@latest', '--browserUrl', config.cursorChromeCdpUrl],
        },
      }
    : undefined;

  const agentOptions = {
    apiKey,
    model,
    local: {
      cwd: config.workspaceDir,
      // Also pick up project/user MCP & rules if present on the Pi
      settingSources: ['project', 'user'],
    },
    ...(mcpServers ? { mcpServers } : {}),
  };

  let agent;
  try {
    if (options.continueConvId) {
      // Inline MCP is not persisted across resume — pass again
      agent = await Agent.resume(options.continueConvId, agentOptions);
    } else {
      agent = await Agent.create(agentOptions);
    }
    if (mcpServers) {
      logger.info(`Cursor MCP enabled: chrome-devtools → ${config.cursorChromeCdpUrl}`);
    }
  } catch (err) {
    const msg = err instanceof CursorAgentError ? err.message : err.message;
    throw new Error(`Cursor Agent Start fehlgeschlagen: ${msg}`);
  }

  taskState.agent = agent;
  if (agent.agentId || agent.id) {
    taskState.conversationId = agent.agentId || agent.id;
  }

  let run;
  try {
    run = await agent.send(prompt);
    taskState.run = run;

    if (typeof run.stream === 'function') {
      for await (const message of run.stream()) {
        if (taskState.cancelled) break;
        const normalized = normalizeCursorMessage(message);
        const events = Array.isArray(normalized) ? normalized : normalized ? [normalized] : [];
        for (const event of events) applyNormalizedEvent(taskState, event, onProgress);
      }
    }

    const result = await run.wait();
    if (taskState.cancelled) return;

    if (result?.status === 'error') {
      onError(new Error(`Cursor run failed (${result.id || 'unknown'})`));
      return;
    }

    if (!taskState.fullText && result?.result) {
      taskState.fullText = String(result.result);
    }

    const finalAnswer = (taskState.fullText || '').trim() || '✅ Task finished with no text output.';
    onComplete(finalAnswer, taskState.conversationId, { tokenUsage: taskState.tokenUsage });
  } catch (err) {
    if (taskState.cancelled) return;
    logger.error({ err }, 'Cursor SDK task failed');
    onError(err instanceof Error ? err : new Error(String(err)));
  } finally {
    taskState.exited = true;
    try {
      if (agent && typeof agent[Symbol.asyncDispose] === 'function') {
        await agent[Symbol.asyncDispose]();
      } else if (agent && typeof agent.close === 'function') {
        await agent.close();
      }
    } catch (e) {
      logger.warn(`Cursor agent dispose failed: ${e.message}`);
    }
  }
}

async function cancelCursorTask(taskState) {
  try {
    if (taskState.run && typeof taskState.run.cancel === 'function') {
      if (!taskState.run.supports || taskState.run.supports('cancel')) {
        await taskState.run.cancel();
      }
    }
  } catch (e) {
    logger.warn(`Cursor run cancel failed: ${e.message}`);
  }
  try {
    if (taskState.agent && typeof taskState.agent[Symbol.asyncDispose] === 'function') {
      await taskState.agent[Symbol.asyncDispose]();
    }
  } catch {
    // ignore
  }
}

module.exports = {
  id: 'cursor',
  kind: 'sdk',
  label: 'Cursor SDK',
  start: startCursorTask,
  cancel: cancelCursorTask,
};
