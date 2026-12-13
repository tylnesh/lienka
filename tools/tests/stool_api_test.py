#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 Michal Kohutek
# SPDX-License-Identifier: GPL-3.0-only

"""v1.26 stool colour checker (server side): "pale" is a first-class diaper_colour.

The matching itself is 100% client-side (static/app.js), so this test covers the
contract the UI relies on: the meta advertises "pale", the validator accepts the
whole scale, the CSV export carries the value, and the photo slot (photo_a) a
comparator photo is saved to behaves as it does for scale photos.

Needs a CLEAN scratch server:
    rm -rf /tmp/lienka-stool && mkdir -p /tmp/lienka-stool
    DATA_DIR=/tmp/lienka-stool PORT=8505 HTTP_PORT=0 python3 server.py &
    python3 tools/tests/stool_api_test.py [BASE]   # default http://localhost:8505
"""
import datetime
import sys
import urllib.error
import urllib.request
import json

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://localhost:8505"
ok = True
COLOURS = ["mustard", "yellow", "green", "brown", "black", "red", "pale", "other"]
# 1x1 transparent PNG
PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="


def call(method, path, body=None):
    req = urllib.request.Request(BASE + path, method=method,
                                 data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read())
        except Exception:
            return e.code, {}


def get_text(path):
    with urllib.request.urlopen(BASE + path) as r:
        return r.status, r.read().decode("utf-8")


def check(label, cond):
    global ok
    print(("PASS" if cond else "FAIL"), label)
    ok = ok and bool(cond)


now = datetime.datetime.now()
today = now.strftime("%Y-%m-%dT%H:%M")

# meta: the scale the UI renders, and the version bump
s, meta = call("GET", "/api/meta")
check("GET /api/meta answers 200", s == 200)
check("meta advertises all 8 scale colours incl. pale", meta.get("diaper_colours") == COLOURS)
check("server version bumped to 1.27", meta.get("version") == "1.27")

# every colour on the scale is accepted; pale is the point of v1.26
entry_ids = []
for c in COLOURS:
    s, r = call("POST", "/api/entries", {"user": "parent1", "kind": "diaper", "at": today,
                                         "diaper_type": "dirty", "diaper_colour": c})
    check(f"POST diaper with colour {c!r} accepted", s == 201)
    entry_ids.append(r.get("entry", {}).get("id"))

s, r = call("POST", "/api/entries", {"user": "parent1", "kind": "diaper", "at": today,
                                     "diaper_type": "dirty", "diaper_colour": "chartreuse"})
check("unknown colour rejected 400", s == 400 and r.get("errors", {}).get("diaper_colour") == "bad_value")

# wet + a colour still passes validation (the UI hides the checker, not the field)
s, r = call("POST", "/api/entries", {"user": "parent1", "kind": "diaper", "at": today,
                                     "diaper_type": "wet", "diaper_colour": "pale"})
check("wet entry with colour still accepted", s == 201)

# edit: PUT flips a mustard entry to pale (the saved cholestasis flag)
pale_entry = entry_ids[COLOURS.index("pale")]
mustard_entry = entry_ids[0]
s, r = call("PUT", f"/api/entries/{mustard_entry}", {"kind": "diaper", "diaper_type": "dirty", "diaper_colour": "pale"})
check("PUT to pale accepted", s == 200 and r.get("entry", {}).get("diaper_colour") == "pale")
s, r = call("PUT", f"/api/entries/{pale_entry}", {"kind": "diaper", "diaper_type": "dirty", "diaper_colour": "bogus"})
check("PUT to unknown colour rejected", s == 400)

# CSV export carries the value (id is column 0, diaper_colour is column 7)
s, csv = get_text("/export.csv")
check("GET /export.csv answers 200", s == 200)
header = csv.splitlines()[0].split(",")
ci = header.index("diaper_colour")
pale_rows = [ln for ln in csv.splitlines()[1:] if ln and ln.split(",")[ci] == "pale"]
check("CSV rows carry diaper_colour=pale", len(pale_rows) >= 2)

# photo slot: the comparator photo goes to photo_a exactly like scale photos
s, r = call("POST", f"/api/entries/{pale_entry}/photo", {"slot": "a", "data": PNG})
check("photo POST accepted", s == 200 and r.get("ok") is True)
s, r = call("GET", f"/api/entries/{pale_entry}/photos")
check("photo GET returns the saved data url", s == 200 and r.get("photo_a") == PNG)
s, r = call("POST", f"/api/entries/{pale_entry}/photo", {"slot": "a", "data": ""})
check("photo clear accepted", s == 200)
s, r = call("GET", f"/api/entries/{pale_entry}/photos")
check("photo cleared", s == 200 and not r.get("photo_a"))
s, r = call("POST", f"/api/entries/{pale_entry}/photo", {"slot": "a", "data": "data:image/gif;base64,AAAA"})
check("non-jpeg/png/webp photo rejected", s == 400)
s, r = call("POST", "/api/entries/999999/photo", {"slot": "a", "data": PNG})
check("photo for unknown entry 404", s == 404)

print("RESULT:", "ALL OK" if ok else "FAILURES")
sys.exit(0 if ok else 1)
