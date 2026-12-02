const fs = require('fs');
const path = require('path');
const util = require('util');
const { execFile } = require('child_process');
const logger = require('./logger');

const execFileAsync = util.promisify(execFile);

function safeUnlink(filePath) {
  try {
    if (filePath && fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch (e) {}
}

/**
 * Converts a WhatsApp OGG audio buffer to 16kHz mono FLAC/WAV and transcribes it asynchronously.
 * When keepFile is false, all temporary audio files are removed before returning.
 */
async function transcribeAudioBuffer(buffer, options = {}) {
  const {
    tmpDir,
    prefix = 'whatsapp_audio',
    keepFile = false
  } = options;

  if (!buffer || !buffer.length) {
    return { text: null, filePath: null };
  }

  fs.mkdirSync(tmpDir, { recursive: true });
  const baseName = `${prefix}_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const oggPath = path.join(tmpDir, `${baseName}.ogg`);
  const flacPath = path.join(tmpDir, `${baseName}.flac`);
  const wavPath = path.join(tmpDir, `${baseName}.wav`);

  fs.writeFileSync(oggPath, buffer);

  let audioFileToUse = oggPath;
  try {
    try {
      await execFileAsync('ffmpeg', ['-y', '-i', oggPath, '-ar', '16000', '-ac', '1', flacPath], { timeout: 30000 });
    } catch (ffErr) {
      try {
        await execFileAsync('ffmpeg', ['-y', '-i', oggPath, '-ar', '16000', '-ac', '1', wavPath], { timeout: 30000 });
      } catch (ffWavErr) {
        logger.warn('ffmpeg FLAC and WAV conversion failed, using ogg file');
      }
    }

    audioFileToUse = fs.existsSync(flacPath) ? flacPath : (fs.existsSync(wavPath) ? wavPath : oggPath);

    let transcriptionText = null;
    const transcribeScript = path.join(__dirname, 'transcribe.py');
    if (fs.existsSync(transcribeScript)) {
      const pythonBin = process.platform === 'win32' ? 'python' : 'python3';
      try {
        const { stdout } = await execFileAsync(pythonBin, [transcribeScript, audioFileToUse], {
          encoding: 'utf-8',
          timeout: 60000
        });
        transcriptionText = stdout.trim() || null;
      } catch (tErr) {
        logger.warn(`Voice transcription produced no output or timed out: ${tErr.message}`);
      }
    }

    return {
      text: transcriptionText,
      filePath: keepFile ? audioFileToUse : null
    };
  } finally {
    if (!keepFile) {
      safeUnlink(oggPath);
      safeUnlink(flacPath);
      safeUnlink(wavPath);
    } else {
      if (audioFileToUse !== oggPath) safeUnlink(oggPath);
      if (audioFileToUse !== wavPath) safeUnlink(wavPath);
      if (audioFileToUse !== flacPath) safeUnlink(flacPath);
    }
  }
}

module.exports = {
  transcribeAudioBuffer
};
