const { MongoClient } = require('mongodb');
const { areJidsSameUser, jidNormalizedUser } = require('@whiskeysockets/baileys');
const logger = require('./logger');
const config = require('./config');
const { transcribeAudioBuffer } = require('./audioTranscriber');

const MAX_TRANSCRIPTION_QUEUE = 50;
const MAX_HISTORY_AUDIO_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_HISTORY_AUDIO_PER_SYNC = 15;

let client = null;
let db = null;
let initPromise = null;
let transcriptionRunning = false;
const transcriptionQueue = [];

const chatNameCache = new Map();
const contactNameCache = new Map();

function getTimestampMs(ts) {
  if (!ts) return null;
  if (typeof ts === 'number') return ts * 1000;
  if (typeof ts === 'bigint') return Number(ts) * 1000;
  if (typeof ts === 'string') return Number(ts) * 1000;
  if (typeof ts === 'object') {
    if (typeof ts.toNumber === 'function') return ts.toNumber() * 1000;
    if ('low' in ts) return (ts.low + (ts.high || 0) * 4294967296) * 1000;
  }
  const n = Number(ts);
  return Number.isNaN(n) ? null : n * 1000;
}

function unwrapMessage(rawMessage) {
  let msg = rawMessage;
  for (let i = 0; i < 5 && msg; i++) {
    if (msg.ephemeralMessage?.message) {
      msg = msg.ephemeralMessage.message;
    } else if (msg.viewOnceMessage?.message) {
      msg = msg.viewOnceMessage.message;
    } else if (msg.viewOnceMessageV2?.message) {
      msg = msg.viewOnceMessageV2.message;
    } else if (msg.viewOnceMessageV2Extension?.message) {
      msg = msg.viewOnceMessageV2Extension.message;
    } else if (msg.documentWithCaptionMessage?.message) {
      msg = msg.documentWithCaptionMessage.message;
    } else if (msg.editedMessage?.message?.protocolMessage?.editedMessage) {
      msg = msg.editedMessage.message.protocolMessage.editedMessage;
    } else if (msg.editedMessage?.message) {
      msg = msg.editedMessage.message;
    } else {
      break;
    }
  }
  return msg;
}

function extractQuotedSnippet(message) {
  if (!message) return '';
  const contextInfo =
    message.extendedTextMessage?.contextInfo ||
    message.imageMessage?.contextInfo ||
    message.videoMessage?.contextInfo ||
    message.audioMessage?.contextInfo ||
    message.documentMessage?.contextInfo;

  if (!contextInfo?.quotedMessage) return '';

  const q = unwrapMessage(contextInfo.quotedMessage);
  if (!q) return '';
  if (q.conversation) return q.conversation.slice(0, 300);
  if (q.extendedTextMessage?.text) return q.extendedTextMessage.text.slice(0, 300);
  if (q.imageMessage) return q.imageMessage.caption ? `[Bild] ${q.imageMessage.caption.slice(0, 200)}` : '[Bild]';
  if (q.videoMessage) return q.videoMessage.caption ? `[Video] ${q.videoMessage.caption.slice(0, 200)}` : '[Video]';
  if (q.documentMessage) return `[Dokument: ${q.documentMessage.fileName || 'Datei'}]`;
  if (q.audioMessage) return '[Sprachnachricht]';
  return '';
}

function isSelfChatJid(chatJid, meUser) {
  if (!chatJid || !meUser) return false;
  const normalizedTarget = jidNormalizedUser(chatJid);
  const targetNum = normalizedTarget.split('@')[0].replace(/[^0-9]/g, '');
  const myNum = meUser?.id ? jidNormalizedUser(meUser.id).split('@')[0].replace(/[^0-9]/g, '') : '';
  const myLid = meUser?.lid ? jidNormalizedUser(meUser.lid).split('@')[0].replace(/[^0-9]/g, '') : '';

  return Boolean(
    (meUser?.id && areJidsSameUser(chatJid, meUser.id)) ||
    (meUser?.lid && areJidsSameUser(chatJid, meUser.lid)) ||
    (myNum && targetNum === myNum) ||
    (myLid && targetNum === myLid)
  );
}

/**
 * Pure extractor for archivable WhatsApp messages.
 * Skips Self-Chat, broadcasts/newsletters, excluded JIDs, protocol noise, and expired messages.
 * Never downloads images or documents; marks audio for async transcription.
 */
function extractArchivableMessage(msg, meUser, resolveNames = {}) {
  if (!msg || !msg.key || !msg.key.remoteJid || !msg.message) {
    return null;
  }

  const rawRemoteJid = msg.key.remoteJid;
  if (rawRemoteJid === 'status@broadcast' || rawRemoteJid.endsWith('@newsletter')) {
    return null;
  }

  const rawChatJid = jidNormalizedUser(rawRemoteJid);
  const isGroup = rawChatJid.endsWith('@g.us');
  const chatJid = (!isGroup && resolveNames.canonicalChatJid)
    ? jidNormalizedUser(resolveNames.canonicalChatJid)
    : rawChatJid;

  if (config.archiveExcludeJids.includes(chatJid) || config.archiveExcludeJids.includes(rawChatJid)) {
    return null;
  }

  if (isSelfChatJid(chatJid, meUser) || isSelfChatJid(rawChatJid, meUser)) {
    return null;
  }

  const unwrapped = unwrapMessage(msg.message);
  if (!unwrapped) return null;

  // Ignore non-content protocol/reaction/distribution messages
  if (
    unwrapped.protocolMessage ||
    unwrapped.senderKeyDistributionMessage ||
    unwrapped.reactionMessage ||
    unwrapped.pollUpdateMessage ||
    unwrapped.keepInChatMessage
  ) {
    return null;
  }

  const tsMs = getTimestampMs(msg.messageTimestamp) || Date.now();
  const retentionMs = config.archiveRetentionDays * 86400 * 1000;
  if (Date.now() - tsMs > retentionMs) {
    return null;
  }

  const fromMe = !!msg.key.fromMe;

  const rawSenderJid = fromMe
    ? (meUser?.id || meUser?.lid || '')
    : (isGroup ? (msg.key.participant || msg.key.participantPn || '') : chatJid);
  const senderJid = rawSenderJid ? jidNormalizedUser(rawSenderJid) : '';
  const senderFallbackNum = senderJid ? senderJid.split('@')[0] : 'Unbekannt';

  const resolvedContact = typeof resolveNames.getContactName === 'function'
    ? resolveNames.getContactName(senderJid)
    : contactNameCache.get(senderJid);
  const resolvedChat = typeof resolveNames.getChatName === 'function'
    ? resolveNames.getChatName(chatJid)
    : chatNameCache.get(chatJid);
  const chatContactName = !isGroup
    ? (typeof resolveNames.getContactName === 'function'
      ? resolveNames.getContactName(chatJid)
      : contactNameCache.get(chatJid))
    : null;

  const senderName = fromMe
    ? 'Me'
    : (msg.pushName || resolvedContact || senderFallbackNum);

  // Never overwrite a 1:1 chat name with 'Me' when the outgoing message is fromMe
  const chatName = resolvedChat || (!isGroup ? (fromMe ? (chatContactName || chatJid) : senderName) : chatJid);
  const quotedText = extractQuotedSnippet(unwrapped);

  let type = null;
  let text = '';
  let audioDurationSec = 0;
  let needsTranscription = false;
  let fileName = null;

  if (unwrapped.conversation) {
    type = 'text';
    text = unwrapped.conversation;
  } else if (unwrapped.extendedTextMessage?.text) {
    type = 'text';
    text = unwrapped.extendedTextMessage.text;
  } else if (unwrapped.audioMessage) {
    type = 'audio';
    audioDurationSec = unwrapped.audioMessage.seconds || 0;
    if (config.archiveTranscribeAudio) {
      needsTranscription = true;
      text = `[Sprachnachricht (${audioDurationSec}s) - wird transkribiert...]`;
    } else {
      text = `[Sprachnachricht (${audioDurationSec}s)]`;
    }
  } else if (unwrapped.imageMessage) {
    type = 'image';
    const caption = (unwrapped.imageMessage.caption || '').trim();
    text = caption ? `[Bild] ${caption}` : '[Bild]';
  } else if (unwrapped.videoMessage) {
    type = 'video';
    const caption = (unwrapped.videoMessage.caption || '').trim();
    text = caption ? `[Video] ${caption}` : '[Video]';
  } else if (unwrapped.documentMessage) {
    type = 'document';
    fileName = unwrapped.documentMessage.fileName || 'Datei';
    const caption = (unwrapped.documentMessage.caption || '').trim();
    text = caption ? `[Dokument: ${fileName}] ${caption}` : `[Dokument: ${fileName}]`;
  } else if (unwrapped.pollCreationMessage || unwrapped.pollCreationMessageV3) {
    const poll = unwrapped.pollCreationMessage || unwrapped.pollCreationMessageV3;
    type = 'poll';
    const opts = Array.isArray(poll.options)
      ? poll.options.map(o => o.optionName).filter(Boolean).join(', ')
      : '';
    text = opts ? `[Umfrage] ${poll.name} (Optionen: ${opts})` : `[Umfrage] ${poll.name || ''}`;
  } else if (unwrapped.locationMessage) {
    type = 'location';
    const label = unwrapped.locationMessage.name || unwrapped.locationMessage.address || '';
    text = label ? `[Standort] ${label}` : '[Standort]';
  } else if (unwrapped.contactMessage) {
    type = 'contact';
    text = `[Kontakt] ${unwrapped.contactMessage.displayName || ''}`.trim();
  }

  if (!type || !text) {
    return null;
  }

  const messageId = msg.key.id || `${tsMs}_${Math.random().toString(36).slice(2, 8)}`;

  return {
    _id: `${chatJid}:${messageId}`,
    messageId,
    chatJid,
    chatName,
    isGroup,
    senderJid,
    senderName,
    fromMe,
    type,
    text,
    quotedText: quotedText || null,
    fileName,
    audioDurationSec: type === 'audio' ? audioDurationSec : null,
    audioTranscribed: type === 'audio' ? (needsTranscription ? null : false) : null,
    needsTranscription,
    timestamp: new Date(tsMs)
  };
}

async function ensureIndexes(database) {
  const messagesCol = database.collection('messages');
  const chatsCol = database.collection('chats');
  const contactsCol = database.collection('contacts');

  const ttlSeconds = config.archiveRetentionDays * 86400;
  try {
    const existingIndexes = await messagesCol.indexes();
    const ttlIdx = existingIndexes.find(idx => idx.name === 'timestamp_ttl');
    if (ttlIdx && ttlIdx.expireAfterSeconds !== ttlSeconds) {
      await database.command({
        collMod: 'messages',
        index: { name: 'timestamp_ttl', expireAfterSeconds: ttlSeconds }
      });
    }
  } catch (e) {
    logger.warn(`Failed checking/updating TTL index: ${e.message}`);
  }

  await messagesCol.createIndex(
    { timestamp: 1 },
    { expireAfterSeconds: ttlSeconds, name: 'timestamp_ttl' }
  );
  await messagesCol.createIndex({ chatJid: 1, timestamp: -1 });
  await messagesCol.createIndex({ senderName: 1, timestamp: -1 });
  await messagesCol.createIndex(
    { text: 'text', chatName: 'text', senderName: 'text', quotedText: 'text' },
    { default_language: 'german', name: 'archive_text_search' }
  );

  await chatsCol.createIndex({ name: 1 });
  await chatsCol.createIndex({ lastMessageAt: -1 });

  await contactsCol.createIndex({ name: 1 });
  await contactsCol.createIndex({ lid: 1 });
  await contactsCol.createIndex({ phoneJid: 1 });
}

async function seedCaches(database) {
  try {
    const chats = await database.collection('chats').find({}, { projection: { _id: 1, name: 1 } }).toArray();
    for (const c of chats) {
      if (c._id && c.name) chatNameCache.set(c._id, c.name);
    }
    const contacts = await database.collection('contacts').find({}, { projection: { _id: 1, name: 1, notify: 1 } }).toArray();
    for (const c of contacts) {
      const display = c.name || c.notify;
      if (c._id && display) contactNameCache.set(c._id, display);
    }
  } catch (e) {
    logger.warn(`Failed seeding archive name caches: ${e.message}`);
  }
}

async function initArchive() {
  if (!config.archiveEnabled) {
    logger.info('WhatsApp passive archive is disabled via WHATSAPP_ARCHIVE_ENABLED=false.');
    return null;
  }
  if (db) return db;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    try {
      const mongoClient = new MongoClient(config.mongodbUri, {
        serverSelectionTimeoutMS: 5000,
        connectTimeoutMS: 5000
      });
      await mongoClient.connect();
      client = mongoClient;
      db = mongoClient.db(config.mongodbDb);
      await ensureIndexes(db);
      await seedCaches(db);
      logger.info(`🗄️ MongoDB WhatsApp Archive connected (${config.mongodbDb}, retention: ${config.archiveRetentionDays}d)`);
      return db;
    } catch (err) {
      logger.warn(`MongoDB archive unavailable (${err.message}). Passive archiving paused until available.`);
      client = null;
      db = null;
      return null;
    } finally {
      initPromise = null;
    }
  })();

  return initPromise;
}

async function getArchiveDb() {
  if (db) return db;
  return initArchive();
}

async function closeArchive() {
  transcriptionQueue.length = 0;
  if (client) {
    try {
      await client.close();
    } catch (e) {}
    client = null;
    db = null;
  }
}

async function upsertContacts(contacts = []) {
  if (!config.archiveEnabled || !Array.isArray(contacts) || contacts.length === 0) return;
  const database = await getArchiveDb();
  if (!database) return;

  const ops = [];
  for (const c of contacts) {
    const rawId = c.id || c.jid;
    if (!rawId) continue;
    const jid = jidNormalizedUser(rawId);
    const name = (c.name || c.notify || c.verifiedName || '').trim();
    const lid = c.lid ? jidNormalizedUser(c.lid) : undefined;
    const phoneJid = c.phoneNumber ? jidNormalizedUser(c.phoneNumber) : (jid.endsWith('@s.whatsapp.net') ? jid : undefined);

    if (name) {
      contactNameCache.set(jid, name);
      if (lid) contactNameCache.set(lid, name);
      if (phoneJid) contactNameCache.set(phoneJid, name);
    }

    const setFields = { updatedAt: new Date() };
    if (name) setFields.name = name;
    if (c.notify) setFields.notify = c.notify;
    if (lid) setFields.lid = lid;
    if (phoneJid) setFields.phoneJid = phoneJid;

    const updateDoc = { $set: setFields };
    const aliases = [c.name, c.notify, c.verifiedName].filter(Boolean);
    if (aliases.length > 0) {
      updateDoc.$addToSet = { aliases: { $each: aliases } };
    }

    ops.push({
      updateOne: {
        filter: { _id: jid },
        update: updateDoc,
        upsert: true
      }
    });
  }

  if (ops.length > 0) {
    await database.collection('contacts').bulkWrite(ops, { ordered: false }).catch((e) => {
      logger.warn(`Failed upserting contacts to archive: ${e.message}`);
    });
  }
}

async function upsertChats(chats = []) {
  if (!config.archiveEnabled || !Array.isArray(chats) || chats.length === 0) return;
  const database = await getArchiveDb();
  if (!database) return;

  const ops = [];
  for (const ch of chats) {
    const rawId = ch.id || ch.jid;
    if (!rawId || rawId === 'status@broadcast' || rawId.endsWith('@newsletter')) continue;
    const chatJid = jidNormalizedUser(rawId);
    const name = (ch.subject || ch.name || '').trim();
    const isGroup = chatJid.endsWith('@g.us');

    if (name) {
      chatNameCache.set(chatJid, name);
    }

    const setFields = { isGroup, updatedAt: new Date() };
    if (name) setFields.name = name;
    if (Array.isArray(ch.participants)) {
      setFields.participantCount = ch.participants.length;
    }

    const updateDoc = { $set: setFields };
    if (name) {
      updateDoc.$addToSet = { aliases: name };
    }

    ops.push({
      updateOne: {
        filter: { _id: chatJid },
        update: updateDoc,
        upsert: true
      }
    });
  }

  if (ops.length > 0) {
    await database.collection('chats').bulkWrite(ops, { ordered: false }).catch((e) => {
      logger.warn(`Failed upserting chats to archive: ${e.message}`);
    });
  }
}

async function syncGroupsFromSocket(sock) {
  if (!config.archiveEnabled || !sock || typeof sock.groupFetchAllParticipating !== 'function') return;
  try {
    const groupsMap = await sock.groupFetchAllParticipating();
    const groups = Object.values(groupsMap || {});
    if (groups.length > 0) {
      await upsertChats(groups);
      logger.info(`📚 Synced ${groups.length} WhatsApp group name(s) into archive.`);
    }
  } catch (e) {
    logger.warn(`Failed syncing group metadata for archive: ${e.message}`);
  }
}

function enqueueAudioTranscription(job) {
  if (transcriptionQueue.length >= MAX_TRANSCRIPTION_QUEUE) {
    logger.warn('Archive audio transcription queue full — skipping oldest item');
    transcriptionQueue.shift();
  }
  transcriptionQueue.push(job);
  processTranscriptionQueue().catch((e) => {
    logger.warn(`Transcription queue error: ${e.message}`);
  });
}

async function processTranscriptionQueue() {
  if (transcriptionRunning) return;
  transcriptionRunning = true;

  try {
    while (transcriptionQueue.length > 0) {
      const job = transcriptionQueue.shift();
      const { docId, msg, durationSec, downloadAudioFn } = job;
      try {
        const buffer = await downloadAudioFn(msg);
        const { text } = await transcribeAudioBuffer(buffer, {
          tmpDir: config.tmpDir,
          prefix: 'whatsapp_arch_audio',
          keepFile: false
        });

        const database = await getArchiveDb();
        if (!database) continue;

        if (text) {
          await database.collection('messages').updateOne(
            { _id: docId },
            { $set: { text: `[Sprachnachricht]: ${text}`, audioTranscribed: true } }
          );
          logger.info(`🎙️ Archived transcribed voice note for ${docId}`);
        } else {
          await database.collection('messages').updateOne(
            { _id: docId },
            { $set: { text: `[Sprachnachricht (${durationSec}s) - keine Sprache erkannt]`, audioTranscribed: false } }
          );
        }
      } catch (err) {
        logger.warn(`Background archive audio transcription failed for ${docId}: ${err.message}`);
        try {
          const database = await getArchiveDb();
          if (database) {
            await database.collection('messages').updateOne(
              { _id: docId },
              { $set: { text: `[Sprachnachricht (${durationSec}s) - Transkription fehlgeschlagen]`, audioTranscribed: false } }
            );
          }
        } catch (dbErr) {}
      }
    }
  } finally {
    transcriptionRunning = false;
  }
}

async function archiveMessage(msg, options = {}) {
  if (!config.archiveEnabled) return null;
  const {
    meUser,
    source = 'live',
    downloadAudioFn = null,
    allowHistoryAudio = false,
    maxHistoryAudioAgeMs = MAX_HISTORY_AUDIO_AGE_MS,
    canonicalChatJid = undefined
  } = options;

  const doc = extractArchivableMessage(msg, meUser, canonicalChatJid ? { canonicalChatJid } : {});
  if (!doc) return null;

  const database = await getArchiveDb();
  if (!database) return null;

  const { needsTranscription, ...persistedDoc } = doc;

  // Insert only if new so we don't overwrite already-transcribed audio on reconnect
  const insertRes = await database.collection('messages').updateOne(
    { _id: persistedDoc._id },
    { $setOnInsert: persistedDoc },
    { upsert: true }
  );

  // Update chat index & lastMessageAt (never save 'Me' as a chat name)
  const chatUpdate = {
    $max: { lastMessageAt: persistedDoc.timestamp },
    $set: { isGroup: persistedDoc.isGroup, updatedAt: new Date() }
  };
  if (persistedDoc.chatName && persistedDoc.chatName !== persistedDoc.chatJid && persistedDoc.chatName !== 'Me') {
    chatNameCache.set(persistedDoc.chatJid, persistedDoc.chatName);
    chatUpdate.$set.name = persistedDoc.chatName;
    chatUpdate.$addToSet = { aliases: persistedDoc.chatName };
  }
  await database.collection('chats').updateOne(
    { _id: persistedDoc.chatJid },
    chatUpdate,
    { upsert: true }
  );

  // Update contact name if pushName was learned
  if (!persistedDoc.fromMe && msg.pushName && persistedDoc.senderJid) {
    contactNameCache.set(persistedDoc.senderJid, msg.pushName);
    if (!persistedDoc.isGroup && persistedDoc.chatJid === persistedDoc.senderJid) {
      chatNameCache.set(persistedDoc.chatJid, msg.pushName);
    }
    await database.collection('contacts').updateOne(
      { _id: persistedDoc.senderJid },
      {
        $set: { notify: msg.pushName, updatedAt: new Date() },
        $setOnInsert: { name: msg.pushName },
        $addToSet: { aliases: msg.pushName }
      },
      { upsert: true }
    );
  }

  let audioQueued = false;
  // Enqueue background audio transcription only for newly inserted audio messages
  if (insertRes.upsertedCount > 0 && needsTranscription && downloadAudioFn) {
    const isRecentEnough = Date.now() - persistedDoc.timestamp.getTime() <= maxHistoryAudioAgeMs;
    if (source === 'live' || (allowHistoryAudio && isRecentEnough)) {
      enqueueAudioTranscription({
        docId: persistedDoc._id,
        msg,
        durationSec: persistedDoc.audioDurationSec || 0,
        downloadAudioFn
      });
      audioQueued = true;
    } else {
      await database.collection('messages').updateOne(
        { _id: persistedDoc._id },
        { $set: { text: `[Sprachnachricht (${persistedDoc.audioDurationSec || 0}s)]`, audioTranscribed: false } }
      );
    }
  }

  return {
    doc: persistedDoc,
    inserted: insertRes.upsertedCount > 0,
    audioQueued
  };
}

async function archiveHistoryBatch(historyData = {}, options = {}) {
  if (!config.archiveEnabled) {
    return {
      archivedCount: 0,
      insertedCount: 0,
      audioQueuedCount: 0,
      chatJids: [],
      syncType: historyData.syncType ?? null,
      peerDataRequestSessionId: historyData.peerDataRequestSessionId || null
    };
  }
  const { chats = [], contacts = [], messages = [] } = historyData;
  await upsertContacts(contacts);
  await upsertChats(chats);

  // Process newest messages first so recent audio cap favors recent voice notes
  const sorted = [...messages].sort((a, b) => (getTimestampMs(b.messageTimestamp) || 0) - (getTimestampMs(a.messageTimestamp) || 0));
  const audioCountsByChat = new Map();
  const chatJids = new Set();
  if (options.canonicalChatJid) {
    chatJids.add(jidNormalizedUser(options.canonicalChatJid));
  }
  for (const ch of chats) {
    if (ch?.id) chatJids.add(jidNormalizedUser(ch.id));
    if (ch?.lidJid) chatJids.add(jidNormalizedUser(ch.lidJid));
  }
  let archivedCount = 0;
  let insertedCount = 0;
  let audioQueuedCount = 0;

  for (const msg of sorted) {
    try {
      const rawChat = msg?.key?.remoteJid;
      const normalizedChat = rawChat ? jidNormalizedUser(rawChat) : '';
      const effectiveChat = (!normalizedChat.endsWith('@g.us') && options.canonicalChatJid)
        ? jidNormalizedUser(options.canonicalChatJid)
        : normalizedChat;
      const chatOverride = (effectiveChat && typeof options.getChatAudioOptions === 'function')
        ? options.getChatAudioOptions(effectiveChat)
        : null;
      const maxHistoryAudio = chatOverride?.maxHistoryAudio ?? options.maxHistoryAudio ?? MAX_HISTORY_AUDIO_PER_SYNC;
      const maxHistoryAudioAgeMs = chatOverride?.maxHistoryAudioAgeMs ?? options.maxHistoryAudioAgeMs ?? MAX_HISTORY_AUDIO_AGE_MS;
      const usedForChat = audioCountsByChat.get(effectiveChat) || 0;
      const allowHistoryAudio = usedForChat < maxHistoryAudio;

      const res = await archiveMessage(msg, {
        ...options,
        source: 'history',
        allowHistoryAudio,
        maxHistoryAudioAgeMs,
        canonicalChatJid: options.canonicalChatJid
      });
      if (res && res.doc) {
        archivedCount++;
        chatJids.add(res.doc.chatJid);
        if (res.inserted) insertedCount++;
        if (res.audioQueued) {
          audioQueuedCount++;
          audioCountsByChat.set(res.doc.chatJid, usedForChat + 1);
        }
      }
    } catch (e) {
      // Never abort remaining history batch on a single malformed message
    }
  }

  return {
    archivedCount,
    insertedCount,
    audioQueuedCount,
    chatJids: Array.from(chatJids),
    syncType: historyData.syncType ?? null,
    peerDataRequestSessionId: historyData.peerDataRequestSessionId || null
  };
}

function parseBackfillDays(token) {
  if (!token || typeof token !== 'string') return null;
  const trimmed = token.trim().toLowerCase();
  const match = trimmed.match(/^(\d+)(d|w)?$/);
  if (!match) return null;

  const value = parseInt(match[1], 10);
  const unit = match[2] || '';
  if (!Number.isFinite(value) || value <= 0) return null;
  // Avoid misinterpreting 4-digit years (e.g. "2026") at the end of a group name as days
  if (!unit && value > 365) return null;

  const rawDays = unit === 'w' ? value * 7 : value;
  return Math.max(1, Math.min(rawDays, config.archiveRetentionDays));
}

async function findChatsByQuery(queryText) {
  const database = await getArchiveDb();
  if (!database || !queryText || !queryText.trim()) return [];
  const clean = queryText.trim();
  const chatsCol = database.collection('chats');

  const exactById = await chatsCol.findOne({ _id: clean });
  if (exactById) return [exactById];

  const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const exactNameMatches = await chatsCol
    .find({ name: new RegExp(`^${escaped}$`, 'i') })
    .sort({ lastMessageAt: -1, updatedAt: -1 })
    .limit(10)
    .toArray();
  if (exactNameMatches.length > 0) return exactNameMatches;

  const fuzzyRegex = new RegExp(escaped, 'i');
  const fullMatches = await chatsCol
    .find({ $or: [{ name: fuzzyRegex }, { aliases: fuzzyRegex }, { _id: fuzzyRegex }] })
    .sort({ lastMessageAt: -1, updatedAt: -1 })
    .limit(10)
    .toArray();
  if (fullMatches.length > 0) return fullMatches;

  // Token fallback (e.g. "marco kienzler" matches "Marco.K")
  const tokens = clean.split(/\s+/).map(t => t.trim()).filter(t => t.length >= 3);
  if (tokens.length > 1) {
    const tokenOr = [];
    for (const tok of tokens) {
      const tokRegex = new RegExp(tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      tokenOr.push({ name: tokRegex }, { aliases: tokRegex }, { _id: tokRegex });
    }
    return chatsCol
      .find({ $or: tokenOr })
      .sort({ lastMessageAt: -1, updatedAt: -1 })
      .limit(10)
      .toArray();
  }

  return [];
}

async function getOldestMessageForChat(chatJid) {
  const database = await getArchiveDb();
  if (!database || !chatJid) return null;
  const normalized = jidNormalizedUser(chatJid);
  const docs = await database.collection('messages')
    .find({ chatJid: normalized }, { projection: { messageId: 1, chatJid: 1, fromMe: 1, timestamp: 1 } })
    .sort({ timestamp: 1 })
    .limit(1)
    .toArray();
  return docs[0] || null;
}

async function countMessagesForChat(chatJid) {
  const database = await getArchiveDb();
  if (!database || !chatJid) return 0;
  return database.collection('messages').countDocuments({ chatJid: jidNormalizedUser(chatJid) });
}

async function getArchiveStats() {
  const database = await getArchiveDb();
  if (!database) {
    return { available: false };
  }
  const messagesCol = database.collection('messages');
  const [totalMessages, totalChats, totalContacts, transcribedAudioCount, oldestArr, newestArr] = await Promise.all([
    messagesCol.countDocuments(),
    database.collection('chats').countDocuments(),
    database.collection('contacts').countDocuments(),
    messagesCol.countDocuments({ type: 'audio', audioTranscribed: true }),
    messagesCol.find({}, { projection: { timestamp: 1 } }).sort({ timestamp: 1 }).limit(1).toArray(),
    messagesCol.find({}, { projection: { timestamp: 1 } }).sort({ timestamp: -1 }).limit(1).toArray()
  ]);

  return {
    available: true,
    dbName: config.mongodbDb,
    retentionDays: config.archiveRetentionDays,
    totalMessages,
    totalChats,
    totalContacts,
    transcribedAudioCount,
    oldestAt: oldestArr[0]?.timestamp || null,
    newestAt: newestArr[0]?.timestamp || null
  };
}

async function listRecentChats(filterText = '', limit = 20) {
  const database = await getArchiveDb();
  if (!database) return [];

  const query = {};
  if (filterText && filterText.trim()) {
    const escaped = filterText.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(escaped, 'i');
    query.$or = [{ name: regex }, { aliases: regex }, { _id: regex }];
  }

  return database.collection('chats')
    .find(query)
    .sort({ lastMessageAt: -1, updatedAt: -1 })
    .limit(limit)
    .toArray();
}

module.exports = {
  initArchive,
  closeArchive,
  getArchiveDb,
  upsertContacts,
  upsertChats,
  syncGroupsFromSocket,
  extractArchivableMessage,
  archiveMessage,
  archiveHistoryBatch,
  getArchiveStats,
  listRecentChats,
  unwrapMessage,
  parseBackfillDays,
  findChatsByQuery,
  getOldestMessageForChat,
  countMessagesForChat
};
