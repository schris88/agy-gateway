#!/usr/bin/env node
const { MongoClient } = require('mongodb');
const config = require('../src/config');

function parseArgs(argv) {
  const args = argv.slice(2);
  const command = args[0] && !args[0].startsWith('-') ? args[0] : (args.includes('--help') || args.includes('-h') ? 'help' : 'help');
  const opts = {};

  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--groups-only') {
      opts.groupsOnly = true;
    } else if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const val = args[i + 1];
      if (val !== undefined && !val.startsWith('--')) {
        opts[key] = val;
        i++;
      } else {
        opts[key] = true;
      }
    }
  }
  return { command, opts };
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function formatTs(dateVal) {
  const d = new Date(dateVal);
  if (Number.isNaN(d.getTime())) return 'unknown';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function printHelp() {
  console.log(`
WhatsApp MongoDB Archive Query CLI

Usage:
  node scripts/query-archive.js stats
  node scripts/query-archive.js chats [--search <text>] [--groups-only] [--limit 30]
  node scripts/query-archive.js messages --chat <name-or-jid> [--sender <name>] [--days 30] [--limit 50]
  node scripts/query-archive.js sender --name <person> [--query <keyword>] [--days 180] [--limit 50]
  node scripts/query-archive.js search --query <keyword> [--chat <name>] [--sender <name>] [--days 180] [--limit 40]
`.trim());
}

async function resolveChatJids(db, chatQuery) {
  const regex = new RegExp(escapeRegex(chatQuery), 'i');
  const chats = await db.collection('chats').find({
    $or: [{ _id: regex }, { name: regex }, { aliases: regex }]
  }).toArray();
  const jids = new Set(chats.map(c => c._id));

  if (jids.size === 0) {
    const msgChats = await db.collection('messages').distinct('chatJid', {
      $or: [{ chatJid: regex }, { chatName: regex }]
    });
    msgChats.forEach(j => jids.add(j));
  }
  return { jids: Array.from(jids), chats };
}

async function resolveSenderMatch(db, senderName) {
  const regex = new RegExp(escapeRegex(senderName), 'i');
  const contacts = await db.collection('contacts').find({
    $or: [{ name: regex }, { notify: regex }, { aliases: regex }, { _id: regex }]
  }).toArray();

  const senderJids = new Set();
  for (const c of contacts) {
    if (c._id) senderJids.add(c._id);
    if (c.lid) senderJids.add(c.lid);
    if (c.phoneJid) senderJids.add(c.phoneJid);
  }

  return { regex, senderJids: Array.from(senderJids) };
}

function printMessages(docs, includeChatName = false) {
  if (!docs.length) {
    console.log('No matching messages found.');
    return;
  }
  for (const m of docs) {
    const chatPart = includeChatName ? `[${m.chatName || m.chatJid}] ` : '';
    const quotePart = m.quotedText ? ` (Antwort auf: "${m.quotedText.slice(0, 80)}")` : '';
    console.log(`[${formatTs(m.timestamp)}] ${chatPart}${m.senderName || m.senderJid}:${quotePart} ${m.text}`);
  }
}

async function main() {
  const { command, opts } = parseArgs(process.argv);
  if (command === 'help' || opts.help) {
    printHelp();
    return;
  }

  const client = new MongoClient(config.mongodbUri, { serverSelectionTimeoutMS: 5000 });
  try {
    await client.connect();
    const db = client.db(config.mongodbDb);
    const messagesCol = db.collection('messages');

    if (command === 'stats') {
      const [totalMessages, totalChats, totalContacts, audioCount, oldest, newest] = await Promise.all([
        messagesCol.countDocuments(),
        db.collection('chats').countDocuments(),
        db.collection('contacts').countDocuments(),
        messagesCol.countDocuments({ type: 'audio', audioTranscribed: true }),
        messagesCol.find({}, { projection: { timestamp: 1 } }).sort({ timestamp: 1 }).limit(1).toArray(),
        messagesCol.find({}, { projection: { timestamp: 1 } }).sort({ timestamp: -1 }).limit(1).toArray()
      ]);
      console.log(JSON.stringify({
        database: config.mongodbDb,
        retentionDays: config.archiveRetentionDays,
        totalMessages,
        totalChats,
        totalContacts,
        transcribedAudioCount: audioCount,
        oldestAt: oldest[0]?.timestamp || null,
        newestAt: newest[0]?.timestamp || null
      }, null, 2));
      return;
    }

    if (command === 'chats') {
      const limit = Math.min(200, Math.max(1, parseInt(opts.limit || '30', 10) || 30));
      const filter = {};
      if (opts.groupsOnly) filter.isGroup = true;
      if (opts.search) {
        const regex = new RegExp(escapeRegex(opts.search), 'i');
        filter.$or = [{ name: regex }, { aliases: regex }, { _id: regex }];
      }
      const chats = await db.collection('chats')
        .find(filter)
        .sort({ lastMessageAt: -1, updatedAt: -1 })
        .limit(limit)
        .toArray();

      if (!chats.length) {
        console.log('No archived chats found.');
        return;
      }
      for (const c of chats) {
        const kind = c.isGroup ? 'GROUP' : 'CHAT';
        const last = c.lastMessageAt ? formatTs(c.lastMessageAt) : 'no messages yet';
        console.log(`- [${kind}] ${c.name || c._id} (${c._id}) | last: ${last}`);
      }
      return;
    }

    if (command === 'messages') {
      if (!opts.chat) {
        console.error('Error: --chat <name-or-jid> is required');
        process.exitCode = 1;
        return;
      }
      const limit = Math.min(200, Math.max(1, parseInt(opts.limit || '50', 10) || 50));
      const days = Math.max(1, parseInt(opts.days || '30', 10) || 30);
      const since = new Date(Date.now() - days * 86400 * 1000);

      const { jids } = await resolveChatJids(db, opts.chat);
      if (!jids.length) {
        console.log(`No chat found matching "${opts.chat}".`);
        return;
      }

      const query = { chatJid: { $in: jids }, timestamp: { $gte: since } };
      if (opts.sender) {
        const { regex, senderJids } = await resolveSenderMatch(db, opts.sender);
        query.$or = [{ senderName: regex }];
        if (senderJids.length) query.$or.push({ senderJid: { $in: senderJids } });
      }

      const docs = await messagesCol.find(query).sort({ timestamp: -1 }).limit(limit).toArray();
      docs.reverse();
      printMessages(docs, jids.length > 1);
      return;
    }

    if (command === 'sender') {
      if (!opts.name) {
        console.error('Error: --name <person> is required');
        process.exitCode = 1;
        return;
      }
      const limit = Math.min(200, Math.max(1, parseInt(opts.limit || '50', 10) || 50));
      const days = Math.max(1, parseInt(opts.days || '180', 10) || 180);
      const since = new Date(Date.now() - days * 86400 * 1000);

      const { regex, senderJids } = await resolveSenderMatch(db, opts.name);
      const senderOr = [{ senderName: regex }];
      if (senderJids.length) {
        senderOr.push({ senderJid: { $in: senderJids } });
        // Also include 1:1 chat with that person
        senderOr.push({ chatJid: { $in: senderJids }, isGroup: false });
      }

      const query = { $and: [{ timestamp: { $gte: since } }, { $or: senderOr }] };
      if (opts.query) {
        const qRegex = new RegExp(escapeRegex(opts.query), 'i');
        query.$and.push({ $or: [{ text: qRegex }, { quotedText: qRegex }] });
      }

      const docs = await messagesCol.find(query).sort({ timestamp: -1 }).limit(limit).toArray();
      docs.reverse();
      printMessages(docs, true);
      return;
    }

    if (command === 'search') {
      if (!opts.query) {
        console.error('Error: --query <keyword> is required');
        process.exitCode = 1;
        return;
      }
      const limit = Math.min(200, Math.max(1, parseInt(opts.limit || '40', 10) || 40));
      const days = Math.max(1, parseInt(opts.days || '180', 10) || 180);
      const since = new Date(Date.now() - days * 86400 * 1000);
      const qRegex = new RegExp(escapeRegex(opts.query), 'i');

      const andClauses = [
        { timestamp: { $gte: since } },
        { $or: [{ text: qRegex }, { quotedText: qRegex }] }
      ];

      if (opts.chat) {
        const { jids } = await resolveChatJids(db, opts.chat);
        if (!jids.length) {
          console.log(`No chat found matching "${opts.chat}".`);
          return;
        }
        andClauses.push({ chatJid: { $in: jids } });
      }

      if (opts.sender) {
        const { regex, senderJids } = await resolveSenderMatch(db, opts.sender);
        const sOr = [{ senderName: regex }];
        if (senderJids.length) sOr.push({ senderJid: { $in: senderJids } });
        andClauses.push({ $or: sOr });
      }

      const docs = await messagesCol.find({ $and: andClauses }).sort({ timestamp: -1 }).limit(limit).toArray();
      docs.reverse();
      printMessages(docs, true);
      return;
    }

    console.error(`Unknown command: ${command}`);
    printHelp();
    process.exitCode = 1;
  } finally {
    await client.close().catch(() => {});
  }
}

main().catch((err) => {
  console.error(`Archive query error: ${err.message}`);
  process.exit(1);
});
