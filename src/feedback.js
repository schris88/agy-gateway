const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const logger = require('./logger');
const config = require('./config');

const FEEDBACK_FILE = path.join(config.authDir, 'feedback_memory.json');

function findObsidianMemoryPath() {
  if (config.obsidianMemoryPath && fs.existsSync(config.obsidianMemoryPath)) {
    return config.obsidianMemoryPath;
  }
  if (config.obsidianVaultDir) {
    const candidate = path.join(config.obsidianVaultDir, 'antigravity_memory.md');
    if (fs.existsSync(candidate)) return candidate;
  }

  const possiblePaths = [
    path.join(os.homedir(), 'Documents/Obsidian Vault/antigravity_memory.md'),
    '/Users/christianstengel/Documents/Obsidian Vault/antigravity_memory.md',
    '/home/sxlib/Documents/Obsidian Vault/antigravity_memory.md'
  ];

  for (const p of possiblePaths) {
    if (fs.existsSync(p)) return p;
  }

  return null;
}

function loadFeedback() {
  try {
    if (fs.existsSync(FEEDBACK_FILE)) {
      return JSON.parse(fs.readFileSync(FEEDBACK_FILE, 'utf-8'));
    }
  } catch (e) {
    logger.warn('Failed to read feedback_memory.json');
  }
  return [];
}

function saveFeedback(feedbackList) {
  try {
    fs.mkdirSync(config.authDir, { recursive: true });
    fs.writeFileSync(FEEDBACK_FILE, JSON.stringify(feedbackList, null, 2));
  } catch (e) {
    logger.warn('Failed to write feedback_memory.json');
  }
}

function commitAndPushObsidianMemory(vaultDir, emoji) {
  const safeEmoji = String(emoji).replace(/[\r\n]/g, ' ').slice(0, 16);
  execFile('git', ['add', 'antigravity_memory.md'], { cwd: vaultDir }, (addErr) => {
    if (addErr) {
      logger.warn(`Git add for Obsidian memory failed: ${addErr.message}`);
      return;
    }
    execFile('git', ['commit', '-m', `docs: user reaction feedback ${safeEmoji}`], { cwd: vaultDir }, (commitErr) => {
      if (commitErr) {
        logger.warn(`Git commit for Obsidian memory failed: ${commitErr.message}`);
        return;
      }
      execFile('git', ['push'], { cwd: vaultDir }, (pushErr) => {
        if (pushErr) logger.warn(`Git push for Obsidian memory failed: ${pushErr.message}`);
        else logger.info('Successfully committed and pushed positive feedback to Obsidian Vault git repo.');
      });
    });
  });
}

function recordEmojiFeedback(msgId, emoji, textSnippet = '') {
  const list = loadFeedback();
  const cleanSnippet = String(textSnippet || '').trim();
  const entry = {
    id: `fb_${Date.now()}`,
    msgId,
    emoji,
    textSnippet: cleanSnippet.slice(0, 300),
    timestamp: Date.now()
  };

  list.push(entry);
  saveFeedback(list);
  logger.info(`👍 Recorded WhatsApp reaction ${emoji} for msg ${msgId}`);

  // If positive reaction (👍, ❤️, 🔥, 💡, 📌), mirror note to Obsidian Vault
  if (['👍', '❤️', '🔥', '💡', '📌'].includes(emoji)) {
    const memoryPath = findObsidianMemoryPath();
    if (memoryPath) {
      try {
        const dateStr = new Date().toISOString().split('T')[0];
        const preview = cleanSnippet ? cleanSnippet.slice(0, 150) : `Message ${msgId}`;
        const noteLine = `- **[User Feedback ${dateStr}]**: User reacted with ${emoji} to AGY response: "${preview}..."\n`;
        let content = fs.readFileSync(memoryPath, 'utf-8');
        const snippetKey = cleanSnippet.slice(0, 40);

        if (!snippetKey || !content.includes(snippetKey)) {
          const marker = '*Zuletzt aktualisiert:';
          if (content.includes(marker)) {
            content = content.replace(marker, `${noteLine}\n${marker}`);
          } else {
            content += `\n${noteLine}`;
          }
          fs.writeFileSync(memoryPath, content);
          logger.info(`Updated Obsidian Vault memory at ${memoryPath} with user reaction feedback.`);

          // Commit and push Obsidian Vault if git repo (using execFile without shell interpolation)
          commitAndPushObsidianMemory(path.dirname(memoryPath), emoji);
        }
      } catch (e) {
        logger.warn(`Could not update Obsidian memory vault: ${e.message}`);
      }
    }
  }

  return entry;
}

module.exports = {
  recordEmojiFeedback,
  loadFeedback,
  findObsidianMemoryPath
};
