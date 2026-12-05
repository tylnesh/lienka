// SPDX-License-Identifier: GPL-3.0-only

// Midnight-crossing UI smoke (headless): Today keeps last night's sleep visible (split at 00:00,
// "since HH:MM" caption + milestone note), the hunger clock reads yesterday's late feed instead of
// "not enough data", sleeping-through feed gaps stop alarming while awake gaps still do, and a
// running feed silences the hunger card.
// Setup (the script seeds everything itself onto a CLEAN server):
//   rm -rf /tmp/lienka-night && mkdir -p /tmp/lienka-night
//   DATA_DIR=/tmp/lienka-night PORT=8498 HTTP_PORT=0 python3 server.py &
//   node tools/tests/night_ui_smoke.mjs [BASE]     # default http://127.0.0.1:8498
import { createRequire } from "node:module";
import path from "node:path";
import { execSync } from "node:child_process";
const require = createRequire(import.meta.url);
const { chromium } = require(path.join(execSync("npm root -g").toString().trim(), "playwright"));

const BASE = process.argv[2] || "http://127.0.0.1:8498";
let failures = 0;
const check = (label, cond) => { console.log((cond ? "PASS" : "FAIL"), label); if (!cond) failures++; };

// fixed wall-clock stamps relative to the real "today": the assertions only rely on calendar
// distance, never on when this script happens to run (a closed session splits at midnight exactly)
const now = new Date();
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const dayOff = (n) => { const d = new Date(now); d.setDate(d.getDate() - n); return iso(d); };
const D0 = dayOff(0), DY = dayOff(1), DYY = dayOff(2);

async function api(method, urlPath, body) {
  const res = await fetch(BASE + urlPath, { method, headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}
const post = (p, b) => api("POST", p, b);

// baby 63 days old — the age where "sleeping a longer stretch" becomes a thing
let r = await post("/api/settings", { birth_date: dayOff(63) });
check("birth date accepted", r.status === 200 || r.status === 201);
const seeded = [];
const seed = async (body) => { const s = await post("/api/entries", body); if (s.status !== 201) seeded.push(`${body.kind} ${body.at} -> HTTP ${s.status} ${JSON.stringify(s.json)}`); };
// yesterday evening: early dinner feed 20:45→21:15, then the night sleep 21:30 → 05:40 TODAY
await seed({ user: "parent1", kind: "feed", at: `${DY}T20:45`, end_at: `${DY}T21:15`, feed_method: "bottle_formula", feed_ml: 120 });
await seed({ user: "parent1", kind: "sleep", at: `${DY}T21:30`, end_at: `${D0}T05:40` });
// an older night (23:50 → 06:30) that covers the overnight gap before yesterday's morning feed:
// 8 h of sleep in a 480 min feed gap must stay quiet at ~9 weeks (the old flat rule would scream)
await seed({ user: "parent1", kind: "feed", at: `${DYY}T23:00`, end_at: `${DYY}T23:30`, feed_method: "breast_left" });
await seed({ user: "parent1", kind: "sleep", at: `${DYY}T23:50`, end_at: `${DY}T06:30` });
// daytime pairs: one quiet, one 370 min AWAKE gap (must still warn), and two short ones
await seed({ user: "parent1", kind: "feed", at: `${DY}T07:30`, end_at: `${DY}T07:50`, feed_method: "breast_right" });
await seed({ user: "parent1", kind: "feed", at: `${DY}T10:00`, end_at: `${DY}T10:20`, feed_method: "breast_left" });
await seed({ user: "parent1", kind: "feed", at: `${DY}T16:30`, end_at: `${DY}T16:50`, feed_method: "bottle_formula", feed_ml: 90 });
check("all seed rows accepted", seeded.length === 0);
if (seeded.length) for (const s of seeded) console.log("SEED-ERR:", s);

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1280, height: 950 } });
await ctx.addInitScript(() => localStorage.setItem("baby.lang", "en"));
const page = await ctx.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });

await page.goto(BASE, { waitUntil: "networkidle" });
await page.waitForSelector(".stats .stat");
await page.waitForTimeout(700);

// ---- Today: the night shows up instead of 0.0 h ----
const todayTxt = await page.textContent("#view-today");
const sleepTile = await page.evaluate(() => {
  const tile = [...document.querySelectorAll(".stats .stat")].find((x) => /sleep/i.test(x.querySelector("span")?.textContent || ""));
  return tile ? { text: tile.textContent, title: tile.getAttribute("title") || "" } : null;
});
check("sleep tile counts 5.7 h slept after midnight", sleepTile && /^5\.7\s*h/.test(sleepTile.text.trim()));
check("sleep tile says the night started before midnight (since 21:30)", sleepTile && /since 21:30/.test(sleepTile.text));
check("sleep tile tooltip carries the whole session", /Overnight sleep 21:30 → 05:40 · 8 h 10 min/.test(sleepTile.title));
check("age-aware stretch note appears (63 d old, 8 h in one go)", /longer stretches \(about 6 h at a time\)/.test(todayTxt));

// ---- hunger clock survived midnight: yesterday 20:45 is still "last feed" ----
const nf1 = await page.textContent("#view-today");
check("hunger card not reset to 'not enough data' after midnight", !/Not enough data/.test(nf1.split("Latest entries")[0]) && /Last feed 20:45/.test(nf1));
check("while awake and way past the rhythm, it is feeding time", /feeding time/.test(nf1));

// ---- sleeping-through feed gaps stay quiet at ~9 weeks... ----
await page.evaluate(() => { location.hash = "#insights"; });
await page.waitForFunction(() => document.querySelector("#view-insights .signals-card"), null, { timeout: 8000 }).catch(() => {});
await page.waitForTimeout(600);
const insTxt = await page.textContent("#view-insights");
check("the slept-through 8 h gap stays out of the signals", !/480 min/.test(insTxt));
check("…while the 370 min AWAKE gap still warns", /370 min/.test(insTxt));

// ---- a running feed answers the hunger clock (the 06:01-in-the-screenshot case) ----
await page.evaluate(() => { location.hash = "#today"; });
await page.waitForTimeout(500);
const feedTile = page.locator('[data-timer^="feed:"]').first();
check("Start feed tile present", await feedTile.count() > 0);
await feedTile.click();
await page.waitForTimeout(1200);
const running = await page.textContent("#view-today");
check("running feed shows as feeding now, not overdue", /Feed running/.test(running) && !/feeding time/.test(running));
check("live bar appeared", await page.locator(".liveitem").count() > 0);
await page.locator(".liveitem .primary", { hasText: "Stop" }).first().click();
await page.waitForTimeout(1500);
const stopped = await page.textContent("#view-today");
check("after stopping, the clock restarts from this feed", /Last feed/.test(stopped) && /in \d+ min/.test(stopped) && !/feeding time/.test(stopped));

// ---- pure helpers verified live in the page (age ceiling + sleep-coverage maths) ----
const unit = await page.evaluate(({ DYY, DY }) => {
  const mk = (at, end_at, timer) => ({ kind: "sleep", at, end_at: end_at || null, timer: timer ? 1 : 0 });
  return {
    newborn: stretchCeilH(10), nineWeeks: stretchCeilH(63), fiveMonths: stretchCeilH(150), noAge: stretchCeilH(null),
    coveredNight: asleepFraction([mk(`${DYY}T23:50`, `${DY}T06:30`)], Date.parse(`${DYY}T23:30`), Date.parse(`${DY}T07:30`)),
    awakeGap: asleepFraction([mk(`${DYY}T23:50`, `${DY}T06:30`)], Date.parse(`${DY}T10:20`), Date.parse(`${DY}T16:30`)),
  };
}, { DYY, DY });
check("age ceiling table (newborn 3 h / 9 wk 6 h / 5 mo 7 h / unknown null)",
  unit.newborn === 3 && unit.nineWeeks === 6 && unit.fiveMonths === 7 && unit.noAge === null);
check("night gap reads ~fully asleep, afternoon gap reads awake",
  unit.coveredNight > 0.8 && unit.awakeGap === 0);

await browser.close();
const noise = errors.filter((e) => !/favicon|net::ERR_/.test(e));
for (const n of noise) console.log("JS-ERR:", n);
console.log(failures === 0 && noise.length === 0 ? "RESULT: ALL OK" : `RESULT: ${failures} fail / ${noise.length} js errors`);
process.exit(failures === 0 && noise.length === 0 ? 0 : 1);
