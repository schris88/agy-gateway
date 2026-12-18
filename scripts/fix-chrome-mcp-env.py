#!/usr/bin/env python3
from pathlib import Path

env = Path(".env")
lines = [
    l
    for l in env.read_text().splitlines()
    if not l.startswith("CURSOR_CHROME_CDP_URL=") and not l.startswith("CURSOR_MCP_ENABLED=")
]
lines.append("CURSOR_CHROME_CDP_URL=http://127.0.0.1:9223")
lines.append("CURSOR_MCP_ENABLED=true")
env.write_text("\n".join(lines) + "\n")

mcp_dir = Path.home() / ".cursor"
mcp_dir.mkdir(exist_ok=True)
(mcp_dir / "mcp.json").write_text(
    """{
  "mcpServers": {
    "chrome-devtools": {
      "command": "npx",
      "args": [
        "-y",
        "chrome-devtools-mcp@latest",
        "--browserUrl",
        "http://127.0.0.1:9223"
      ]
    }
  }
}
"""
)
print("updated .env and ~/.cursor/mcp.json -> 9223")
