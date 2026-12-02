const dns = require('dns');
try {
  dns.setDefaultResultOrder('ipv4first');
} catch (e) {}

const fs = require('fs');
const logger = require('./src/logger');
const config = require('./src/config');
const { startWebServer } = require('./src/webServer');
const { startWhatsAppGateway, shutdownGateway } = require('./src/gateway');
const { cancelAllTasks } = require('./src/agyRunner');
const { initArchive, closeArchive } = require('./src/chatArchive');

async function main() {
  console.log(`
  =======================================================
   🚀 AGY WHATSAPP GATEWAY DAEMON
   Antigravity Agent 24/7 WhatsApp Service
  =======================================================
  `);

  logger.info(`AGY Binary Path: ${config.agyBinPath}`);
  logger.info(`Auth Storage Dir: ${config.authDir}`);
  logger.info(`Self Chat Enabled: ${config.whatsappAllowSelf}`);
  logger.info(`Allowed Numbers: ${config.whatsappAllowedNumbers.join(', ') || '<self-chat only>'}`);

  if (process.argv.includes('--show-qr')) {
    logger.info('QR display requested: if unpaired, QR will appear here and on the web dashboard (use --clean-auth to force re-pairing).');
  }

  // Verify AGY binary
  if (!fs.existsSync(config.agyBinPath) && config.agyBinPath !== 'agy') {
    logger.warn(`AGY binary not found at ${config.agyBinPath}. Please ensure agy CLI is installed.`);
  }

  // Ensure Auth directory exists
  if (!fs.existsSync(config.authDir)) {
    fs.mkdirSync(config.authDir, { recursive: true });
  }

  // 1. Start Web Dashboard
  startWebServer();

  // 2. Start Auto Cleanup Scheduler (runs daily to clean media older than 7 days)
  const { startAutoCleanupScheduler } = require('./src/cleanup');
  startAutoCleanupScheduler();

  // 3. Initialize passive read-only MongoDB chat archive (non-fatal if MongoDB is temporarily offline)
  initArchive().catch((err) => {
    logger.warn(`Failed to initialize chat archive on startup: ${err.message}`);
  });

  // 4. Start WhatsApp Gateway connection
  await startWhatsAppGateway();
}

async function gracefulShutdown(signal) {
  logger.info(`Received ${signal}. Shutting down gateway gracefully...`);
  try {
    cancelAllTasks();
    shutdownGateway();
    await closeArchive();
  } catch (e) {
    logger.warn(`Error during graceful shutdown: ${e.message}`);
  }
  process.exit(0);
}

// Global Unhandled Exception / Rejection Handlers
process.on('uncaughtException', (err) => {
  logger.error({ err }, 'Fatal Uncaught Exception in Gateway Daemon — exiting for clean restart');
  setTimeout(() => process.exit(1), 500).unref();
});

process.on('unhandledRejection', (reason) => {
  logger.error({ reason }, 'Unhandled Rejection in Gateway Daemon');
});

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

main();
