const { formatHumanReadableProgress } = require('./progress');

/**
 * Apply a normalized event to task state and optionally emit progress.
 * @returns {'progress'|'text'|'done'|null}
 */
function applyNormalizedEvent(taskState, event, onProgress) {
  if (!event || taskState.cancelled) return null;

  if (event.type === 'init' && event.conversationId) {
    taskState.conversationId = event.conversationId;
    return null;
  }

  if (event.type === 'tool') {
    const statusMsg = formatHumanReadableProgress(event.toolName, event.params || {});
    if (statusMsg && statusMsg !== taskState.lastStatusText) {
      taskState.lastStatusText = statusMsg;
      if (onProgress) onProgress(statusMsg);
      return 'progress';
    }
    return null;
  }

  if (event.type === 'text_delta' && event.text) {
    taskState.fullText += event.text;
    return 'text';
  }

  if (event.type === 'result') {
    if (event.text != null && String(event.text).length) {
      taskState.fullText = String(event.text);
    }
    if (event.tokenUsage) taskState.tokenUsage = event.tokenUsage;
    return 'done';
  }

  return null;
}

/** Normalize AGY stream-json events. */
function normalizeAgyEvent(data) {
  if (!data || typeof data !== 'object') return null;

  if (data.event === 'init' && data.conversation_id) {
    return { type: 'init', conversationId: data.conversation_id };
  }

  if (data.event === 'step_update' && data.step_update) {
    const step = data.step_update;
    if (step.state === 'ACTIVE' && step.step_type === 'tool') {
      return {
        type: 'tool',
        toolName: step.tool_name || step.tool_info?.name || 'unknown tool',
        params: step.tool_info?.parameters || {},
      };
    }
    if (step.text_delta) return { type: 'text_delta', text: step.text_delta };
  }

  if (data.event === 'result' && data.result) {
    return {
      type: 'result',
      text: data.result.response || '',
      tokenUsage: data.result.usage || data.result.token_usage || null,
    };
  }

  return null;
}

/** Normalize Codex `codex exec --json` JSONL events. */
function normalizeCodexEvent(data) {
  if (!data || typeof data !== 'object') return null;
  const type = data.type || data.event;

  if (type === 'thread.started' && (data.thread_id || data.threadId)) {
    return { type: 'init', conversationId: data.thread_id || data.threadId };
  }
  if ((type === 'session.created' || type === 'thread.created') && (data.session_id || data.id)) {
    return { type: 'init', conversationId: data.session_id || data.id };
  }

  if (type === 'item.started' || type === 'item.updated') {
    const item = data.item || {};
    if (item.type === 'command_execution' || item.type === 'tool_call' || item.type === 'function_call') {
      return {
        type: 'tool',
        toolName: item.type === 'command_execution' ? 'command_execution' : item.name || item.tool || 'tool',
        params: {
          CommandLine: item.command || item.cmd,
          command: item.command || item.cmd,
          ...(item.arguments || item.params || {}),
        },
      };
    }
  }

  if (type === 'item.completed') {
    const item = data.item || {};
    if (item.type === 'agent_message' && (item.text || item.content)) {
      return { type: 'text_delta', text: item.text || item.content };
    }
    if (item.type === 'message' && item.role === 'assistant') {
      const text = typeof item.content === 'string' ? item.content : item.text || '';
      if (text) return { type: 'text_delta', text };
    }
  }

  if (type === 'message' && data.role === 'assistant' && data.text) {
    return { type: 'text_delta', text: data.text };
  }

  if (type === 'agent_message' && data.text) {
    return { type: 'text_delta', text: data.text };
  }

  if (type === 'turn.completed' || type === 'task.complete' || type === 'result') {
    return {
      type: 'result',
      text: data.message || data.text || data.result || undefined,
      tokenUsage: data.usage || data.token_usage || null,
    };
  }

  return null;
}

/** Normalize Claude Code `--output-format stream-json` events. */
function normalizeClaudeEvent(data) {
  if (!data || typeof data !== 'object') return null;
  const type = data.type;

  if (type === 'system' && data.session_id) {
    return { type: 'init', conversationId: data.session_id };
  }

  if (type === 'assistant' && data.message?.content) {
    const blocks = Array.isArray(data.message.content) ? data.message.content : [];
    for (const block of blocks) {
      if (block.type === 'tool_use') {
        return { type: 'tool', toolName: block.name || 'tool', params: block.input || {} };
      }
      if (block.type === 'text' && block.text) {
        return { type: 'text_delta', text: block.text };
      }
    }
  }

  if (type === 'content_block_delta') {
    const delta = data.delta || {};
    if (delta.type === 'text_delta' && delta.text) return { type: 'text_delta', text: delta.text };
  }

  if (type === 'content_block_start' && data.content_block?.type === 'tool_use') {
    return {
      type: 'tool',
      toolName: data.content_block.name || 'tool',
      params: data.content_block.input || {},
    };
  }

  if (type === 'result') {
    return {
      type: 'result',
      text: data.result || data.content || '',
      tokenUsage: data.usage || null,
    };
  }

  return null;
}

/** Normalize Cursor SDK stream messages. */
function normalizeCursorMessage(message) {
  if (!message || typeof message !== 'object') return null;

  if (message.type === 'assistant' && message.message?.content) {
    const events = [];
    for (const block of message.message.content) {
      if (block.type === 'text' && block.text) events.push({ type: 'text_delta', text: block.text });
      if (block.type === 'tool_use' || block.type === 'tool-call') {
        events.push({
          type: 'tool',
          toolName: block.name || block.toolName || 'tool',
          params: block.input || block.arguments || {},
        });
      }
    }
    return events;
  }

  if (message.type === 'tool_call' || message.type === 'tool-call') {
    return {
      type: 'tool',
      toolName: message.name || message.toolName || 'tool',
      params: message.arguments || message.input || {},
    };
  }

  if (message.type === 'result' || message.status === 'finished') {
    return {
      type: 'result',
      text: message.result || message.text || undefined,
      tokenUsage: message.usage || null,
    };
  }

  return null;
}

module.exports = {
  applyNormalizedEvent,
  normalizeAgyEvent,
  normalizeCodexEvent,
  normalizeClaudeEvent,
  normalizeCursorMessage,
};
