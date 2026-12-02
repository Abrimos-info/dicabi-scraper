#!/usr/bin/env python3
"""
Rename the fields of reports obtained by answering the Crystal parameter form,
saved by versions before 2026-12-02 (via "prompt", promptParams, note):
  via "prompt" -> "parameterForm", promptParams -> parameterForm,
  note -> parameterFormNote (that note is not reliable on this path).
Rewrites each file in place, keeping a .bak copy. Run with batch.js stopped.

    python3 scripts/migrar_parameter_form.py soc-18.ndjson soc-20.ndjson ...
"""
import json, os, shutil, sys

for path in sys.argv[1:]:
    shutil.copy2(path, path + ".bak")
    out, changed = [], 0
    with open(path) as f:
        for line in f:
            if not line.strip():
                continue
            r = json.loads(line)
            if r.get("via") == "prompt":
                r["via"] = "parameterForm"
                if "promptParams" in r:
                    r["parameterForm"] = r.pop("promptParams")
                if "note" in r:
                    r["parameterFormNote"] = r.pop("note")
                changed += 1
            out.append(json.dumps(r, ensure_ascii=False, separators=(",", ":")) + "\n")
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        f.writelines(out)
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)
    print(f"{path}: {changed} renamed of {len(out)}")
