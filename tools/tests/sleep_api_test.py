#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 Michal Kohutek
# SPDX-License-Identifier: GPL-3.0-only

"""Sleep across midnight in GET /api/summary: night sessions split at 00:00, open timers tick
live, `overnight` carries last night into Today — and counters (entry_count) stay true to the log.

Self-contained: it boots its own scratch server on an ephemeral DATA_DIR, e.g.
    python3 tools/tests/sleep_api_test.py
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
PORT = 8506
BASE = f"http://127.0.0.1:{PORT}"
ok = True


def check(label, cond):
    global ok
    print(("PASS" if cond else "FAIL"), label)
    ok = ok and bool(cond)


def call(method, path, body=None):
    req = urllib.request.Request(BASE + path, method=method,
                                 data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read())


proc = None
tmp = tempfile.mkdtemp(prefix="lienka-sleep-")
try:
    proc = subprocess.Popen(
        [sys.executable, os.path.join(ROOT, "server.py")],
        env={**os.environ, "DATA_DIR": tmp, "PORT": str(PORT), "HTTP_PORT": "0",
             "CERT": "", "KEY": "", "BIRTH_DATE": ""},
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for _ in range(80):
        try:
            with urllib.request.urlopen(BASE + "/healthz", timeout=0.5):
                break
        except Exception:
            time.sleep(0.25)
    else:
        print("FAIL: scratch server did not start")
        sys.exit(1)

    now = datetime.now()
    today = now.date()
    t_iso = today.isoformat()
    y_iso = (today - timedelta(days=1)).isoformat()
    since_midnight = now.hour * 60 + now.minute  # whole minutes slept after 00:00, live sleep aside

    # phase 0 — a plain nap wholly inside yesterday: nothing crosses midnight
    s, _ = call("POST", "/api/entries", {"user": "parent1", "kind": "sleep",
                                         "at": y_iso + "T13:00", "end_at": y_iso + "T14:00"})
    check("plain yesterday nap accepted", s == 201)
    s, r = call("GET", "/api/summary?days=7")
    day_of = {d["date"]: d for d in r.get("days", [])}
    check("yesterday nap lands on its own day", s == 200 and day_of[y_iso]["sleep_minutes"] == 60)
    check("today still zero before any night sleep", r["today"]["sleep_minutes"] == 0)
    check("no overnight session yet", r.get("overnight") is None)

    # phase 1 — an open timer sleep started last night keeps ticking into Today
    s, _ = call("POST", "/api/entries", {"user": "parent1", "kind": "sleep",
                                         "at": y_iso + "T23:00", "timer": 1})
    check("open night timer accepted", s == 201)
    s, r = call("GET", "/api/summary?days=7")
    live = r["today"]["sleep_minutes"]
    check(f"open sleep counts on Today up to now ({live} min ≈ {since_midnight})",
          abs(live - since_midnight) <= 2)
    yday = {d["date"]: d for d in r.get("days", [])}[y_iso]["sleep_minutes"]
    check(f"hour before midnight belongs to yesterday ({yday} ≈ 120)",
          abs(yday - 120) <= 2 and abs(live + yday - (since_midnight + 120)) <= 3)
    night = r.get("overnight") or {}
    check("overnight names last night's open session",
          night.get("at") == y_iso + "T23:00" and night.get("open") is True and night.get("end_at") is None)
    check("overnight minutes ≈ since 23:00",
          night and abs(night.get("minutes", -1) - (since_midnight + 60)) <= 2)
    check("open sleep still offered via open_logs",
          any(l.get("kind") == "sleep" and l.get("at") == y_iso + "T23:00" for l in r.get("open_logs", [])))

    # phase 2 — a closed night session 18:30 → 04:15 splits at midnight; counters ignore it on Today
    s, _ = call("POST", "/api/entries", {"user": "parent1", "kind": "sleep",
                                         "at": y_iso + "T18:30", "end_at": t_iso + "T04:15"})
    check("closed night session accepted", s == 201)
    s, r = call("GET", "/api/summary?days=7")
    day_of = {d["date"]: d for d in r.get("days", [])}
    live = r["today"]["sleep_minutes"]
    check(f"Today = minutes after 00:00 from both sessions ({live})",
          abs(live - (since_midnight + 255)) <= 3)
    check(f"yesterday keeps its own side of the split ({day_of[y_iso]['sleep_minutes']})",
          abs(day_of[y_iso]["sleep_minutes"] - (120 + 330)) <= 3)
    check("Today's entry_count stays 0 although its sleep grew across midnight",
          r["today"]["entry_count"] == 0)
    check("yesterday counts the three rows starting there", day_of[y_iso]["entry_count"] == 3)
    check("first_at of yesterday is the earliest row start", day_of[y_iso]["first_at"] == y_iso + "T13:00")
    night = r.get("overnight") or {}
    winner_open = (now.time() > datetime.min.time().replace(hour=4, minute=15))
    if winner_open:
        check("overnight follows the LATEST crossing session (still running)",
              night.get("open") is True and night.get("at") == y_iso + "T23:00")
    else:
        check("overnight follows the LATEST crossing session (closed 04:15)",
              night.get("at") == y_iso + "T18:30" and night.get("end_at") == t_iso + "T04:15"
              and night.get("minutes") == 585)

    # phase 3 — a manual sleep with no end is still duration-less (nothing ticks on its own)
    s, _ = call("POST", "/api/entries", {"user": "parent1", "kind": "sleep", "at": t_iso + "T00:05"})
    check("open-ended manual sleep accepted", s == 201)
    s, r = call("GET", "/api/summary?days=7")
    live2 = r["today"]["sleep_minutes"]
    check(f"manual no-end sleep adds nothing ({live} -> {live2})", abs(live2 - live) <= 1)
    check("Today counts the manual row although it adds no minutes", r["today"]["entry_count"] == 1)

    # phase 4 — a session starting BEFORE the days=7 window still splits onto its first day
    w_start = (today - timedelta(days=6)).isoformat()
    s, _ = call("POST", "/api/entries", {"user": "parent1", "kind": "sleep",
                                         "at": (today - timedelta(days=7)).isoformat() + "T22:00",
                                         "end_at": w_start + "T01:30"})
    check("pre-window night accepted", s == 201)
    s, r = call("GET", "/api/summary?days=7")
    day_of = {d["date"]: d for d in r.get("days", [])}
    check("its after-midnight part lands on the window's first day",
          day_of[w_start]["sleep_minutes"] == 90)
    check("…without touching that day's entry_count", day_of[w_start]["entry_count"] == 0)
finally:
    if proc:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
    shutil.rmtree(tmp, ignore_errors=True)

print("OK" if ok else "FAILURES")
sys.exit(0 if ok else 1)
