const pino = require('pino');

let transport;
try {
  require.resolve('pino-pretty');
  transport = {
    target: 'pino-pretty',
    options: {
      colorize: true,
      ignore: 'pid,hostname',
      translateTime: 'SYS:yyyy-mm-dd HH:MM:ss.l'
    }
  };
} catch (e) {
  // Fallback to plain JSON logging if pino-pretty is unavailable
}

const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  ...(transport ? { transport } : {})
});

module.exports = logger;
