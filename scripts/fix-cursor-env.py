#!/usr/bin/env python3
from pathlib import Path

p = Path(".env")
lines = p.read_text().splitlines()
out = []
key = None
for line in lines:
    if line.startswith("CURSOR_API_KEY="):
        val = line[len("CURSOR_API_KEY=") :]
        if "CURSOR_MODEL=" in val:
            key, _rest = val.split("CURSOR_MODEL=", 1)
            key = key.strip()
            out.append("CURSOR_API_KEY=" + key)
            continue
        key = val.strip()
        out.append("CURSOR_API_KEY=" + key)
        continue
    if line.startswith("CURSOR_MODEL="):
        continue
    out.append(line)
out.append("CURSOR_MODEL=auto")
p.write_text("\n".join(out) + "\n")
print("ok key_len=", len(key or ""))
