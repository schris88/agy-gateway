const path = require('path');

function formatHumanReadableProgress(toolName, params = {}) {
  const clean = (val) => {
    if (!val || typeof val !== 'string') return '';
    let s = val.trim();
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
      try {
        s = JSON.parse(s);
      } catch {
        s = s.slice(1, -1);
      }
    }
    return s.trim();
  };

  const summary = clean(params.toolSummary);
  const action = clean(params.toolAction);

  if (summary && summary.length > 2) return `⚙️ ${summary}`;
  if (action && action.length > 2) return `⚙️ ${action}`;

  switch (toolName) {
    case 'run_command':
    case 'Bash':
    case 'shell':
    case 'command_execution': {
      const cmd = clean(params.CommandLine || params.command || params.cmd);
      if (/^sc\b/.test(cmd)) {
        const sub = cmd.split(/\s+/).slice(0, 3).join(' ');
        return `📊 Scalable Capital: ${sub}`;
      }
      if (/git\b/.test(cmd)) return '🔄 Synchronisiere Git-Repository';
      if (/curl\b/.test(cmd)) return '🌐 Führe Netzwerk-/API-Abfrage durch';
      if (/python/.test(cmd)) {
        const m = cmd.match(/[\w_-]+\.py/);
        return m ? `🐍 Führe Skript aus (${m[0]})` : '🐍 Führe Python-Code aus';
      }
      if (/ps |pgrep|pkill/.test(cmd)) return '🔍 Prüfe laufende Systemprozesse';
      if (/ls |find /.test(cmd)) return '📁 Durchsuche Dateien';
      if (/grep /.test(cmd)) return '🔎 Durchsuche Text/Dateien';
      const shortCmd = cmd.split('\n')[0].slice(0, 40);
      return shortCmd ? `💻 Führe Befehl aus: ${shortCmd}` : '💻 Führe Befehl aus';
    }
    case 'read_file':
    case 'view_file':
    case 'Read': {
      const p = clean(params.Path || params.AbsolutePath || params.TargetFile || params.file_path || params.path);
      const file = p ? path.basename(p) : 'Datei';
      return `📄 Lese Datei ${file}`;
    }
    case 'edit_file':
    case 'replace_file_content':
    case 'Edit':
    case 'StrReplace': {
      const p = clean(params.Path || params.TargetFile || params.AbsolutePath || params.file_path || params.path);
      const file = p ? path.basename(p) : 'Datei';
      return `✏️ Bearbeite Datei ${file}`;
    }
    case 'write_file':
    case 'write_to_file':
    case 'Write': {
      const p = clean(params.Path || params.TargetFile || params.AbsolutePath || params.file_path || params.path);
      const file = p ? path.basename(p) : 'Datei';
      return `📝 Erstelle Datei ${file}`;
    }
    case 'search_web':
    case 'WebSearch': {
      const q = clean(params.query || params.Query);
      return `🔍 Web-Suche: "${q.slice(0, 45)}"`;
    }
    case 'read_url_content':
    case 'WebFetch': {
      const url = clean(params.Url || params.URL || params.url);
      try {
        const host = new URL(url).hostname;
        return `🌐 Lese Webseite (${host})`;
      } catch {
        return '🌐 Lese Web-Inhalte';
      }
    }
    case 'find_by_name':
    case 'Glob': {
      const pat = clean(params.Pattern || params.pattern);
      return `🔎 Suche Dateien (${pat || 'Pattern'})`;
    }
    case 'grep_search':
    case 'Grep': {
      const q = clean(params.Query || params.pattern);
      return `🔎 Durchsuche Code: "${q.slice(0, 35)}"`;
    }
    case 'list_dir': {
      const dir = clean(params.DirectoryPath || params.path);
      const dirName = dir ? path.basename(dir) || dir : 'Verzeichnis';
      return `📂 Lese Verzeichnis ${dirName}`;
    }
    case 'invoke_subagent':
    case 'Task': {
      const role = clean(params.Role || params.TypeName || params.subagent_type || params.description) || 'Subagent';
      return `🤖 Starte Subagent (${role})`;
    }
    case 'manage_task': {
      const act = clean(params.Action);
      return `⏱️ Verwalte Hintergrundaufgabe (${act || 'Status'})`;
    }
    case 'call_mcp_tool': {
      const srv = clean(params.ServerName || params.server);
      const tool = clean(params.ToolName || params.toolName || params.tool);
      return `🔌 Tool: ${srv || '?'} / ${tool || '?'}`;
    }
    default:
      return `🛠️ Führe ${toolName || 'tool'} aus`;
  }
}

module.exports = { formatHumanReadableProgress };
