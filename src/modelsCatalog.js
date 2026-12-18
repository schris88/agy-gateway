/**
 * Suggested model IDs for dashboard dropdowns.
 * Empty id = use CLI / env default for that backend.
 */
const MODEL_CATALOGS = {
  agy: [
    { id: '', label: 'CLI default' },
    { id: 'gemini-3-flash', label: 'Gemini 3 Flash' },
    { id: 'gemini-3-pro', label: 'Gemini 3 Pro' },
    { id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5' },
    { id: 'claude-opus-4-5', label: 'Claude Opus 4.5' },
    { id: 'gpt-5.2', label: 'GPT-5.2' },
  ],
  codex: [
    { id: '', label: 'CLI default' },
    { id: 'o3', label: 'o3' },
    { id: 'o4-mini', label: 'o4-mini' },
    { id: 'gpt-5.2', label: 'GPT-5.2' },
    { id: 'gpt-5.1-codex', label: 'GPT-5.1 Codex' },
  ],
  claude: [
    { id: '', label: 'CLI default' },
    { id: 'sonnet', label: 'Sonnet' },
    { id: 'opus', label: 'Opus' },
    { id: 'haiku', label: 'Haiku' },
  ],
  cursor: [
    { id: 'auto', label: 'Auto (server pick)' },
    { id: 'default', label: 'Default (Auto alias)' },
    { id: 'composer-2.5', label: 'Composer 2.5' },
    { id: 'composer-2.5-fast', label: 'Composer 2.5 Fast' },
    { id: 'grok-4.7', label: 'Grok 4.7' },
    { id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5' },
    { id: 'claude-opus-4-5', label: 'Claude Opus 4.5' },
  ],
};

function getModelCatalog(backendId) {
  return MODEL_CATALOGS[backendId] || [{ id: '', label: 'Default' }];
}

module.exports = {
  MODEL_CATALOGS,
  getModelCatalog,
};
