#!/usr/bin/env python3
import json
import urllib.request

for port in (9223, 9222):
    print(f"=== {port} ===")
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=5) as r:
            d = json.load(r)
        for t in d[:40]:
            title = (t.get("title") or "")[:50]
            url = (t.get("url") or "")[:90]
            print(t.get("type"), "|", title, "|", url)
    except Exception as e:
        print("err", e)
