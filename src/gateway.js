const dns = require('dns');
try {
  dns.setDefaultResultOrder('ipv4first');
} catch (e) {}

const http = require('http');
const https = require('https');

const ipv4HttpsAgent = new https.Agent({ family: 4, keepAlive: true, timeout: 60000 });
const ipv4HttpAgent = new http.Agent({ family: 4, keepAlive: true, timeout: 60000 });

http.globalAgent = ipv4HttpAgent;
https.globalAgent = ipv4HttpsAgent;

const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  Browsers,
  downloadMediaMessage,
  areJidsSameUser,
  jidNormalizedUser,
  proto
} = require('@whiskeysockets/baileys');
const qrcodeTerminal = require('qrcode-terminal');
const pino = require('pino');
const fs = require('fs');
const path = require('path');

const logger = require('./logger');
const config = require('./config');
const { setQrCode, setConnectionStatus, setGatewayRefProvider } = require('./webServer');
const { handleIncomingMessage, handleMessageReaction } = require('./commandHandler');
const { loadReminders } = require('./scheduler');
const { transcribeAudioBuffer } = require('./audioTranscriber');
const {
  initArchive,
  upsertContacts,
  upsertChats,
  syncGroupsFromSocket,
  archiveMessage,
  archiveHistoryBatch,
  getOldestMessageForChat,
  countMessagesForChat
} = require('./chatArchive');

const MAX_SENT_IDS = 1000;
const MAX_INCOMING_IDS = 5000;
const MAX_REACTIONS = 5000;
const MAX_SENT_TEXTS = 500;

let sock = null;
let currentMeUser = null;
let reconnectTimer = null;
let reconnectAttempts = 0;
let conflictAttempts = 0;
let isShuttingDown = false;
let isStarting = false;

const gatewaySentMessageIds = new Set();
const processedIncomingMessageIds = new Set();
const gatewayStartTime = Date.now();
const processedReactions = new Set();
const sentMessageTexts = new Map();
const activeBackfills = new Set();
const activeBackfillSessions = new Map();
const backfillAudioOverrides = new Map();
const historyBatchWaiters = new Map();

function addBoundedSet(set, value, maxSize) {
  if (set.has(value)) return;
  set.add(value);
  if (set.size > maxSize) {
    const oldest = set.values().next().value;
    set.delete(oldest);
  }
}

function setBoundedMap(map, key, value, maxSize) {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  if (map.size > maxSize) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

// Seed processedReactions from feedback memory to prevent duplicate notifications across restarts
try {
  const { loadFeedback } = require('./feedback');
  const existingFb = loadFeedback();
  for (const fb of existingFb) {
    if (fb.msgId && fb.emoji) {
      addBoundedSet(processedReactions, `${fb.msgId}_${fb.emoji}`, MAX_REACTIONS);
    }
  }
} catch (e) {
  // Ignore error if feedback not initialized
}

function clearAuthSession() {
  if (fs.existsSync(config.authDir)) {
    logger.info(`Clearing auth directory ${config.authDir} for fresh pairing...`);
    fs.rmSync(config.authDir, { recursive: true, force: true });
    fs.mkdirSync(config.authDir, { recursive: true });
  }
}

function cleanupSocket() {
  if (!sock) return;
  try {
    sock.ev.removeAllListeners('connection.update');
    sock.ev.removeAllListeners('creds.update');
    sock.ev.removeAllListeners('messages.upsert');
    sock.ev.removeAllListeners('messages.reaction');
    sock.ev.removeAllListeners('messaging-history.set');
    sock.ev.removeAllListeners('contacts.upsert');
    sock.ev.removeAllListeners('contacts.update');
    sock.ev.removeAllListeners('chats.upsert');
    sock.ev.removeAllListeners('chats.update');
    sock.ev.removeAllListeners('groups.upsert');
    sock.ev.removeAllListeners('groups.update');
    sock.ws?.close();
    sock.end();
  } catch (e) {
    // Ignore socket cleanup errors
  }
  sock = null;
}

function scheduleReconnect(delayMs) {
  if (isShuttingDown) return;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startWhatsAppGateway();
  }, delayMs);
  reconnectTimer.unref?.();
}

function shutdownGateway() {
  isShuttingDown = true;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  cleanupSocket();
}

function createGatewayRef() {
  const ensureOutboundAllowed = (targetJid, actionName) => {
    if (!isOutboundTargetAllowed(targetJid, currentMeUser)) {
      logger.warn(`🔒 Outbound guard blocked ${actionName} to non-allowed target: ${targetJid}`);
      return false;
    }
    return true;
  };

  return {
    sendMessage: async (targetJid, textContent) => {
      if (!sock || !ensureOutboundAllowed(targetJid, 'sendMessage')) return null;
      try {
        const sent = await sock.sendMessage(targetJid, { text: textContent });
        if (sent?.key?.id) {
          addBoundedSet(gatewaySentMessageIds, sent.key.id, MAX_SENT_IDS);
          if (textContent) {
            setBoundedMap(sentMessageTexts, sent.key.id, textContent, MAX_SENT_TEXTS);
          }
        }
        return sent;
      } catch (err) {
        logger.error({ err }, `Failed to send WhatsApp message to ${targetJid}`);
      }
    },
    sendImageMessage: async (targetJid, imagePath, captionText) => {
      if (!sock || !ensureOutboundAllowed(targetJid, 'sendImageMessage')) return null;
      try {
        if (!fs.existsSync(imagePath)) {
          logger.warn(`Cannot send image: file does not exist at ${imagePath}`);
          return;
        }
        logger.info(`📤 Sending generated image file ${imagePath} to ${targetJid}`);
        const sent = await sock.sendMessage(targetJid, {
          image: fs.readFileSync(imagePath),
          caption: captionText ? captionText : undefined
        });
        if (sent?.key?.id) {
          addBoundedSet(gatewaySentMessageIds, sent.key.id, MAX_SENT_IDS);
        }
        return sent;
      } catch (err) {
        logger.error({ err }, `Failed to send WhatsApp image to ${targetJid}`);
      }
    },
    sendDocumentMessage: async (targetJid, filePath, captionText) => {
      if (!sock || !ensureOutboundAllowed(targetJid, 'sendDocumentMessage')) return null;
      try {
        if (!fs.existsSync(filePath)) {
          logger.warn(`Cannot send document: file does not exist at ${filePath}`);
          return;
        }
        const filename = path.basename(filePath);
        const mimetype = getMimeType(filePath);
        logger.info(`📄 Sending document file ${filePath} (${mimetype}) to ${targetJid}`);
        const sent = await sock.sendMessage(targetJid, {
          document: fs.readFileSync(filePath),
          fileName: filename,
          mimetype,
          caption: captionText ? captionText : undefined
        });
        if (sent?.key?.id) {
          addBoundedSet(gatewaySentMessageIds, sent.key.id, MAX_SENT_IDS);
        }
        return sent;
      } catch (err) {
        logger.error({ err }, `Failed to send WhatsApp document to ${targetJid}`);
      }
    },
    sendTyping: async (targetJid, isComposing = true) => {
      if (!sock || !ensureOutboundAllowed(targetJid, 'sendTyping')) return;
      try {
        await sock.sendPresenceUpdate(isComposing ? 'composing' : 'paused', targetJid);
      } catch (e) {
        // Ignore presence errors
      }
    },
    getMessageText: (msgId) => sentMessageTexts.get(msgId) || '',
    backfillChatHistory: (chatJid, days) => backfillChatHistory(chatJid, days)
  };
}

function createHistoryBatchWaiter(initialKey, timeoutMs = 15000) {
  const attachedKeys = new Set([initialKey]);
  let settled = false;
  let resolvePromise;
  let timer;

  const cleanup = (onBatch) => {
    for (const key of attachedKeys) {
      const set = historyBatchWaiters.get(key);
      if (set) {
        set.delete(onBatch);
        if (set.size === 0) historyBatchWaiters.delete(key);
      }
    }
  };

  const onBatch = (result) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    cleanup(onBatch);
    resolvePromise({ timedOut: false, result });
  };

  const promise = new Promise((resolve) => {
    resolvePromise = resolve;
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup(onBatch);
      resolve({ timedOut: true, result: null });
    }, timeoutMs);
    timer.unref?.();

    if (!historyBatchWaiters.has(initialKey)) {
      historyBatchWaiters.set(initialKey, new Set());
    }
    historyBatchWaiters.get(initialKey).add(onBatch);
  });

  const attachKey = (key) => {
    if (!key || settled) return;
    attachedKeys.add(key);
    if (!historyBatchWaiters.has(key)) {
      historyBatchWaiters.set(key, new Set());
    }
    historyBatchWaiters.get(key).add(onBatch);
  };

  return { promise, attachKey };
}

function notifyHistoryWaiters(batchResult) {
  if (!batchResult) return;
  const targetKeys = new Set(Array.isArray(batchResult.chatJids) ? batchResult.chatJids : []);
  if (batchResult.peerDataRequestSessionId) {
    targetKeys.add(`session:${batchResult.peerDataRequestSessionId}`);
  }

  const callbacks = new Set();
  for (const key of targetKeys) {
    const waiters = historyBatchWaiters.get(key);
    if (waiters) {
      waiters.forEach(fn => callbacks.add(fn));
    }
  }

  // If phone returned an ON_DEMAND response with 0 messages (end of history), wake active waiters immediately
  const isOnDemand = batchResult.syncType === proto?.HistorySync?.HistorySyncType?.ON_DEMAND;
  if (callbacks.size === 0 && isOnDemand && targetKeys.size === 0) {
    historyBatchWaiters.forEach((waiters) => {
      waiters.forEach(fn => callbacks.add(fn));
    });
  }

  callbacks.forEach((resolveFn) => resolveFn(batchResult));
}

async function backfillChatHistory(chatJid, days = 14) {
  if (!sock || typeof sock.fetchMessageHistory !== 'function') {
    return { ok: false, reason: 'not_connected' };
  }

  const normalizedJid = jidNormalizedUser(chatJid);
  if (activeBackfills.has(normalizedJid)) {
    return { ok: false, reason: 'already_running' };
  }

  activeBackfills.add(normalizedJid);
  const sessionIds = [];
  try {
    let oldest = await getOldestMessageForChat(normalizedJid);
    if (!oldest) {
      return { ok: false, reason: 'no_anchor' };
    }

    const cutoffMs = Date.now() - days * 86400 * 1000;
    const initialCount = await countMessagesForChat(normalizedJid);

    if (oldest.timestamp.getTime() <= cutoffMs) {
      return {
        ok: true,
        alreadyCovered: true,
        timedOut: false,
        addedMessages: 0,
        audioQueued: 0,
        pagesFetched: 0,
        oldestTimestamp: oldest.timestamp,
        totalMessages: initialCount
      };
    }

    backfillAudioOverrides.set(normalizedJid, {
      maxHistoryAudioAgeMs: days * 86400 * 1000,
      maxHistoryAudio: 25
    });

    const MAX_PAGES = 10;
    let pagesFetched = 0;
    let audioQueued = 0;
    let totalInsertedFromBatches = 0;
    let anyTimedOut = false;

    logger.info(`📚 Starting on-demand backfill for ${normalizedJid} (${days}d, anchor=${oldest.messageId} @ ${oldest.timestamp.toISOString()})`);

    for (let page = 0; page < MAX_PAGES; page++) {
      const { promise: waiterPromise, attachKey } = createHistoryBatchWaiter(normalizedJid, 20000);
      const requestId = await sock.fetchMessageHistory(
        50,
        { remoteJid: normalizedJid, id: oldest.messageId, fromMe: !!oldest.fromMe },
        oldest.timestamp.getTime()
      );
      if (requestId) {
        activeBackfillSessions.set(requestId, normalizedJid);
        sessionIds.push(requestId);
        attachKey(`session:${requestId}`);
      }

      const { timedOut, result } = await waiterPromise;
      pagesFetched++;
      if (result?.audioQueuedCount) audioQueued += result.audioQueuedCount;
      if (result?.insertedCount) totalInsertedFromBatches += result.insertedCount;

      logger.info(`📚 Backfill page ${pagesFetched} for ${normalizedJid}: timedOut=${timedOut}, archived=${result?.archivedCount || 0}, inserted=${result?.insertedCount || 0}`);

      if (timedOut) {
        anyTimedOut = true;
        break;
      }

      let newOldest = await getOldestMessageForChat(normalizedJid);
      if ((!newOldest || newOldest.messageId === oldest.messageId) && Array.isArray(result?.chatJids)) {
        for (const altJid of result.chatJids) {
          if (altJid === normalizedJid) continue;
          const altOldest = await getOldestMessageForChat(altJid);
          if (altOldest && (!newOldest || altOldest.timestamp.getTime() < newOldest.timestamp.getTime())) {
            newOldest = altOldest;
          }
        }
      }
      if (!newOldest || newOldest.messageId === oldest.messageId) {
        break;
      }
      oldest = newOldest;
      if (oldest.timestamp.getTime() <= cutoffMs) {
        break;
      }
      await new Promise((r) => setTimeout(r, 800));
    }

    const finalCount = await countMessagesForChat(normalizedJid);
    return {
      ok: true,
      alreadyCovered: false,
      timedOut: anyTimedOut,
      addedMessages: Math.max(totalInsertedFromBatches, finalCount - initialCount),
      audioQueued,
      pagesFetched,
      oldestTimestamp: oldest.timestamp,
      totalMessages: Math.max(finalCount, initialCount + totalInsertedFromBatches)
    };
  } finally {
    for (const sid of sessionIds) {
      activeBackfillSessions.delete(sid);
    }
    backfillAudioOverrides.delete(normalizedJid);
    historyBatchWaiters.delete(normalizedJid);
    activeBackfills.delete(normalizedJid);
  }
}

// Register live gateway ref provider for web dashboard tasks
setGatewayRefProvider(createGatewayRef);

async function startWhatsAppGateway() {
  if (isShuttingDown || isStarting) return;
  isStarting = true;

  try {
    cleanupSocket();
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    logger.info(`Initializing Baileys WhatsApp connection (Auth Dir: ${config.authDir})...`);
    setConnectionStatus('CONNECTING');

    // Ensure Auth directory exists
    if (!fs.existsSync(config.authDir)) {
      fs.mkdirSync(config.authDir, { recursive: true });
    }

    const { state, saveCreds } = await useMultiFileAuthState(config.authDir);
    currentMeUser = state?.creds?.me || null;
    let versionInfo = await fetchLatestWaWebVersion();
    if (!versionInfo.isLatest) {
      logger.warn(`fetchLatestWaWebVersion failed (${versionInfo.error?.message || 'unknown'}), falling back to fetchLatestBaileysVersion`);
      versionInfo = await fetchLatestBaileysVersion();
    }
    const { version, isLatest } = versionInfo;
    logger.info(`Using Baileys version ${version.join('.')} (isLatest: ${isLatest})`);

    const activeSock = makeWASocket({
      version,
      auth: state,
      printQRInTerminal: false,
      logger: pino({ level: 'silent' }),
      browser: Browsers.ubuntu('Chrome'), // Standard desktop browser tuple
      syncFullHistory: false,
      shouldSyncHistoryMessage: (histNotification) => {
        const syncType = histNotification?.syncType;
        return syncType === proto.Message.HistorySyncNotification.HistorySyncType.ON_DEMAND ||
               syncType === proto.Message.HistorySyncNotification.HistorySyncType.PUSH_NAME ||
               syncType === proto.Message.HistorySyncNotification.HistorySyncType.FULL;
      },
      options: {
        httpsAgent: ipv4HttpsAgent,
        httpAgent: ipv4HttpAgent,
        timeout: 60000
      },
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 25000,
      generateHighQualityLinkPreview: true
    });
    sock = activeSock;

    const getMeUser = () => {
      currentMeUser = { ...(state?.creds?.me || {}), ...(activeSock?.user || {}) };
      return currentMeUser;
    };

    activeSock.ev.on('creds.update', () => {
      getMeUser();
      return saveCreds();
    });

    activeSock.ev.on('connection.update', (update) => {
      if (activeSock !== sock || isShuttingDown) return;
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        logger.info('📱 New WhatsApp QR Code generated!');
        console.log('\n======================================================');
        console.log('📱 SCAN THIS QR CODE IN WHATSAPP (Linked Devices):');
        console.log('======================================================\n');
        qrcodeTerminal.generate(qr, { small: true });
        console.log('\n======================================================');
        console.log(`🌐 Or view QR code in browser at: http://localhost:${config.port}`);
        console.log('======================================================\n');
        setQrCode(qr);
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const isConflict = statusCode === DisconnectReason.connectionReplaced || statusCode === 440;
        const isLoggedOut = statusCode === DisconnectReason.loggedOut || statusCode === 401;

        setConnectionStatus('DISCONNECTED');

        if (isLoggedOut) {
          logger.error('WhatsApp session logged out or invalid. Clearing auth directory for fresh QR code pairing...');
          reconnectAttempts = 0;
          conflictAttempts = 0;
          clearAuthSession();
          scheduleReconnect(3000);
        } else if (isConflict) {
          const delayMs = Math.min(15000 * (2 ** conflictAttempts), 120000);
          conflictAttempts++;
          logger.warn(`⚠️ Connection closed due to status 440 (Conflict / Connection Replaced). Backing off ${Math.round(delayMs / 1000)}s...`);
          scheduleReconnect(delayMs);
        } else {
          const baseDelay = Math.min(5000 * (2 ** reconnectAttempts), 60000);
          const jitter = Math.floor(Math.random() * 1000);
          reconnectAttempts++;
          logger.warn(`Connection closed due to status ${statusCode}: ${lastDisconnect?.error?.message || 'unknown'}. Reconnecting in ${Math.round((baseDelay + jitter) / 1000)}s...`);
          scheduleReconnect(baseDelay + jitter);
        }
      } else if (connection === 'open') {
        reconnectAttempts = 0;
        conflictAttempts = 0;
        const me = activeSock.user;
        getMeUser();
        logger.info(`✅ WhatsApp Connection Established! Logged in as: ${me?.name || me?.id}`);
        setConnectionStatus('CONNECTED', me);

        // Update gateway reference and load active reminders (idempotent on reconnect)
        const gatewayRef = createGatewayRef();
        loadReminders(gatewayRef);

        // Initialize passive read-only MongoDB archive and sync group metadata
        initArchive()
          .then(() => syncGroupsFromSocket(activeSock))
          .catch((e) => logger.warn(`Archive sync error on connect: ${e.message}`));
      }
    });

    // Passive read-only archive listeners (never trigger AGY or send any WhatsApp message)
    activeSock.ev.on('messaging-history.set', (historyData) => {
      if (!config.archiveEnabled) return;
      const reqSid = historyData.peerDataRequestSessionId;
      const canonicalChatJid = reqSid ? activeBackfillSessions.get(reqSid) : undefined;
      logger.info(`📥 Received messaging-history.set (syncType=${historyData.syncType}, chats=${historyData.chats?.length || 0}, messages=${historyData.messages?.length || 0}, session=${reqSid || 'none'}, canonical=${canonicalChatJid || 'none'})`);
      archiveHistoryBatch(historyData, {
        meUser: getMeUser(),
        downloadAudioFn: (m) => downloadMediaWithRetry(m, 'buffer'),
        getChatAudioOptions: (chatJid) => backfillAudioOverrides.get(chatJid),
        canonicalChatJid
      })
        .then((res) => notifyHistoryWaiters(res))
        .catch((e) => logger.warn(`Failed archiving history batch: ${e.message}`));
    });

    activeSock.ev.on('contacts.upsert', (contacts) => {
      upsertContacts(contacts).catch(() => {});
    });
    activeSock.ev.on('contacts.update', (contacts) => {
      upsertContacts(contacts).catch(() => {});
    });
    activeSock.ev.on('chats.upsert', (chats) => {
      upsertChats(chats).catch(() => {});
    });
    activeSock.ev.on('chats.update', (chats) => {
      upsertChats(chats).catch(() => {});
    });
    activeSock.ev.on('groups.upsert', (groups) => {
      upsertChats(groups).catch(() => {});
    });
    activeSock.ev.on('groups.update', (groups) => {
      upsertChats(groups).catch(() => {});
    });

    activeSock.ev.on('messages.upsert', async ({ messages, type }) => {
      const meUser = getMeUser();

      // 1. Passive read-only archive of ALL chats & groups (notify + history append)
      if (config.archiveEnabled) {
        const source = type === 'notify' ? 'live' : 'history';
        for (const msg of messages) {
          if (!msg?.message || gatewaySentMessageIds.has(msg.key?.id)) continue;
          archiveMessage(msg, {
            meUser,
            source,
            allowHistoryAudio: false,
            downloadAudioFn: (m) => downloadMediaWithRetry(m, 'buffer')
          }).catch((e) => logger.warn(`Archive message error: ${e.message}`));
        }
      }

      // 2. Interactive command execution remains strictly restricted to live notify + allowed JIDs
      if (type !== 'notify') return;

      for (const msg of messages) {
        if (!msg.message) continue;

        const messageId = msg.key.id;

        // Ignore messages sent by this gateway instance to prevent loops
        if (gatewaySentMessageIds.has(messageId)) {
          continue;
        }

        // Helper to reliably extract timestamp in ms from any Baileys format (number, Long, object)
        const getTimestampMs = (ts) => {
          if (!ts) return null;
          if (typeof ts === 'number') return ts * 1000;
          if (typeof ts === 'bigint') return Number(ts) * 1000;
          if (typeof ts === 'string') return Number(ts) * 1000;
          if (typeof ts === 'object') {
            if (typeof ts.toNumber === 'function') return ts.toNumber() * 1000;
            if ('low' in ts) return (ts.low + (ts.high || 0) * 4294967296) * 1000;
          }
          const n = Number(ts);
          return isNaN(n) ? null : n * 1000;
        };

        // Ignore messages created before gateway process started (historic sync on reconnection)
        const msgTimeMs = getTimestampMs(msg.messageTimestamp);
        if (msgTimeMs && msgTimeMs < gatewayStartTime - 5000) {
          logger.info(`Ignoring historic message ${messageId} from ${new Date(msgTimeMs).toISOString()}`);
          continue;
        }

        // Ignore duplicate incoming message IDs (prevents double executions for self-chats/re-transmissions)
        if (processedIncomingMessageIds.has(messageId)) {
          logger.info(`Ignoring duplicate incoming message ID: ${messageId}`);
          continue;
        }
        addBoundedSet(processedIncomingMessageIds, messageId, MAX_INCOMING_IDS);

        const fromMe = !!msg.key.fromMe;
        const senderJid = msg.key.remoteJid;

        // Filter allowed JIDs (self-chat only by default, groups blocked by default)
        if (!isJidAllowed(senderJid, fromMe, meUser)) {
          logger.info(`Ignoring message from non-whitelisted sender/chat: ${senderJid} (fromMe: ${fromMe})`);
          continue;
        }

        const gatewayRef = createGatewayRef();

        // Extract message text or process media with live progress notifications
        const content = await extractMessageContent(msg, senderJid, gatewayRef);
        if (!content || !content.text) continue;

        logger.info(`📩 Received message (${content.type}) from ${senderJid} (fromMe: ${fromMe}): "${content.text.slice(0, 70)}"`);

        // Pass to command router
        try {
          await handleIncomingMessage(senderJid, content.text, gatewayRef);
        } catch (err) {
          logger.error({ err }, `Error handling message from ${senderJid}`);
        }
      }
    });

    // Listen for WhatsApp message reactions (emojis like 👍, 👎, ❤️, 🔥)
    activeSock.ev.on('messages.reaction', async (reactions) => {
      for (const reaction of reactions) {
        const senderJid = reaction.key.remoteJid;
        const fromMe = reaction.reaction?.key?.fromMe ?? !!reaction.key.fromMe;
        const meUser = { ...(state?.creds?.me || {}), ...(activeSock?.user || {}) };

        if (!isJidAllowed(senderJid, fromMe, meUser)) continue;

        const emoji = reaction.reaction?.text;
        const targetMsgId = reaction.key.id;
        const timestamp = reaction.reaction?.senderTimestampMs || reaction.timestamp;

        // Ignore reactions created before gateway process started (historic sync)
        if (timestamp && Number(timestamp) < gatewayStartTime - 5000) {
          logger.info(`Ignoring historic reaction ${emoji} on msg ${targetMsgId}`);
          continue;
        }

        const rxKey = `${targetMsgId}_${emoji}`;
        if (processedReactions.has(rxKey)) {
          continue;
        }
        addBoundedSet(processedReactions, rxKey, MAX_REACTIONS);

        if (emoji) {
          logger.info(`👍 Received reaction ${emoji} from ${senderJid} on message ${targetMsgId}`);
          const gatewayRef = createGatewayRef();
          await handleMessageReaction(senderJid, targetMsgId, emoji, gatewayRef);
        }
      }
    });
  } catch (err) {
    logger.error({ err }, 'Failed to initialize WhatsApp Gateway connection');
    setConnectionStatus('DISCONNECTED');
    const delayMs = Math.min(5000 * (2 ** reconnectAttempts), 60000);
    reconnectAttempts++;
    scheduleReconnect(delayMs);
  } finally {
    isStarting = false;
  }
}

function isOutboundTargetAllowed(targetJid, meUser) {
  if (!targetJid) return false;

  if (targetJid.endsWith('@g.us')) {
    if (!config.whatsappAllowGroups) {
      return false;
    }
    const groupId = targetJid.split('@')[0];
    if (config.whatsappAllowedNumbers.includes('*')) return true;
    return config.whatsappAllowedNumbers.some(num => num && (groupId === num || targetJid === num));
  }

  const normalizedTargetJid = jidNormalizedUser(targetJid);
  const targetNum = normalizedTargetJid.split('@')[0].replace(/[^0-9]/g, '');

  const myNum = meUser?.id ? jidNormalizedUser(meUser.id).split('@')[0].replace(/[^0-9]/g, '') : '';
  const myLid = meUser?.lid ? jidNormalizedUser(meUser.lid).split('@')[0].replace(/[^0-9]/g, '') : '';

  const isSameUser = (meUser?.id && areJidsSameUser(targetJid, meUser.id)) ||
                     (meUser?.lid && areJidsSameUser(targetJid, meUser.lid)) ||
                     (myNum && targetNum === myNum) ||
                     (myLid && targetNum === myLid);

  if (isSameUser) {
    return config.whatsappAllowSelf;
  }

  if (config.whatsappAllowedNumbers.includes('*')) {
    return true;
  }

  if (!config.whatsappAllowedNumbers.length || !targetNum) {
    return false;
  }

  return config.whatsappAllowedNumbers.some(num => {
    if (!num) return false;
    if (targetNum === num) return true;
    if (num.length >= 7 && targetNum.length >= 7) {
      return targetNum.endsWith(num) || num.endsWith(targetNum);
    }
    return false;
  });
}

function isJidAllowed(jid, fromMe, meUser) {
  if (!jid) return false;

  // 1. Group Chat Filter: Block groups by default unless WHATSAPP_ALLOW_GROUPS=true
  if (jid.endsWith('@g.us')) {
    if (!config.whatsappAllowGroups) {
      return false;
    }
    const groupId = jid.split('@')[0];
    if (config.whatsappAllowedNumbers.includes('*')) return true;
    return config.whatsappAllowedNumbers.some(num => num && (groupId === num || jid === num));
  }

  // 2. Official Baileys JID normalization and user matching
  const normalizedTargetJid = jidNormalizedUser(jid);
  const targetNum = normalizedTargetJid.split('@')[0].replace(/[^0-9]/g, '');

  const myNum = meUser?.id ? jidNormalizedUser(meUser.id).split('@')[0].replace(/[^0-9]/g, '') : '';
  const myLid = meUser?.lid ? jidNormalizedUser(meUser.lid).split('@')[0].replace(/[^0-9]/g, '') : '';

  // 3. Self-Chat Detection:
  // Use official Baileys helper areJidsSameUser to check if target matches authenticated user JID or LID
  const isSameUser = (meUser?.id && areJidsSameUser(jid, meUser.id)) ||
                     (meUser?.lid && areJidsSameUser(jid, meUser.lid)) ||
                     (myNum && targetNum === myNum) ||
                     (myLid && targetNum === myLid);

  const isSelfChat = fromMe && isSameUser;

  if (isSelfChat) {
    return config.whatsappAllowSelf;
  }

  if (fromMe) {
    return false; // Prevent gateway from triggering on own messages in other chats
  }

  // 4. External Chat
  if (config.whatsappAllowedNumbers.includes('*')) {
    return true;
  }

  if (!config.whatsappAllowedNumbers.length || !targetNum) {
    return false;
  }

  return config.whatsappAllowedNumbers.some(num => {
    if (!num) return false;
    if (targetNum === num) return true;
    // Allow matching country-code vs local format only for full-length phone numbers (>= 7 digits)
    if (num.length >= 7 && targetNum.length >= 7) {
      return targetNum.endsWith(num) || num.endsWith(targetNum);
    }
    return false;
  });
}

function sanitizeFilename(rawName, fallback = 'document') {
  const normalized = String(rawName || '').replace(/\\/g, '/');
  const base = path.posix.basename(normalized).replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!base || base === '.' || base === '..') {
    return fallback;
  }
  return base;
}

function getMimeType(filePath) {
  const ext = path.extname(filePath || '').toLowerCase();
  const mimeMap = {
    '.pdf': 'application/pdf',
    '.csv': 'text/csv',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.zip': 'application/zip',
    '.txt': 'text/plain',
    '.md': 'text/markdown',
    '.html': 'text/html',
    '.json': 'application/json',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.mp3': 'audio/mpeg',
    '.mp4': 'video/mp4',
    '.stl': 'model/stl',
    '.3mf': 'model/3mf',
    '.step': 'application/step'
  };
  return mimeMap[ext] || 'application/octet-stream';
}

function extractQuotedContext(message) {
  if (!message) return '';
  const contextInfo =
    message.extendedTextMessage?.contextInfo ||
    message.imageMessage?.contextInfo ||
    message.videoMessage?.contextInfo ||
    message.audioMessage?.contextInfo ||
    message.documentMessage?.contextInfo;

  if (!contextInfo?.quotedMessage) return '';

  const q = contextInfo.quotedMessage;
  let quotedText = '';
  if (q.conversation) {
    quotedText = q.conversation;
  } else if (q.extendedTextMessage?.text) {
    quotedText = q.extendedTextMessage.text;
  } else if (q.imageMessage?.caption) {
    quotedText = `[Image: "${q.imageMessage.caption}"]`;
  } else if (q.videoMessage?.caption) {
    quotedText = `[Video: "${q.videoMessage.caption}"]`;
  } else if (q.documentMessage?.fileName || q.documentMessage?.caption) {
    quotedText = `[Document: "${q.documentMessage.fileName || q.documentMessage.caption}"]`;
  } else if (q.audioMessage) {
    quotedText = '[Voice Message]';
  }

  if (quotedText) {
    return `[Replying to quoted message: "${quotedText}"]\n\n`;
  }
  return '';
}

async function downloadMediaWithRetry(msg, type = 'buffer', maxRetries = 3) {
  let lastErr = null;
  const downloadOpts = {
    options: {
      timeout: 60000,
      maxContentLength: 50 * 1024 * 1024,
      maxBodyLength: 50 * 1024 * 1024,
      httpsAgent: ipv4HttpsAgent,
      httpAgent: ipv4HttpAgent
    }
  };
  const ctx = sock?.updateMediaMessage ? { reuploadRequest: (m) => sock.updateMediaMessage(m), logger } : undefined;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const buffer = await downloadMediaMessage(msg, type, downloadOpts, ctx);
      if (buffer && buffer.length > 0) {
        return buffer;
      }
      throw new Error('Downloaded buffer is empty');
    } catch (err) {
      lastErr = err;
      logger.warn(`Media download attempt ${attempt}/${maxRetries} failed: ${err.message || err}`);
      if (attempt < maxRetries) {
        await new Promise((res) => setTimeout(res, 1500 * attempt));
      }
    }
  }
  throw lastErr;
}

async function extractMessageContent(msg, senderJid, gatewayRef) {
  const message = msg.message;
  if (!message) return null;

  const quotedPrefix = extractQuotedContext(message);

  // 1. Text message
  if (message.conversation) {
    return { type: 'text', text: quotedPrefix + message.conversation };
  }
  if (message.extendedTextMessage && message.extendedTextMessage.text) {
    return { type: 'text', text: quotedPrefix + message.extendedTextMessage.text };
  }

  fs.mkdirSync(config.tmpDir, { recursive: true });

  // 2. Image message
  if (message.imageMessage) {
    try {
      const buffer = await downloadMediaWithRetry(msg, 'buffer');
      const filename = `whatsapp_img_${Date.now()}_${Math.floor(Math.random() * 1000)}.jpg`;
      const filePath = path.join(config.tmpDir, filename);
      fs.writeFileSync(filePath, buffer);

      const caption = message.imageMessage.caption ? ` Caption: "${message.imageMessage.caption}"` : '';
      const promptText = `${quotedPrefix}[Received Image File saved at: ${filePath}]${caption} Please inspect and analyze this image to fulfill the request. If the user asks to edit, modify, transform, or generate an image based on this photo, call the generate_image tool with ImagePaths set to ["${filePath}"].`;

      logger.info(`Downloaded image to ${filePath} (${buffer.length} bytes)`);
      return { type: 'image', text: promptText, filePath };
    } catch (e) {
      logger.error({ e }, 'Failed to download image media message after retries');
      if (message.imageMessage.caption) {
        return { type: 'text', text: quotedPrefix + message.imageMessage.caption };
      }
      if (gatewayRef && gatewayRef.sendMessage) {
        await gatewayRef.sendMessage(
          senderJid,
          '⚠️ *Bild-Download fehlgeschlagen:*\nDas Bild konnte vom WhatsApp-Server nicht heruntergeladen werden. Bitte versuche es erneut.'
        ).catch(() => {});
      }
      return null;
    }
  }

  // 3. Audio / Voice message (PTT)
  if (message.audioMessage) {
    const durationSec = message.audioMessage.seconds || 0;
    const durationStr = durationSec ? ` (${durationSec}s)` : '';
    const transEstSec = Math.max(3, Math.min(15, Math.ceil((durationSec || 10) * 0.5)));

    // Periodically refresh typing indicator in WhatsApp during audio download & transcription
    const typingInterval = setInterval(() => {
      if (gatewayRef && gatewayRef.sendTyping) {
        gatewayRef.sendTyping(senderJid).catch(() => {});
      }
    }, 5000);

    if (gatewayRef && gatewayRef.sendMessage) {
      await gatewayRef.sendMessage(
        senderJid,
        `🎙️ *Voice Message Received!*${durationStr}\n⏳ *Step 1/2:* Downloading & transcribing audio (~${transEstSec}s est.)...`
      );
      await gatewayRef.sendTyping(senderJid);
    }

    try {
      const buffer = await downloadMediaWithRetry(msg, 'buffer');
      const { text: transcriptionText, filePath: audioFileToUse } = await transcribeAudioBuffer(buffer, {
        tmpDir: config.tmpDir,
        prefix: 'whatsapp_audio',
        keepFile: true
      });

      clearInterval(typingInterval);

      let promptText = '';
      if (transcriptionText) {
        if (gatewayRef && gatewayRef.sendMessage) {
          await gatewayRef.sendMessage(
            senderJid,
            `🎙️ *Voice Message Transcribed:*\n💬 _"${transcriptionText}"_\n\n🤖 *Step 2/2:* Processing request with AGY...`
          );
        }
        promptText = `${quotedPrefix}[Voice Message Transcribed: "${transcriptionText}"] (Audio: ${audioFileToUse}). Start response with: "🗣️ *Understood:* \\"${transcriptionText}\\"". Fulfill the request.`;
      } else {
        if (gatewayRef && gatewayRef.sendMessage) {
          await gatewayRef.sendMessage(
            senderJid,
            `🎙️ *Audio Note Received!*\n🤖 *Step 2/2:* Forwarding voice note to AGY for multi-modal processing...`
          );
        }
        promptText = `${quotedPrefix}[Received Voice Audio File: ${audioFileToUse}]. Transcribe audio and start response with: "🗣️ *Understood:* \\"<transcription>\\"". Fulfill the request.`;
      }

      logger.info(`Downloaded voice note to ${audioFileToUse} (${buffer.length} bytes)`);
      return { type: 'audio', text: promptText, filePath: audioFileToUse };
    } catch (e) {
      clearInterval(typingInterval);
      logger.error({ e }, 'Failed to download audio media message after retries');
      if (gatewayRef && gatewayRef.sendMessage) {
        await gatewayRef.sendMessage(
          senderJid,
          '⚠️ *Download fehlgeschlagen:*\nDie Sprachnachricht konnte vom WhatsApp-Server nicht heruntergeladen werden. Bitte versuche es noch einmal oder sende deinen Text als Nachricht.'
        ).catch(() => {});
      }
      return null;
    }
  }

  // 4. Video message
  if (message.videoMessage) {
    try {
      const buffer = await downloadMediaWithRetry(msg, 'buffer');
      const filePath = path.join(config.tmpDir, `whatsapp_video_${Date.now()}_${Math.floor(Math.random() * 1000)}.mp4`);
      fs.writeFileSync(filePath, buffer);
      const caption = message.videoMessage.caption ? ` Caption: "${message.videoMessage.caption}"` : '';
      return {
        type: 'video',
        text: `${quotedPrefix}[Received Video File saved at: ${filePath}]${caption} Please inspect and analyze this video file.`,
        filePath
      };
    } catch (e) {
      logger.error({ e }, 'Failed to download video media message after retries');
      if (message.videoMessage.caption) {
        return { type: 'text', text: quotedPrefix + message.videoMessage.caption };
      }
      if (gatewayRef && gatewayRef.sendMessage) {
        await gatewayRef.sendMessage(
          senderJid,
          '⚠️ *Video-Download fehlgeschlagen:*\nDas Video konnte vom WhatsApp-Server nicht heruntergeladen werden. Bitte versuche es erneut.'
        ).catch(() => {});
      }
      return null;
    }
  }

  // 5. Document message
  if (message.documentMessage) {
    try {
      const buffer = await downloadMediaWithRetry(msg, 'buffer');
      const safeName = sanitizeFilename(message.documentMessage.fileName, `doc_${Date.now()}`);
      const filePath = path.join(config.tmpDir, `whatsapp_doc_${Date.now()}_${safeName}`);
      fs.writeFileSync(filePath, buffer);
      const caption = message.documentMessage.caption ? ` Caption: "${message.documentMessage.caption}"` : '';
      return {
        type: 'document',
        text: `${quotedPrefix}[Received Document File saved at: ${filePath}]${caption} Please inspect and process this file.`,
        filePath
      };
    } catch (e) {
      logger.error({ e }, 'Failed to download document media message after retries');
      if (message.documentMessage.caption) {
        return { type: 'text', text: quotedPrefix + message.documentMessage.caption };
      }
      if (gatewayRef && gatewayRef.sendMessage) {
        await gatewayRef.sendMessage(
          senderJid,
          '⚠️ *Dokument-Download fehlgeschlagen:*\nDie Datei konnte vom WhatsApp-Server nicht heruntergeladen werden. Bitte versuche es erneut.'
        ).catch(() => {});
      }
      return null;
    }
  }

  return null;
}

module.exports = {
  startWhatsAppGateway,
  shutdownGateway,
  clearAuthSession,
  isJidAllowed,
  isOutboundTargetAllowed,
  sanitizeFilename,
  getMimeType,
  getGatewayRef: createGatewayRef
};
