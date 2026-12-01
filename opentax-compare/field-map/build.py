"""Merge per-area mapping parts into one April → OpenTax field map.

Inputs (written by the mapping pass):
  work/*.json   April paths per area (from the DIY filer field catalog)
  parts/*.json  mapping rows per area
Outputs:
  april-to-opentax-field-map.csv   one row per April profile path (+ catalog-only questions)
  SUMMARY.md                       counts and the gaps that matter

Run: python3 -I field-map/build.py
"""
import collections
import csv
import json
import pathlib
import re

HERE = pathlib.Path(__file__).parent
WORK, PARTS = HERE / "work", HERE / "parts"
STATUSES = [
    "mapped", "mappable", "mappable_derived", "partial", "no_opentax_equivalent",
    "not_a_tax_input", "state_only", "out_of_scope_entity_return",
]

rows = []
for part in sorted(PARTS.glob("*.json")):
    for r in json.loads(part.read_text()):
        r["area"] = part.stem
        rows.append(r)

# State paths that no agent reviewed are state-only by construction
# (per-state localities, state_xx adjustments, state-prefixed data keys,
# state/locality boxes handled with their parent form).
reviewed = {r["path"] for r in rows}
for e in json.loads((WORK / "state.json").read_text()):
    if e["path"] in reviewed or e["kind"] == "all_states":
        continue
    m = re.search(r"state_([a-z]{2})\b", e["path"]) or re.match(r"^([a-z]{2})_", e["data_keys"][0])
    rows.append({
        "path": e["path"], "data_keys": e["data_keys"], "label": e["labels"][0],
        "status": "state_only", "opentax_node": None, "opentax_field": None, "transform": None,
        "note": f"state return input ({m.group(1).upper()})" if m else "state/locality input",
        "area": "state",
    })

# Coverage check: every catalog path appears exactly once.
expected = set()
for f in WORK.glob("*.json"):
    if f.name == "no_profile_path.json":
        continue
    expected |= {e["path"] for e in json.loads(f.read_text())}
got = collections.Counter(r["path"] for r in rows if r["path"])
missing = expected - set(got)
dupes = [p for p, n in got.items() if n > 1]
bad_status = [r for r in rows if r["status"] not in STATUSES]

with open(HERE / "april-to-opentax-field-map.csv", "w", newline="") as fh:
    w = csv.writer(fh)
    w.writerow(["april_path", "data_keys", "label", "status", "opentax_node", "opentax_field", "transform", "note", "area"])
    for r in sorted(rows, key=lambda r: (STATUSES.index(r["status"]) if r["status"] in STATUSES else 99, r["path"] or "")):
        w.writerow([r["path"] or "", " ".join(r["data_keys"]), r.get("label") or "", r["status"],
                    r.get("opentax_node") or "", r.get("opentax_field") or "", r.get("transform") or "",
                    r.get("note") or "", r["area"]])

by_status = collections.Counter(r["status"] for r in rows)
by_area = collections.defaultdict(collections.Counter)
for r in rows:
    by_area[r["area"]][r["status"]] += 1

print(f"rows={len(rows)} missing={len(missing)} dupes={len(dupes)} bad_status={len(bad_status)}")
for s in STATUSES:
    print(f"  {s:28} {by_status.get(s, 0)}")
if missing:
    print("MISSING:", sorted(missing)[:20])
if dupes:
    print("DUPES:", dupes[:20])
if bad_status:
    print("BAD STATUS:", [(r["path"], r["status"]) for r in bad_status[:20]])


