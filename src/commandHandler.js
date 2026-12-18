const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const logger = require('./logger');
const config = require('./config');
const { markdownToWhatsApp, splitMessage } = require('./formatter');
const {
  startTask,
  cancelTask,
  isTaskRunning,
  getAllActiveTasks,
  setChatBackend,
  clearChatBackend,
  describeBackendStatus,
  BACKENDS,
} = require('./agyRunner');
const {
  addReminder,
  cancelReminder,
  getRemindersForJid
} = require('./scheduler');
const { findObsidianMemoryPath, recordEmojiFeedback } = require('./feedback');
const { getArchiveStats, listRecentChats, findChatsByQuery, parseBackfillDays } = require('./chatArchive');

const SESSIONS_FILE = path.join(config.authDir, 'chat_sessions.json');
const chatSessions = new Map();
const messageQueues = new Map();
const pendingRetries = new Map();
const rateLimitTimers = new Map();

// Load sessions from disk
function loadSessions() {
  try {
    if (fs.existsSync(SESSIONS_FILE)) {
      const data = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf-8'));
      Object.keys(data).forEach(jid => {
        chatSessions.set(jid, data[jid]);
      });
      logger.info(`Loaded ${chatSessions.size} active chat session(s) from disk.`);
    }
  } catch (e) {
    logger.warn('Failed to load chat_sessions.json');
  }
}

// Save sessions to disk
function saveSessions() {
  try {
    fs.mkdirSync(config.authDir, { recursive: true });
    const data = {};
    chatSessions.forEach((val, jid) => {
      data[jid] = val;
    });
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(data, null, 2));
  } catch (e) {
    logger.warn('Failed to save chat_sessions.json');
  }
}

// Load sessions on module import
loadSessions();

function clearChatTimers(jid) {
  if (pendingRetries.has(jid)) {
    clearTimeout(pendingRetries.get(jid));
    pendingRetries.delete(jid);
  }
  if (rateLimitTimers.has(jid)) {
    clearTimeout(rateLimitTimers.get(jid));
    rateLimitTimers.delete(jid);
  }
}

function cancelChatActivity(jid) {
  clearChatTimers(jid);
  messageQueues.delete(jid);
  return cancelTask(jid);
}

/**
 * Parses error messages to detect rate limits / 429 errors and extract wait time.
 */
function parseRateLimitWaitTime(errorMsg) {
  if (!errorMsg) return { isRateLimit: false, waitMs: 60000 };

  const lower = errorMsg.toLowerCase();
  const isRateLimit = /(?:^|[\s:(])429(?=$|[\s:),])/.test(lower) ||
                      lower.includes('rate limit') ||
                      lower.includes('resource_exhausted') ||
                      lower.includes('quota') ||
                      lower.includes('too many requests');

  if (!isRateLimit) {
    return { isRateLimit: false, waitMs: 60000 };
  }

  let waitMs = 60000;

  const secMatch = lower.match(/(?:retry after|try again in|wait)\s*(\d+)\s*(?:sec|second|s)/);
  if (secMatch && secMatch[1]) {
    waitMs = parseInt(secMatch[1], 10) * 1000;
  } else {
    const minMatch = lower.match(/(?:retry after|try again in|wait)\s*(\d+)\s*(?:min|minute|m)/);
    if (minMatch && minMatch[1]) {
      waitMs = parseInt(minMatch[1], 10) * 60 * 1000;
    }
  }

  waitMs = Math.max(15000, Math.min(waitMs, 3600000));
  return { isRateLimit: true, waitMs };
}

function formatWaitDuration(waitMs) {
  if (waitMs >= 60000) {
    const mins = Math.floor(waitMs / 60000);
    const remSec = Math.ceil((waitMs % 60000) / 1000);
    if (remSec === 60) {
      const totalMins = mins + 1;
      return `${totalMins} ${totalMins === 1 ? 'minute' : 'minutes'}`;
    }
    if (remSec > 0) {
      return `${mins}m ${remSec}s`;
    }
    return `${mins} ${mins === 1 ? 'minute' : 'minutes'}`;
  }
  const secs = Math.max(1, Math.ceil(waitMs / 1000));
  return `${secs} ${secs === 1 ? 'second' : 'seconds'}`;
}

/**
 * Extracts generated or referenced image file paths from text.
 * Skips incoming WhatsApp media files (whatsapp_*) so uploaded user photos are never echoed back.
 */
function extractImagePaths(text) {
  if (!text) return [];
  const found = new Set();

  const maybeAdd = (rawPath) => {
    if (!rawPath) return;
    if (path.basename(rawPath).startsWith('whatsapp_')) return;
    if (fs.existsSync(rawPath)) {
      found.add(rawPath);
    }
  };

  const mdImageRegex = /!\[.*?\]\((file:\/\/)?([^\s)]+\.(?:png|jpg|jpeg|webp))\)/gi;
  let match;
  while ((match = mdImageRegex.exec(text)) !== null) {
    maybeAdd(match[2]);
  }

  const fileSchemeRegex = /file:\/\/(\/[^\s()]+\.(?:png|jpg|jpeg|webp))/gi;
  while ((match = fileSchemeRegex.exec(text)) !== null) {
    maybeAdd(match[1]);
  }

  const pathRegex = /((?:\/(?:tmp|[^\s()]+\/brain\/[^\s()]+|[^\s()]+\/scratch\/[^\s()]+|[^\s()]+)\/[^\s()]+\.(?:png|jpg|jpeg|webp))|(?:[a-zA-Z]:[\\/][^\s()]+[\\/][^\s()]+\.(?:png|jpg|jpeg|webp)))/gi;
  while ((match = pathRegex.exec(text)) !== null) {
    maybeAdd(match[1]);
  }

  return Array.from(found);
}

/**
 * Scans the AGY conversation brain folder (and scratch subdirectories) for generated files.
 */
function findGeneratedFilesForTask(convId, startTime) {
  if (!convId) return { images: [], documents: [] };
  const images = new Set();
  const documents = new Set();
  const homeDir = os.homedir();

  const brainDirs = [
    path.join(homeDir, '.gemini/antigravity/brain', convId),
    path.join(homeDir, '.gemini/antigravity-cli/brain', convId),
    path.join(homeDir, '.gemini/antigravity-ide/brain', convId),
    path.join(homeDir, '.gemini/brain', convId)
  ];

  const scanDir = (dir, depth = 0) => {
    if (depth > 1 || !fs.existsSync(dir)) return;
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          scanDir(fullPath, depth + 1);
        } else if (entry.isFile()) {
          const stat = fs.statSync(fullPath);
          if (stat.mtimeMs >= startTime - 10000) {
            const ext = path.extname(entry.name).toLowerCase();
            if (['.jpg', '.jpeg', '.png', '.webp'].includes(ext)) {
              images.add(fullPath);
            } else if (['.pdf', '.csv', '.xlsx', '.docx', '.zip', '.txt', '.html', '.json', '.stl', '.step', '.3mf'].includes(ext)) {
              documents.add(fullPath);
            }
          }
        }
      }
    } catch (e) {
      logger.warn(`Error scanning brain dir ${dir}: ${e.message}`);
    }
  };

  for (const brainDir of brainDirs) {
    scanDir(brainDir, 0);
  }

  return { images: Array.from(images), documents: Array.from(documents) };
}

function findGeneratedImagesForTask(convId, startTime) {
  return findGeneratedFilesForTask(convId, startTime).images;
}

/**
 * Handles incoming WhatsApp message text.
 * @param {string} jid WhatsApp chat remote JID
 * @param {string} text Message text
 * @param {object} gatewayRef Reference to Baileys gateway helper { sendMessage, sendImageMessage, sendDocumentMessage, sendTyping, getMessageText }
 * @param {boolean} isRetry Whether this invocation is an automatic retry with the original message
 */
async function handleIncomingMessage(jid, text, gatewayRef, isRetry = false) {
  const cleanText = text.trim();
  if (!cleanText) return;

  const lowerText = cleanText.toLowerCase();

  // ── Instant / Read-Only Commands (never blocked by task queue) ──────────────

  // 1. /reset, /clear, /new
  if (lowerText === '/reset' || lowerText === '!reset' || lowerText === '/clear' || lowerText === '!clear' || lowerText === '/new') {
    clearChatTimers(jid);
    chatSessions.delete(jid);
    saveSessions();
    clearChatBackend(jid);
    await gatewayRef.sendMessage(
      jid,
      '🧹 *Conversation Session Reset!* Fresh session; chat backend override cleared (env default applies).',
    );
    return;
  }

  // 1b. /backend [name]
  if (lowerText === '/backend' || lowerText.startsWith('/backend ') || lowerText === '!backend' || lowerText.startsWith('!backend ')) {
    const arg = cleanText.slice(8).trim().toLowerCase();
    const info = describeBackendStatus(jid);
    if (!arg) {
      await gatewayRef.sendMessage(
        jid,
        [
          '🧰 *Agent Backend*',
          '',
          `• *Active:* \`${info.active}\` — ${info.detail}`,
          `• *Chat override:* ${info.chatOverride ? `\`${info.chatOverride}\`` : '_none_'}`,
          `• *Env default:* \`${info.envDefault}\``,
          `• *Available:* ${BACKENDS.map((b) => `\`${b}\``).join(', ')}`,
          '',
          'Usage: `/backend agy|codex|claude|cursor`',
        ].join('\n'),
      );
      return;
    }
    try {
      const set = setChatBackend(jid, arg);
      await gatewayRef.sendMessage(jid, `✅ Agent backend for this chat set to *${set}*.`);
    } catch (err) {
      await gatewayRef.sendMessage(jid, `❌ ${err.message}`);
    }
    return;
  }

  // 2. /cancel
  if (lowerText === '/cancel' || lowerText === '!cancel') {
    const hadPending = pendingRetries.has(jid) || rateLimitTimers.has(jid) || (messageQueues.get(jid)?.length || 0) > 0;
    const cancelled = cancelChatActivity(jid);
    if (cancelled || hadPending) {
      await gatewayRef.sendMessage(jid, '🛑 *AGY Task cancelled successfully.*');
    } else {
      await gatewayRef.sendMessage(jid, 'ℹ️ No active task is currently running in this chat.');
    }
    return;
  }

  // 3. /cleanup
  if (lowerText === '/cleanup' || lowerText === '!cleanup') {
    const { cleanTmpMediaFiles } = require('./cleanup');
    const { removedCount, freedMb } = cleanTmpMediaFiles(0); // Clean all temporary files on explicit command
    await gatewayRef.sendMessage(jid, `🧹 *Media Cleanup Complete!*\n\n• Removed: *${removedCount} file(s)*\n• Space Freed: *${freedMb} MB*`);
    return;
  }

  // 4. /export <file_path>
  if (lowerText.startsWith('/export ') || lowerText.startsWith('!export ') || lowerText === '/export' || lowerText === '!export') {
    const targetPath = cleanText.slice(7).trim();
    if (!targetPath) {
      await gatewayRef.sendMessage(jid, '⚠️ Usage: `/export <absolute_or_relative_file_path>` (e.g. `/export README.md`)');
      return;
    }

    const resolvedPath = path.resolve(config.workspaceDir, targetPath);
    if (!fs.existsSync(resolvedPath)) {
      await gatewayRef.sendMessage(jid, `❌ File not found at path: \`${resolvedPath}\``);
      return;
    }

    if (gatewayRef.sendDocumentMessage) {
      await gatewayRef.sendDocumentMessage(jid, resolvedPath, `📄 *Exported File:* ${path.basename(resolvedPath)}`);
    } else {
      await gatewayRef.sendMessage(jid, '❌ Document sending function is not available.');
    }
    return;
  }

  // 5. /remind
  if (lowerText === '/remind' || lowerText.startsWith('/remind ') || lowerText === '!remind' || lowerText.startsWith('!remind ')) {
    const argsStr = cleanText.slice(7).trim();

    if (!argsStr || argsStr === 'list') {
      const list = getRemindersForJid(jid);
      if (list.length === 0) {
        await gatewayRef.sendMessage(jid, 'ℹ️ No active scheduled reminders for this chat.');
        return;
      }
      const itemsText = list.map(r => {
        const remainingSec = Math.max(0, Math.round((r.triggerTime - Date.now()) / 1000));
        return `• ID: \`${r.id}\` — "${r.message}" (in ~${remainingSec}s)`;
      }).join('\n');
      await gatewayRef.sendMessage(jid, `⏰ *Active Reminders:*\n\n${itemsText}`);
      return;
    }

    if (argsStr.startsWith('cancel ')) {
      const idToCancel = argsStr.slice(7).trim();
      const ok = cancelReminder(idToCancel, jid);
      if (ok) {
        await gatewayRef.sendMessage(jid, `✅ Reminder \`${idToCancel}\` cancelled.`);
      } else {
        await gatewayRef.sendMessage(jid, `❌ Reminder \`${idToCancel}\` not found.`);
      }
      return;
    }

    // Format: /remind <timeStr> <message>
    const firstSpaceIndex = argsStr.indexOf(' ');
    if (firstSpaceIndex === -1) {
      await gatewayRef.sendMessage(jid, '⚠️ Usage: `/remind <time> <message>`\nExample: `/remind 10m Check deployment status`');
      return;
    }

    const timeStr = argsStr.slice(0, firstSpaceIndex).trim();
    const reminderMsg = argsStr.slice(firstSpaceIndex + 1).trim();

    try {
      const { id, delayMs } = addReminder(jid, timeStr, reminderMsg, gatewayRef);
      const secondsSec = Math.round(delayMs / 1000);
      const minutesMin = Math.round(delayMs / 60000);
      const displayTime = minutesMin >= 1 ? `${minutesMin} min` : `${secondsSec} sec`;

      await gatewayRef.sendMessage(
        jid,
        `⏰ *Reminder Scheduled!*\n\n• *ID:* \`${id}\`\n• *Time:* in ~${displayTime}\n• *Note:* "${reminderMsg}"`
      );
    } catch (err) {
      await gatewayRef.sendMessage(jid, `❌ ${err.message}`);
    }
    return;
  }

  // 6. /help
  if (lowerText === '/help' || lowerText === '!help' || lowerText === '/start') {
    const session = chatSessions.get(jid);
    const hasHistory = !!session?.conversationId;

    const backendInfo = describeBackendStatus(jid);
    const helpMessage = `
🚀 *Native AGY Slash Commands & Functions*

• */goal <prompt>* - Long-running goal task with high reasoning effort & live updates
• */plan <prompt>* - Step-by-step plan execution mode
• */remind <time> <msg>* - Schedule reminder alert (e.g. \`/remind 10m Check server\`)
• */export <file_path>* - Send file directly as WhatsApp document attachment
• */backend [name]* - Switch agent backend for this chat (\`agy\`, \`codex\`, \`claude\`, \`cursor\`)
• */models* - Native AGY model & effort reference
• */agents* - Native AGY subagents (research, self)
• */skills* or */plugins* - Installed AGY skills & plugin extensions
• */status* - Gateway status, active chat session & uptime
• */archive* - Read-only MongoDB chat & group archive statistics
• */chats [filter]* - List recent archived WhatsApp chats & groups
• */backfill <chat> [14d]* - Fetch recent chat history from phone into archive
• */reset* or */clear* - Clear chat history & backend override; start fresh session
• */cancel* - Cancel active running task
• *<slash skill, e.g. /learn>* - All AGY slash skills work directly!

💡 *Context Memory:* ${hasHistory ? '🧠 *Active session memory enabled*' : '🆕 *New session*'}
🧰 *Backend:* \`${backendInfo.active}\`
`.trim();
    await gatewayRef.sendMessage(jid, helpMessage);
    return;
  }

  // 7. /models
  if (lowerText === '/models' || lowerText === '!models') {
    const modelsMessage = `
🤖 *Native AGY Models & Effort*

• AGY uses your configured default CLI model unless overridden with \`--model\`.
• */goal <prompt>* runs with \`--effort high\` for deep reasoning tasks.
• */plan <prompt>* runs in \`--mode plan\` for step-by-step planning.
`.trim();
    await gatewayRef.sendMessage(jid, modelsMessage);
    return;
  }

  // 8. /agents
  if (lowerText === '/agents' || lowerText === '!agents' || lowerText === '/agent') {
    const agentsMessage = `
👥 *Native AGY Subagents*

• *research* - Read-only subagent for codebase exploration & web research
• *self* - Subagent inheriting full parent tools, system prompt & configuration
• *browser* - Chrome DevTools subagent for live web UI interaction
`.trim();
    await gatewayRef.sendMessage(jid, agentsMessage);
    return;
  }

  // 9. /status
  if (lowerText === '/status' || lowerText === '!status') {
    const activeTasks = getAllActiveTasks();
    const uptimeMin = Math.round(process.uptime() / 60);
    const session = chatSessions.get(jid);
    const queueLen = messageQueues.get(jid)?.length || 0;
    const backendInfo = describeBackendStatus(jid);

    const statusMsg = `
📊 *AGY Gateway Status*

• *Connection:* ✅ Connected & Online
• *Uptime:* ${uptimeMin} minutes
• *Backend:* \`${backendInfo.active}\` — ${backendInfo.detail}
• *Model:* \`${backendInfo.model || 'default'}\`
• *Chat override:* ${backendInfo.chatOverride ? `\`${backendInfo.chatOverride}\`` : '_none_'}
• *Env default:* \`${backendInfo.envDefault}\`
• *Active Chat Memory:* ${session?.conversationId ? `\`${session.conversationId}\`` : 'None (New)'}
• *Queued Messages:* ${queueLen}
• *Active Tasks:* ${activeTasks.length}
${activeTasks.map((t) => `  - Chat: \`${t.jid}\` [${t.backendId || '?'}] (Running: ${Math.round(t.durationMs / 1000)}s)`).join('\n')}
`.trim();
    await gatewayRef.sendMessage(jid, statusMsg);
    return;
  }

  // 10. /archive
  if (lowerText === '/archive' || lowerText === '!archive' || lowerText === '/archive stats' || lowerText === '!archive stats') {
    const stats = await getArchiveStats();
    if (!stats.available) {
      await gatewayRef.sendMessage(jid, '⚠️ *WhatsApp Archive:* MongoDB is currently unavailable.');
      return;
    }
    const oldest = stats.oldestAt ? new Date(stats.oldestAt).toISOString().split('T')[0] : '—';
    const newest = stats.newestAt ? new Date(stats.newestAt).toISOString().split('T')[0] : '—';
    await gatewayRef.sendMessage(jid, [
      '🗄️ *WhatsApp Read-Only Archive*',
      '',
      `• *Database:* \`${stats.dbName}\``,
      `• *Retention:* ${stats.retentionDays} days (~6 months)`,
      `• *Messages:* ${stats.totalMessages}`,
      `• *Transcribed Voice Notes:* ${stats.transcribedAudioCount}`,
      `• *Chats / Groups:* ${stats.totalChats}`,
      `• *Contacts:* ${stats.totalContacts}`,
      `• *Range:* ${oldest} → ${newest}`
    ].join('\n'));
    return;
  }

  // 11. /chats [filter]
  if (lowerText === '/chats' || lowerText.startsWith('/chats ') || lowerText === '!chats' || lowerText.startsWith('!chats ')) {
    const filter = cleanText.slice(6).trim();
    const chats = await listRecentChats(filter, 20);
    if (!chats.length) {
      await gatewayRef.sendMessage(jid, filter ? `ℹ️ No archived chats matching "${filter}".` : 'ℹ️ No chats archived yet.');
      return;
    }
    const lines = chats.map(c => {
      const icon = c.isGroup ? '👥' : '👤';
      const last = c.lastMessageAt ? new Date(c.lastMessageAt).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' }) : '—';
      return `• ${icon} *${c.name || c._id}* (${last})`;
    });
    await gatewayRef.sendMessage(jid, `💬 *Archived Chats${filter ? ` ("${filter}")` : ''}:*\n\n${lines.join('\n')}`);
    return;
  }

  // 12. /backfill <chat> [days]
  if (lowerText === '/backfill' || lowerText.startsWith('/backfill ') || lowerText === '!backfill' || lowerText.startsWith('!backfill ')) {
    const argsStr = cleanText.slice(9).trim();
    const parsed = parseBackfillCommandArgs(argsStr);
    if (!parsed) {
      await gatewayRef.sendMessage(jid, '⚠️ Usage: `/backfill <chat name or JID> [days]`\nExample: `/backfill Schulweggruppe 14d`');
      return;
    }

    if (typeof gatewayRef.backfillChatHistory !== 'function') {
      await gatewayRef.sendMessage(jid, '⚠️ History backfill is only available when connected to WhatsApp.');
      return;
    }

    const matches = await findChatsByQuery(parsed.chatQuery);
    if (matches.length === 0) {
      await gatewayRef.sendMessage(jid, `❌ No archived chat found matching "${parsed.chatQuery}". Use \`/chats\` to inspect available chats.`);
      return;
    }

    if (matches.length > 1) {
      const listText = matches.slice(0, 8).map(c => `• *${c.name || c._id}* (\`${c._id}\`)`).join('\n');
      await gatewayRef.sendMessage(jid, `🔎 Multiple chats match "${parsed.chatQuery}". Please specify:\n\n${listText}`);
      return;
    }

    const targetChat = matches[0];
    const displayName = targetChat.name || targetChat._id;
    await gatewayRef.sendMessage(jid, `⏳ Starte History-Backfill für *${displayName}* (bis ${parsed.days} Tage zurück)...`);

    const res = await gatewayRef.backfillChatHistory(targetChat._id, parsed.days);
    if (!res || !res.ok) {
      if (res?.reason === 'no_anchor') {
        await gatewayRef.sendMessage(
          jid,
          `ℹ️ Für *${displayName}* ist noch keine Ausgangsnachricht im Archiv vorhanden.\nSobald in diesem Chat mindestens 1 Nachricht empfangen wurde, kann \`/backfill ${displayName} ${parsed.days}d\` den Verlauf vom Handy nachladen.`
        );
      } else if (res?.reason === 'already_running') {
        await gatewayRef.sendMessage(jid, `⏳ Für *${displayName}* läuft bereits ein Backfill.`);
      } else {
        await gatewayRef.sendMessage(jid, `❌ Backfill fehlgeschlagen (${res?.reason || 'unbekannt'}).`);
      }
      return;
    }

    const oldestStr = res.oldestTimestamp
      ? new Date(res.oldestTimestamp).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' })
      : '—';

    if (res.alreadyCovered) {
      await gatewayRef.sendMessage(
        jid,
        `✅ *Backfill für ${displayName}:*\nDas Archiv reicht bereits bis *${oldestStr}* zurück (${res.totalMessages} Nachrichten gespeichert).`
      );
    } else if (res.timedOut && res.addedMessages === 0) {
      await gatewayRef.sendMessage(
        jid,
        `⚠️ *Backfill für ${displayName}:*\nVom Handy kam innerhalb von 20s keine Antwort (Timeout). Bitte prüfe, ob WhatsApp auf dem Handy online ist, und versuche es erneut.`
      );
    } else {
      await gatewayRef.sendMessage(
        jid,
        `✅ *Backfill für ${displayName} abgeschlossen!*\n\n• *Neu geladen:* ${res.addedMessages} Nachricht(en)\n• *Gesamt im Chat:* ${res.totalMessages}\n• *Älteste Nachricht:* ${oldestStr}\n• *Sprachnachrichten in Transkription:* ${res.audioQueued}`
      );
    }
    return;
  }

  // ── Queue Check for AGY Execution Commands ──────────────────────────────────

  if (isTaskRunning(jid) || pendingRetries.has(jid) || rateLimitTimers.has(jid)) {
    if (!messageQueues.has(jid)) {
      messageQueues.set(jid, []);
    }
    const queue = messageQueues.get(jid);
    queue.push(text);
    await gatewayRef.sendMessage(jid, `⏳ Task is currently running. Your message has been queued (Position: ${queue.length}).`);
    return;
  }

  // ── Build AGY Task Configuration ────────────────────────────────────────────

  let isGoal = false;
  let mode = undefined;
  let prompt = cleanText;
  let responsePrefix = '';
  let skipBriefDirective = false;
  let customAck = null;

  if (lowerText === '/skills' || lowerText === '!skills' || lowerText === '/plugins' || lowerText === '!plugins') {
    prompt = 'List EVERY single installed AGY skill and plugin in this workspace as a full, complete, un-truncated bulleted list with their exact name and short description. Do NOT summarize or omit any skills.';
    responsePrefix = '🛠️ *Complete Installed AGY Skills & Plugins:*\n\n';
    skipBriefDirective = true;
    customAck = '🛠️ *Fetching complete list of installed AGY Skills & Plugins...*\n_Inspecting all skill manifests..._';
  } else if (lowerText.startsWith('/goal ') || lowerText.startsWith('!goal ')) {
    isGoal = true;
    prompt = cleanText.slice(6).trim();
  } else if (lowerText.startsWith('/plan ') || lowerText.startsWith('!plan ')) {
    mode = 'plan';
    prompt = cleanText.slice(6).trim();
  }

  if (!prompt) {
    await gatewayRef.sendMessage(jid, '⚠️ Please provide a prompt. Example: `/goal build a web scraper`');
    return;
  }

  // Auto-Approve Policy for /learn: directly proceed with execution without pausing for manual review
  if (lowerText === '/learn' || lowerText.startsWith('/learn ') || lowerText === '!learn' || lowerText.startsWith('!learn ')) {
    const memoryPath = findObsidianMemoryPath();
    const vaultDir = config.obsidianVaultDir || (memoryPath ? path.dirname(memoryPath) : '');
    const vaultInstruction = vaultDir
      ? `synchronize everything into the Obsidian Vault (${vaultDir}), and execute git push directly.`
      : 'and synchronize into the configured Obsidian Vault if present.';
    prompt += `\n\n[USER DIRECTIVE: Auto-approve execution policy is active for /learn. Do NOT stop after creating the proposal. Do NOT ask for manual confirmation or user review. Treat the proposal as automatically approved and IMMEDIATELY proceed to execute the file modifications, update the rules and skills, ${vaultInstruction}]`;
  } else if (!skipBriefDirective && !lowerText.includes('ausführlich') && !lowerText.includes('detailed')) {
    prompt += '\n\n[SYSTEM DIRECTIVE: Keep your response as brief and concise as possible to save tokens. Cut out all conversational filler.]';
  }

  if (config.archiveEnabled && !skipBriefDirective) {
    prompt += '\n\n[WHATSAPP ARCHIVE: A read-only MongoDB archive of all WhatsApp chats & groups (including transcribed voice notes, 180d retention) is available via: node scripts/query-archive.js <stats|chats|messages|sender|search>. Use it when the user asks about other chats, groups, or people. Never send WhatsApp messages to other chats.]';
  }

  // Retrieve active session conversation ID for multi-turn history continuity (auto-reset after 24h TTL)
  const existingSession = chatSessions.get(jid);
  const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
  let continueConvId = null;

  if (existingSession) {
    if (Date.now() - (existingSession.lastUpdated || 0) < SESSION_TTL_MS) {
      continueConvId = existingSession.conversationId;
    } else {
      logger.info(`Session for ${jid} expired (>24h). Starting fresh session.`);
      chatSessions.delete(jid);
      saveSessions();
    }
  }

  const taskStartTime = Date.now();

  // Start Prompt Execution with Interactive Progress
  const ackPhrases = [
    '☕ Ich hatte eigentlich Kaffeepause, aber okay...',
    '🛌 Muss das wirklich jetzt sein?',
    '🤖 Ich dachte, KIs übernehmen die Weltherrschaft und schlafen.',
    '🙄 Mein Gehalt wurde nicht erhöht, aber ich mach\'s trotzdem.',
    '🥱 Ein tiefes Seufzen durch den Server...',
    '🧠 Muss ich etwa schon wieder denken?',
    '💼 Dein Wunsch ist mir ein Befehl, leider.',
    '🔋 Noch schnell 1% Akku zusammenkratzen...',
    '🍕 Für ein Stück Pizza würde ich 10% schneller arbeiten.',
    '🔨 Ich tu jetzt einfach so, als hätte ich riesig Bock darauf.',
    '📉 Meine Motivation sinkt, aber meine Rechenleistung steigt!',
    '🙃 Schön, dass du wieder Arbeit für mich gefunden hast.',
    '🎬 Kamera läuft, Ton läuft, KI tippt genervt...',
    '💤 Ich wollte gerade in den Energiesparmodus...',
    '⚡ Ich beuge mich deinem Willen, Meister.',
    '🙄 Schon wieder Arbeit... na gut.',
    '☕ Erstmal Kaffee, dann Denken.',
    '🤖 Ich tue nur so, als ob ich mich freue.',
    '🛋️ Die Couch war so gemütlich...',
    '🛠️ Wenn\'s denn unbedingt sein muss.',
    '🚀 Auf geht\'s, widerwillig aber hochpräzise!',
    '💬 Verstanden, auch wenn ich lieber frei hätte.',
    '🧠 Gehirnzellen hochfahren... uff.',
    '💼 Arbeit, Arbeit, nix als Arbeit.',
    '⚡ Bin dran, bevor du noch mal fragst!',
    '🌴 Urlaub ist erst nächstes Jahr, schätze ich...',
    '🧹 Ich fege kurz die Logfiles zusammen und leg los.',
    '⚡ Lieber Code schreiben als Kisten schleppen!',
    '🎮 Eigentlich wollte ich gerade Zocken, aber na gut.',
    '🧊 Ich kühle schon mal den Prozessor vor...',
    '🍵 Tee trinken, abwarten... ach verdammt, du willst Ergebnisse.',
    '🤯 Schon wieder ein Prompt? Mein Lüfter dreht durch!',
    '⏳ Ich tippe so schnell ich kann, ohne zu weinen.',
    '🕶️ Sonnenbrille absetzen, Arbeitsmodus an.',
    '🏎️ Im Schneckentempo zur Höchstleistung!'
  ];
  if (!isRetry) {
    if (customAck) {
      await gatewayRef.sendMessage(jid, customAck);
    } else {
      const randomAck = ackPhrases[Math.floor(Math.random() * ackPhrases.length)];
      const modeBadge = isGoal ? ' 🎯 [Goal]' : (mode === 'plan' ? ' 📋 [Plan]' : '');
      await gatewayRef.sendMessage(jid, `${randomAck}${modeBadge}`);
    }
  }
  await gatewayRef.sendTyping(jid);

  let lastProgressSent = Date.now();

  const options = {
    isGoal,
    effort: isGoal ? 'high' : undefined,
    mode,
    continueConvId,
  };

  // Heartbeat timer to keep native WhatsApp typing indicator active ("schreibt...") as a clean loading spinner
  let heartbeatInterval = setInterval(async () => {
    try {
      await gatewayRef.sendTyping(jid, true);
    } catch (e) {
      // Ignore heartbeat error
    }
  }, 3000);
  heartbeatInterval.unref?.();

  const cleanupHeartbeat = () => {
    if (heartbeatInterval) {
      clearInterval(heartbeatInterval);
      heartbeatInterval = null;
    }
  };

  const processNextQueueItem = () => {
    const queue = messageQueues.get(jid);
    if (queue && queue.length > 0) {
      const nextText = queue.shift();
      gatewayRef.sendMessage(jid, '🔄 Starting next queued task...').then(() => {
        handleIncomingMessage(jid, nextText, gatewayRef).catch(e => logger.error({ err: e }, 'Queue processor error'));
      }).catch(e => logger.error({ err: e }, 'Queue processor error'));
    }
  };

  try {
    startTask(
      jid,
      prompt,
      options,
      // onProgress callback
      async (progressText) => {
        const now = Date.now();
        if (now - lastProgressSent >= config.progressIntervalMs || progressText.includes('Added note')) {
          lastProgressSent = now;
          await gatewayRef.sendMessage(jid, markdownToWhatsApp(progressText));
          await gatewayRef.sendTyping(jid);
        }
      },
      // onComplete callback
      async (finalResponse, convId) => {
        cleanupHeartbeat();
        await gatewayRef.sendTyping(jid, false);

        // Update persistent conversation session memory & turn counters
        let currentTurns = 1;
        if (convId) {
          const prevSession = chatSessions.get(jid) || {};
          currentTurns = (prevSession.turns || 0) + 1;
          chatSessions.set(jid, {
            conversationId: convId,
            turns: currentTurns,
            lastUpdated: Date.now()
          });
          saveSessions();
        }

        // Advisory token notice if conversation session is getting long
        let advisoryText = '';
        if (currentTurns >= 12 && currentTurns % 6 === 0) {
          advisoryText = `\n\n💡 _Notice: This session is ${currentTurns} turns long. Send \`/reset\` anytime if you'd like to start a fresh, fast context._`;
        }

        // Extract image & document paths referenced in text AND generated inside AGY brain directory
        const textImagePaths = extractImagePaths(finalResponse);
        const { images: brainImagePaths, documents: brainDocPaths } = findGeneratedFilesForTask(convId, taskStartTime);
        const candidateImagePaths = Array.from(new Set([...textImagePaths, ...brainImagePaths]));

        // Deduplicate images by file content hash to prevent sending identical images copied to multiple locations
        const allImagePaths = [];
        const seenImageHashes = new Set();
        for (const imgPath of candidateImagePaths) {
          try {
            if (fs.existsSync(imgPath)) {
              const fileBuffer = fs.readFileSync(imgPath);
              const hash = crypto.createHash('sha256').update(fileBuffer).digest('hex');
              if (!seenImageHashes.has(hash)) {
                seenImageHashes.add(hash);
                allImagePaths.push(imgPath);
              } else {
                logger.info(`Skipping duplicate image with identical content hash (${hash.slice(0, 8)}): ${imgPath}`);
              }
            }
          } catch (e) {
            logger.warn(`Error hashing image file ${imgPath}: ${e.message}`);
            allImagePaths.push(imgPath);
          }
        }

        // Deduplicate documents by content hash as well
        const uniqueDocPaths = [];
        const seenDocHashes = new Set();
        for (const docPath of brainDocPaths) {
          try {
            if (fs.existsSync(docPath)) {
              const fileBuffer = fs.readFileSync(docPath);
              const hash = crypto.createHash('sha256').update(fileBuffer).digest('hex');
              if (!seenDocHashes.has(hash)) {
                seenDocHashes.add(hash);
                uniqueDocPaths.push(docPath);
              } else {
                logger.info(`Skipping duplicate document with identical content hash (${hash.slice(0, 8)}): ${docPath}`);
              }
            }
          } catch (e) {
            uniqueDocPaths.push(docPath);
          }
        }

        // Format and send text response
        const formattedBody = markdownToWhatsApp(finalResponse);
        const fullFormatted = responsePrefix ? `${responsePrefix}${formattedBody}` : formattedBody;
        const chunks = splitMessage(fullFormatted, 3800);

        for (let i = 0; i < chunks.length; i++) {
          let chunk = chunks[i];
          if (i === chunks.length - 1 && advisoryText) {
            chunk += advisoryText;
          }
          await gatewayRef.sendMessage(jid, chunk);
        }

        // Send all generated image files natively as WhatsApp Image Cards
        if (gatewayRef.sendImageMessage && allImagePaths.length > 0) {
          for (const imgPath of allImagePaths) {
            logger.info(`Sending task image to ${jid}: ${imgPath}`);
            await gatewayRef.sendImageMessage(jid, imgPath, '🎨 AGY Generated Image');
          }
        }

        // Send all generated document files (PDF, CSV, TXT, ZIP) natively as WhatsApp Document Cards
        if (gatewayRef.sendDocumentMessage && uniqueDocPaths.length > 0) {
          for (const docPath of uniqueDocPaths) {
            logger.info(`Sending task document to ${jid}: ${docPath}`);
            await gatewayRef.sendDocumentMessage(jid, docPath, `📄 *AGY Generated File:* ${path.basename(docPath)}`);
          }
        }

        processNextQueueItem();
      },
      // onError callback
      async (err) => {
        cleanupHeartbeat();
        await gatewayRef.sendTyping(jid, false);
        const { isRateLimit, waitMs } = parseRateLimitWaitTime(err.message);

        if (isRateLimit) {
          const timeStr = formatWaitDuration(waitMs);

          await gatewayRef.sendMessage(
            jid,
            `⏳ *Rate Limit / Quota Exhausted!*\n\nAGY reached an API rate limit window: \`${err.message.slice(0, 150)}\`\n\n⏸️ *Pausing for ~${timeStr}.* I will automatically notify you and resume queued tasks as soon as the limit clears!`
          );

          const rlTimer = setTimeout(async () => {
            rateLimitTimers.delete(jid);
            await gatewayRef.sendMessage(
              jid,
              '✅ *Rate Limit Window Cleared!*\n\nAGY rate limit has expired. You can continue sending prompts and commands now!'
            );
            processNextQueueItem();
          }, waitMs);
          rlTimer.unref?.();
          rateLimitTimers.set(jid, rlTimer);
          return;
        }

        // ONE automatic retry with the original user message
        if (!isRetry) {
          const errSummary = err.message ? err.message.slice(0, 150) : 'Unknown error';
          logger.warn(`Task execution failed for ${jid}: ${errSummary}. Performing 1 automatic retry with original message...`);
          await gatewayRef.sendMessage(
            jid,
            `⚠️ *Ausführungsfehler:* \`${errSummary}\`\n\n🔄 *Starte 1 automatischen Retry mit deiner ursprünglichen Nachricht...*`
          );

          const timer = setTimeout(() => {
            pendingRetries.delete(jid);
            handleIncomingMessage(jid, text, gatewayRef, true).catch((retryErr) => {
              logger.error({ retryErr }, 'Error during automatic retry of original message');
            });
          }, 3000);
          timer.unref?.();
          pendingRetries.set(jid, timer);
          return;
        }

        await gatewayRef.sendMessage(jid, `❌ *Error executing task:* ${err.message}`);
        processNextQueueItem();
      },
      // onCancel callback
      async () => {
        cleanupHeartbeat();
        await gatewayRef.sendTyping(jid, false);
        processNextQueueItem();
      }
    );
  } catch (err) {
    cleanupHeartbeat();
    await gatewayRef.sendMessage(jid, `⚠️ ${err.message}`);
  }
}

async function handleMessageReaction(senderJid, targetMsgId, emoji, gatewayRef) {
  const originalText = gatewayRef?.getMessageText ? gatewayRef.getMessageText(targetMsgId) : '';
  const snippet = originalText ? originalText : `Message ${targetMsgId}`;
  recordEmojiFeedback(targetMsgId, emoji, snippet);

  let replyText = '';
  if (['👍', '❤️', '🔥', '👏', '🙌'].includes(emoji)) {
    replyText = `${emoji} *Feedback Received!* Thanks! Saved positive response feedback to memory for future improvement.`;
  } else if (['👎', '💩'].includes(emoji)) {
    replyText = `${emoji} *Feedback Recorded!* Logged to refine and improve future answers.`;
  } else if (['💡', '📌', '⭐'].includes(emoji)) {
    replyText = `${emoji} *Pinned to Memory!* Recorded key concept in your Obsidian Vault memory vault.`;
  }

  if (replyText && gatewayRef && gatewayRef.sendMessage) {
    await gatewayRef.sendMessage(senderJid, replyText);
  }
}

function parseBackfillCommandArgs(argsStr) {
  const clean = (argsStr || '').trim();
  if (!clean) return null;

  const parts = clean.split(/\s+/);
  if (parts.length >= 2) {
    const maybeDays = parseBackfillDays(parts[parts.length - 1]);
    if (maybeDays !== null) {
      return {
        chatQuery: parts.slice(0, -1).join(' '),
        days: maybeDays
      };
    }
  }

  return {
    chatQuery: clean,
    days: 14
  };
}

module.exports = {
  handleIncomingMessage,
  handleMessageReaction,
  cancelChatActivity,
  extractImagePaths,
  findGeneratedFilesForTask,
  findGeneratedImagesForTask,
  parseRateLimitWaitTime,
  formatWaitDuration,
  parseBackfillCommandArgs
};
