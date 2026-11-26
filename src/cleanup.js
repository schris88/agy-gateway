const fs = require('fs');
const path = require('path');
const logger = require('./logger');
const config = require('./config');

// Default max age: 7 days (604800000 ms)
const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Cleans temporary WhatsApp media files from configured tmpDir (/tmp on Linux/Pi).
 */
function cleanTmpMediaFiles(maxAgeMs = DEFAULT_MAX_AGE_MS) {
  const tmpDir = config.tmpDir;
  let removedCount = 0;
  let freedBytes = 0;
  const now = Date.now();

  try {
    if (fs.existsSync(tmpDir)) {
      const files = fs.readdirSync(tmpDir);
      for (const file of files) {
        if (file.startsWith('whatsapp_')) {
          const filePath = path.join(tmpDir, file);
          try {
            const stat = fs.statSync(filePath);
            if (stat.isFile() && now - stat.mtimeMs >= maxAgeMs) {
              freedBytes += stat.size;
              fs.unlinkSync(filePath);
              removedCount++;
            }
          } catch (e) {
            // Ignore file read/delete errors
          }
        }
      }
    }
  } catch (e) {
    logger.warn(`Error during media cleanup in ${tmpDir}: ${e.message}`);
  }

  const freedMb = (freedBytes / (1024 * 1024)).toFixed(2);
  logger.info(`🧹 Media cleanup complete: Removed ${removedCount} file(s) (${freedMb} MB freed).`);
  return { removedCount, freedBytes, freedMb };
}

/**
 * Starts automatic daily background cleanup job.
 */
function startAutoCleanupScheduler() {
  // Run initial cleanup check on startup
  cleanTmpMediaFiles();

  // Run automatically every 24 hours
  const timer = setInterval(() => {
    logger.info('⏰ Executing scheduled daily media folder cleanup...');
    cleanTmpMediaFiles();
  }, 24 * 60 * 60 * 1000);
  timer.unref?.();
  return timer;
}

module.exports = {
  cleanTmpMediaFiles,
  startAutoCleanupScheduler
};
