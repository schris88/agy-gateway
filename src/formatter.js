/**
 * Converts standard Markdown to WhatsApp formatting tags.
 * WhatsApp syntax:
 * *bold*
 * _italic_
 * ~strikethrough~
 * ```monospaced block```
 */
function markdownToWhatsApp(text) {
  if (!text) return '';

  let formatted = String(text);

  // Preserve fenced code blocks (multi-line and single-line) using non-colliding delimiter
  const codeBlocks = [];
  formatted = formatted.replace(/```(?:[a-zA-Z0-9_-]+)?\r?\n([\s\S]*?)```|```([^`\n]+)```/g, (match, multi, single) => {
    const placeholder = `@@CODE_BLOCK_${codeBlocks.length}@@`;
    if (multi !== undefined) {
      codeBlocks.push(`\`\`\`\n${multi.trim()}\n\`\`\``);
    } else {
      codeBlocks.push(`\`\`\`${single.trim()}\`\`\``);
    }
    return placeholder;
  });

  // Preserve inline code using non-colliding delimiter
  const inlineCodes = [];
  formatted = formatted.replace(/`([^`\n]+)`/g, (match, code) => {
    const placeholder = `@@INLINE_CODE_${inlineCodes.length}@@`;
    inlineCodes.push(`\`${code}\``);
    return placeholder;
  });

  // Convert Markdown links [label](https://...) (excluding image syntax ![...]) to readable text
  formatted = formatted.replace(/(?<!!)\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1 ($2)');

  // Preserve converted bold segments via placeholders so italic conversion doesn't touch them
  const boldSegments = [];
  const addBold = (inner) => {
    const placeholder = `@@BOLD_SEG_${boldSegments.length}@@`;
    boldSegments.push(`*${inner}*`);
    return placeholder;
  };

  // Convert headers (# Title, ## Subtitle) to bold
  formatted = formatted.replace(/^#{1,6}\s+(.+)$/gm, (m, title) => addBold(title));

  // Convert bold **text** or __text__ to bold placeholders
  formatted = formatted.replace(/\*\*(.+?)\*\*/g, (m, inner) => addBold(inner));
  formatted = formatted.replace(/__(.+?)__/g, (m, inner) => addBold(inner));

  // Convert Markdown single-asterisk italics (*text*) to WhatsApp italics (_text_)
  formatted = formatted.replace(/(?<!\*)\*(?!\s)([^*\n]+?)(?<!\s)\*(?!\*)/g, '_$1_');

  // Convert strikethrough ~~text~~ to ~text~
  formatted = formatted.replace(/~~(.*?)~~/g, '~$1~');

  // Convert unordered lists (- item or * item) to bullet points • item
  formatted = formatted.replace(/^[\s]*[-*]\s+/gm, '• ');

  // Restore placeholders using replacer functions so '$' sequences in code/text are never interpreted
  boldSegments.forEach((seg, index) => {
    formatted = formatted.replace(`@@BOLD_SEG_${index}@@`, () => seg);
  });

  inlineCodes.forEach((code, index) => {
    formatted = formatted.replace(`@@INLINE_CODE_${index}@@`, () => code);
  });

  codeBlocks.forEach((code, index) => {
    formatted = formatted.replace(`@@CODE_BLOCK_${index}@@`, () => code);
  });

  return formatted.trim();
}

/**
 * Splits text into chunks of maximum size (default 3800) preserving line breaks
 * and closing/reopening Markdown code fences across chunk boundaries.
 */
function splitMessage(text, maxLength = 3800) {
  if (!text || text.length <= maxLength) {
    return [text];
  }

  const chunks = [];
  const lines = text.split('\n');
  let currentChunk = '';
  let inCodeBlock = false;

  const updateFenceState = (line) => {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      // Single-line fenced block (```foo```) opens and closes on the same line
      if (trimmed.length > 3 && trimmed.endsWith('```')) {
        return;
      }
      inCodeBlock = !inCodeBlock;
    }
  };

  for (const line of lines) {
    const candidate = currentChunk ? `${currentChunk}\n${line}` : line;
    const reserveForClosingFence = inCodeBlock ? 4 : 0; // "\n```"

    if (candidate.length + reserveForClosingFence > maxLength) {
      if (currentChunk.trim().length > 0) {
        chunks.push(inCodeBlock ? `${currentChunk.trimEnd()}\n\`\`\`` : currentChunk.trim());
      }
      currentChunk = inCodeBlock ? `\`\`\`\n${line}` : line;
      updateFenceState(line);

      // If a single line exceeds maxLength, hard cut it cleanly
      while (currentChunk.length + (inCodeBlock ? 4 : 0) > maxLength) {
        const sliceLen = Math.max(1, maxLength - (inCodeBlock ? 4 : 0));
        const part = currentChunk.slice(0, sliceLen);
        chunks.push(inCodeBlock ? `${part}\n\`\`\`` : part);
        currentChunk = (inCodeBlock ? '```\n' : '') + currentChunk.slice(sliceLen);
      }
    } else {
      currentChunk = candidate;
      updateFenceState(line);
    }
  }

  if (currentChunk.trim().length > 0) {
    chunks.push(currentChunk.trim());
  }

  return chunks;
}

module.exports = {
  markdownToWhatsApp,
  splitMessage,
};
