const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-archive-test-'));
process.env.AUTH_DIR = path.join(tempRoot, 'auth');
process.env.TMP_DIR = path.join(tempRoot, 'tmp');
process.env.LOG_LEVEL = 'silent';
process.env.WHATSAPP_ALLOW_SELF = 'true';
process.env.WHATSAPP_ALLOW_GROUPS = 'false';
process.env.WHATSAPP_ALLOWED_NUMBERS = '';
process.env.WHATSAPP_ARCHIVE_EXCLUDE_JIDS = '491700000000@s.whatsapp.net';

const { isOutboundTargetAllowed } = require('../src/gateway');
const { extractArchivableMessage, parseBackfillDays } = require('../src/chatArchive');
const { parseBackfillCommandArgs } = require('../src/commandHandler');

test.after(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

test('isOutboundTargetAllowed permits only Self-Chat and blocks groups and other contacts', () => {
  const meUser = { id: '491701234567:12@s.whatsapp.net', lid: '123456789012345@lid' };

  assert.equal(isOutboundTargetAllowed('491701234567@s.whatsapp.net', meUser), true);
  assert.equal(isOutboundTargetAllowed('123456789012345@lid', meUser), true);

  assert.equal(isOutboundTargetAllowed('120363023017595482@g.us', meUser), false);
  assert.equal(isOutboundTargetAllowed('491769999999@s.whatsapp.net', meUser), false);
  assert.equal(isOutboundTargetAllowed('', meUser), false);
});

test('extractArchivableMessage extracts group text and quoted context cleanly', () => {
  const meUser = { id: '491701234567:12@s.whatsapp.net', lid: '123456789012345@lid' };
  const nowSec = Math.floor(Date.now() / 1000);

  const msg = {
    key: {
      id: 'MSG1',
      remoteJid: '120363023017595482@g.us',
      participant: '491761112233@s.whatsapp.net',
      fromMe: false
    },
    pushName: 'Marco',
    messageTimestamp: nowSec,
    message: {
      ephemeralMessage: {
        message: {
          extendedTextMessage: {
            text: 'Arbeit fällt morgen wegen Konferenz aus!',
            contextInfo: {
              quotedMessage: {
                conversation: 'Weiß jemand was wegen morgen?'
              }
            }
          }
        }
      }
    }
  };

  const doc = extractArchivableMessage(msg, meUser, {
    getChatName: () => 'Elterngruppe 4b'
  });

  assert.ok(doc);
  assert.equal(doc.chatJid, '120363023017595482@g.us');
  assert.equal(doc.chatName, 'Elterngruppe 4b');
  assert.equal(doc.isGroup, true);
  assert.equal(doc.senderName, 'Marco');
  assert.equal(doc.type, 'text');
  assert.equal(doc.text, 'Arbeit fällt morgen wegen Konferenz aus!');
  assert.equal(doc.quotedText, 'Weiß jemand was wegen morgen?');
  assert.equal(doc.needsTranscription, false);
});

test('extractArchivableMessage keeps image/document metadata without downloading and flags audio for transcription', () => {
  const meUser = { id: '491701234567:12@s.whatsapp.net' };
  const nowSec = Math.floor(Date.now() / 1000);

  const imgDoc = extractArchivableMessage({
    key: { id: 'IMG1', remoteJid: '491761112233@s.whatsapp.net', fromMe: false },
    pushName: 'Marco',
    messageTimestamp: nowSec,
    message: { imageMessage: { caption: 'Klassenliste' } }
  }, meUser);

  assert.equal(imgDoc.type, 'image');
  assert.equal(imgDoc.text, '[Bild] Klassenliste');
  assert.equal(imgDoc.needsTranscription, false);

  const pdfDoc = extractArchivableMessage({
    key: { id: 'PDF1', remoteJid: '120363023017595482@g.us', participant: '491761112233@s.whatsapp.net', fromMe: false },
    pushName: 'Marco',
    messageTimestamp: nowSec,
    message: { documentMessage: { fileName: 'elternbrief.pdf', caption: 'Bitte unterschreiben' } }
  }, meUser);

  assert.equal(pdfDoc.type, 'document');
  assert.equal(pdfDoc.text, '[Dokument: elternbrief.pdf] Bitte unterschreiben');
  assert.equal(pdfDoc.needsTranscription, false);

  const audioDoc = extractArchivableMessage({
    key: { id: 'AUD1', remoteJid: '120363023017595482@g.us', participant: '491761112233@s.whatsapp.net', fromMe: false },
    pushName: 'Marco',
    messageTimestamp: nowSec,
    message: { audioMessage: { seconds: 18 } }
  }, meUser);

  assert.equal(audioDoc.type, 'audio');
  assert.equal(audioDoc.audioDurationSec, 18);
  assert.equal(audioDoc.needsTranscription, true);
});

test('extractArchivableMessage skips Self-Chat, broadcasts, protocol messages, and excluded JIDs', () => {
  const meUser = { id: '491701234567:12@s.whatsapp.net', lid: '123456789012345@lid' };
  const nowSec = Math.floor(Date.now() / 1000);

  assert.equal(extractArchivableMessage({
    key: { id: 'S1', remoteJid: '491701234567@s.whatsapp.net', fromMe: true },
    messageTimestamp: nowSec,
    message: { conversation: '/status' }
  }, meUser), null);

  assert.equal(extractArchivableMessage({
    key: { id: 'B1', remoteJid: 'status@broadcast', fromMe: false },
    messageTimestamp: nowSec,
    message: { conversation: 'status' }
  }, meUser), null);

  assert.equal(extractArchivableMessage({
    key: { id: 'P1', remoteJid: '120363023017595482@g.us', fromMe: false },
    messageTimestamp: nowSec,
    message: { protocolMessage: { type: 0 } }
  }, meUser), null);

  assert.equal(extractArchivableMessage({
    key: { id: 'E1', remoteJid: '491700000000@s.whatsapp.net', fromMe: false },
    messageTimestamp: nowSec,
    message: { conversation: 'secret' }
  }, meUser), null);
});

test('scripts/query-archive.js --help exits cleanly', () => {
  const out = execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'query-archive.js'), '--help'], {
    encoding: 'utf-8'
  });
  assert.ok(out.includes('WhatsApp MongoDB Archive Query CLI'));
});

test('parseBackfillDays and parseBackfillCommandArgs handle durations vs chat names safely', () => {
  assert.equal(parseBackfillDays('14d'), 14);
  assert.equal(parseBackfillDays('2w'), 14);
  assert.equal(parseBackfillDays('30'), 30);
  assert.equal(parseBackfillDays('4b'), null);
  assert.equal(parseBackfillDays('2026'), null);
  assert.equal(parseBackfillDays('999d'), 180);

  assert.deepEqual(parseBackfillCommandArgs('Schulweggruppe 14d'), { chatQuery: 'Schulweggruppe', days: 14 });
  assert.deepEqual(parseBackfillCommandArgs('Elterngruppe 4b'), { chatQuery: 'Elterngruppe 4b', days: 14 });
  assert.deepEqual(parseBackfillCommandArgs('Elterngruppe 4b 2w'), { chatQuery: 'Elterngruppe 4b', days: 14 });
  assert.deepEqual(parseBackfillCommandArgs('Marco 7'), { chatQuery: 'Marco', days: 7 });
  assert.equal(parseBackfillCommandArgs(''), null);
});

test('extractArchivableMessage never sets chatName to Me on outgoing 1:1 messages', () => {
  const meUser = { id: '491701234567:12@s.whatsapp.net' };
  const nowSec = Math.floor(Date.now() / 1000);

  const docWithKnownContact = extractArchivableMessage({
    key: { id: 'OUT1', remoteJid: '20495651086442@lid', fromMe: true },
    messageTimestamp: nowSec,
    message: { conversation: 'Hi Benedikt' }
  }, meUser, {
    getContactName: (jid) => (jid === '20495651086442@lid' ? 'Benedikt Chudoba' : null)
  });

  assert.equal(docWithKnownContact.senderName, 'Me');
  assert.equal(docWithKnownContact.chatName, 'Benedikt Chudoba');

  const docUnknown = extractArchivableMessage({
    key: { id: 'OUT2', remoteJid: '99999999@lid', fromMe: true },
    messageTimestamp: nowSec,
    message: { conversation: 'Hi' }
  }, meUser);

  assert.equal(docUnknown.senderName, 'Me');
  assert.equal(docUnknown.chatName, '99999999@lid');
});

test('extractArchivableMessage maps 1:1 phone JID to canonicalChatJid during backfill', () => {
  const meUser = { id: '491701234567:12@s.whatsapp.net', lid: '123456789012345@lid' };
  const nowSec = Math.floor(Date.now() / 1000);

  const doc = extractArchivableMessage({
    key: { id: 'HIST1', remoteJid: '491769876543@s.whatsapp.net', fromMe: false },
    pushName: 'Benedikt Chudoba',
    messageTimestamp: nowSec,
    message: { conversation: 'Alte Nachricht' }
  }, meUser, {
    canonicalChatJid: '20495651086442@lid'
  });

  assert.equal(doc.chatJid, '20495651086442@lid');
  assert.equal(doc._id, '20495651086442@lid:HIST1');
  assert.equal(doc.chatName, 'Benedikt Chudoba');
});
