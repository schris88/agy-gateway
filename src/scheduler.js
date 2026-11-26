const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const logger = require('./logger');
const config = require('./config');

const REMINDERS_FILE = path.join(config.authDir, 'reminders.json');
const MAX_TIMEOUT_MS = 2147483647; // Max 32-bit signed int (~24.85 days) for Node setTimeout
const MAX_MISSED_GRACE_MS = 24 * 60 * 60 * 1000;

const activeReminders = new Map();
let currentGatewayRef = null;
let remindersLoaded = false;

function parseTimeDelay(timeStr) {
  if (!timeStr) return null;
  const match = timeStr.trim().toLowerCase().match(/^(\d+)\s*(s|sec|seconds?|m|min|minutes?|h|hrs?|hours?|d|days?)$/);
  if (!match) return null;

  const value = parseInt(match[1], 10);
  if (!Number.isFinite(value) || value <= 0) return null;
  const unit = match[2];

  if (unit.startsWith('s')) return value * 1000;
  if (unit.startsWith('m')) return value * 60 * 1000;
  if (unit.startsWith('h')) return value * 3600 * 1000;
  if (unit.startsWith('d')) return value * 86400 * 1000;

  return null;
}

function loadReminders(gatewayRef) {
  currentGatewayRef = gatewayRef;
  if (remindersLoaded) {
    return;
  }
  remindersLoaded = true;

  try {
    if (fs.existsSync(REMINDERS_FILE)) {
      const data = JSON.parse(fs.readFileSync(REMINDERS_FILE, 'utf-8'));
      const now = Date.now();
      let pruned = false;

      if (Array.isArray(data)) {
        data.forEach(item => {
          if (!item || !item.id || !item.jid || !item.triggerTime) return;
          if (item.triggerTime > now) {
            scheduleReminderMemory(item);
          } else if (now - item.triggerTime <= MAX_MISSED_GRACE_MS) {
            scheduleReminderMemory(item, { missedWhileOffline: true });
          } else {
            pruned = true;
          }
        });
      }

      if (pruned) {
        saveRemindersDisk();
      }
      logger.info(`Loaded ${activeReminders.size} active reminder(s) from disk.`);
    }
  } catch (e) {
    logger.warn('Failed to load reminders.json');
  }
}

function saveRemindersDisk() {
  try {
    fs.mkdirSync(config.authDir, { recursive: true });
    const list = Array.from(activeReminders.values()).map(r => ({
      id: r.id,
      jid: r.jid,
      message: r.message,
      createdAt: r.createdAt,
      triggerTime: r.triggerTime
    }));
    fs.writeFileSync(REMINDERS_FILE, JSON.stringify(list, null, 2));
  } catch (e) {
    logger.warn('Failed to save reminders.json');
  }
}

function scheduleReminderMemory(item, options = {}) {
  const { missedWhileOffline = false } = options;
  const existing = activeReminders.get(item.id);
  if (existing && existing.timer) {
    clearTimeout(existing.timer);
  }

  const remaining = missedWhileOffline ? 1000 : Math.max(0, item.triggerTime - Date.now());

  if (remaining > MAX_TIMEOUT_MS) {
    // Chain timers to avoid 32-bit setTimeout overflow for >24.85-day delays
    const timerId = setTimeout(() => {
      scheduleReminderMemory(item);
    }, MAX_TIMEOUT_MS);
    timerId.unref?.();
    activeReminders.set(item.id, { ...item, timer: timerId });
    return;
  }

  const timerId = setTimeout(async () => {
    logger.info(`⏰ Firing reminder ${item.id} for ${item.jid}: "${item.message}"`);
    activeReminders.delete(item.id);
    saveRemindersDisk();

    if (currentGatewayRef && currentGatewayRef.sendMessage) {
      const suffix = missedWhileOffline ? '\n\n_(Delivered after gateway restart)_' : '';
      await currentGatewayRef.sendMessage(
        item.jid,
        `⏰ *AGY Reminder Alert!*\n\n📝 *Note:* ${item.message}${suffix}`
      );
    }
  }, remaining);
  timerId.unref?.();

  activeReminders.set(item.id, {
    ...item,
    timer: timerId
  });
}

function addReminder(jid, timeStr, messageText, gatewayRef) {
  if (gatewayRef) {
    currentGatewayRef = gatewayRef;
  }
  const delayMs = parseTimeDelay(timeStr);
  if (!delayMs) {
    throw new Error(`Invalid time format "${timeStr}". Use formats like \`10s\`, \`5m\`, \`2h\`, or \`1d\`.`);
  }

  const now = Date.now();
  const triggerTime = now + delayMs;
  const id = `rem_${crypto.randomBytes(3).toString('hex')}`;

  const item = {
    id,
    jid,
    message: messageText,
    createdAt: now,
    triggerTime
  };

  scheduleReminderMemory(item);
  saveRemindersDisk();

  return { id, delayMs, triggerTime };
}

function cancelReminder(id, jid = null) {
  const item = activeReminders.get(id);
  if (!item) return false;
  if (jid && item.jid !== jid) return false;

  clearTimeout(item.timer);
  activeReminders.delete(id);
  saveRemindersDisk();
  return true;
}

function getRemindersForJid(jid) {
  const results = [];
  activeReminders.forEach((r) => {
    if (r.jid === jid) {
      results.push(r);
    }
  });
  return results;
}

function resetSchedulerForTests() {
  activeReminders.forEach((r) => {
    if (r.timer) clearTimeout(r.timer);
  });
  activeReminders.clear();
  remindersLoaded = false;
  currentGatewayRef = null;
}

module.exports = {
  loadReminders,
  addReminder,
  cancelReminder,
  getRemindersForJid,
  parseTimeDelay,
  resetSchedulerForTests
};
