// SPDX-FileCopyrightText: 2026 Michal Kohutek
// SPDX-License-Identifier: GPL-3.0-only

// v1.26 UI smoke (headless): the stool-colour checker in the diaper dialog and
// on the Insights reference card. The comparator is pure client-side canvas
// math, so the test feeds it synthetic photos — a white "nappy" with a flat
// centred colour square (PNG built in-memory with node:zlib, uploaded straight
// via setInputFiles, no fixture files).
//   white bg + mustard square  ⇒ confident "Mustard", select auto-set
//   white bg + pale square     ⇒ confident "Pale (clay)", time-critical note
// plus swatch↔select two-way sync, the "wet" visibility rule, the save-photo
// round trip into photo_a, and the Insights card presence.
// Setup (fresh scratch server):
//   rm -rf /tmp/lienka-stoolui && mkdir -p /tmp/lienka-stoolui
//   DATA_DIR=/tmp/lienka-stoolui PORT=8497 HTTP_PORT=0 python3 server.py &
//   node tools/tests/stoolcheck_ui_smoke.mjs [BASE]   # default http://127.0.0.1:8497
import { createRequire } from "node:module";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { execSync } from "node:child_process";
const require = createRequire(import.meta.url);
const { chromium } = require(path.join(execSync("npm root -g").toString().trim(), "playwright"));

const BASE = process.argv[2] || "http://127.0.0.1:8497";
let failures = 0;
const check = (label, cond) => { console.log((cond ? "PASS" : "FAIL"), label); if (!cond) failures++; };

/* ---------- tiny in-memory PNG writer (8-bit RGB) ---------- */
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
  return t;
})();
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const pngChunk = (type, data) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
};
const nappyWithSquare = (rgb) => {
  const w = 400, h = 300;
  const raw = Buffer.alloc(h * (1 + w * 3));
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const inSquare = Math.abs(x - w / 2) < w / 4 && Math.abs(y - h / 2) < h / 3;
      const [r, g, b] = inSquare ? rgb : [255, 255, 255];
      const o = y * (1 + w * 3) + 1 + x * 3;
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b;
    }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
};
const MUSTARD = nappyWithSquare([210, 155, 58]); // #d29b3a
const PALE = nappyWithSquare([229, 220, 198]);   // #e5dcc6

/* ---------- run ---------- */
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 950 } });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });

await page.goto(BASE, { waitUntil: "networkidle" });
await page.waitForSelector(".stats .stat");
await page.waitForTimeout(600);

// diaper dialog: the checker is there with the full 8-colour scale
await page.evaluate(() => { location.hash = "#today"; });
await page.waitForTimeout(300);
await page.evaluate(() => openEntryDialog("diaper"));
await page.waitForTimeout(400);
const dlg = await page.evaluate(() => {
  const box = document.querySelector("#sheetBody .stoolchk");
  if (!box) return { missing: true };
  return {
    swatches: [...box.querySelectorAll(".stoolsw .swatch")].map((b) => b.dataset.key),
    options: [...document.querySelector('#sheetBody select[name="diaper_colour"]').options].map((o) => o.value),
    hiddenForWet: box.classList.contains("hidden"),
  };
});
check("checker present in the diaper dialog", !dlg.missing);
check("8 swatches on the scale", dlg.swatches.length === 8 && dlg.swatches.includes("pale"));
check("colour select has the full scale + none", dlg.options.length === 9 && dlg.options.includes("pale"));
check("hidden by default (type defaults to wet)", dlg.hiddenForWet === true);

// the scale is split into two labelled groups: usually-normal vs worth-attention
const groups = await page.evaluate(() => [...document.querySelectorAll("#sheetBody .stoolchk .stoolgroup")].map((g) => ({
  cls: g.className,
  keys: [...g.nextElementSibling.querySelectorAll(".swatch")].map((s) => s.dataset.key),
})));
check("scale splits into two labelled groups", groups.length === 2 && /ok/.test(groups[0].cls) && /care/.test(groups[1].cls));
check("normal group holds brown green yellow mustard", groups[0] && groups[0].keys.join(",") === "brown,green,yellow,mustard");
check("attention group holds black pale red other", groups[1] && groups[1].keys.join(",") === "black,pale,red,other");

// switching to a dirty diaper reveals it; back to wet hides it
await page.click('#sheetBody [data-seg-value="dirty"]');
await page.waitForTimeout(200);
const visible = await page.evaluate(() => !document.querySelector("#sheetBody .stoolchk").classList.contains("hidden"));
check("visible for a dirty diaper", visible === true);

// swatch ↔ select two-way sync
await page.click('#sheetBody .stoolchk [data-key="green"]');
await page.waitForTimeout(150);
const afterSwatch = await page.evaluate(() => document.querySelector('#sheetBody select[name="diaper_colour"]').value);
check("clicking a swatch sets the select", afterSwatch === "green");
await page.evaluate(() => {
  const sel = document.querySelector('#sheetBody select[name="diaper_colour"]');
  sel.value = "black";
  sel.dispatchEvent(new Event("change", { bubbles: true }));
});
await page.waitForTimeout(150);
const afterSelect = await page.evaluate(() =>
  document.querySelector('#sheetBody .stoolchk [data-key="black"]').classList.contains("on")
  && !document.querySelector('#sheetBody .stoolchk [data-key="green"]').classList.contains("on"));
check("changing the select moves the swatch highlight", afterSelect);

// mustard photo ⇒ confident match, select auto-set to mustard
await page.locator("#sheetBody .stoolchk input[type=file]").last().setInputFiles(
  [{ name: "nappy.png", mimeType: "image/png", buffer: MUSTARD }]);
await page.waitForFunction(() => /Closest colour:/.test(document.querySelector("#sheetBody .stoolres")?.textContent || ""), null, { timeout: 8000 });
await page.waitForTimeout(200);
const mustard = await page.evaluate(() => ({
  res: document.querySelector("#sheetBody .stoolres").textContent,
  sel: document.querySelector('#sheetBody select[name="diaper_colour"]').value,
  matched: [...document.querySelectorAll("#sheetBody .stoolchk .swatch.matched")].map((b) => b.dataset.key),
  note: document.querySelector("#sheetBody .stoolnote").textContent,
}));
check("mustard photo matches Mustard", mustard.res.startsWith("Closest colour: Mustard"));
check("confident match: no 'not clear' hint", !/clear-cut|jednozna/i.test(mustard.res));
check("confident match auto-sets the select to mustard", mustard.sel === "mustard");
check("matched swatch highlighted (mustard)", mustard.matched.length === 1 && mustard.matched[0] === "mustard");
check("note line shows the mustard text", /breastfed/i.test(mustard.note));

// save with the photo (toggle defaults ON) → photo lands in photo_a
await page.click("#sheetSave");
await page.waitForTimeout(1200);
const savedPhoto = await page.evaluate(async () => {
  const r = await (await fetch(`${location.pathname.replace(/\/$/, "")}/api/entries?kind=diaper&limit=1`)).json();
  const e = r.entries && r.entries[0];
  if (!e) return { missing: true };
  const p = await (await fetch(`${location.pathname.replace(/\/$/, "")}/api/entries/${e.id}/photos`)).json();
  return { id: e.id, colour: e.diaper_colour, photo: p.photo_a || "" };
});
check("entry saved as mustard", savedPhoto.colour === "mustard");
check("photo saved to photo_a with the entry", String(savedPhoto.photo).startsWith("data:image/jpeg;base64,"));

// pale photo ⇒ confident "Pale (clay)" match + the time-critical note
await page.evaluate(() => openEntryDialog("diaper"));
await page.waitForTimeout(300);
await page.click('#sheetBody [data-seg-value="dirty"]');
await page.waitForTimeout(150);
await page.locator("#sheetBody .stoolchk input[type=file]").last().setInputFiles(
  [{ name: "nappy2.png", mimeType: "image/png", buffer: PALE }]);
await page.waitForFunction(() => /Closest colour:/.test(document.querySelector("#sheetBody .stoolres")?.textContent || ""), null, { timeout: 8000 });
await page.waitForTimeout(200);
const pale = await page.evaluate(() => ({
  res: document.querySelector("#sheetBody .stoolres").textContent,
  sel: document.querySelector('#sheetBody select[name="diaper_colour"]').value,
  note: document.querySelector("#sheetBody .stoolnote").textContent,
}));
check("pale photo matches Pale (clay)", pale.res.startsWith("Closest colour: Pale (clay)"));
check("pale auto-sets the select", pale.sel === "pale");
check("pale note carries the time-critical flag", /time-critical|časovo kritické/i.test(pale.note));
await page.evaluate(() => { document.querySelectorAll("dialog[open]").forEach((d) => d.close()); });
await page.waitForTimeout(200);

// Insights: the reference card is there with its own 8 swatches
await page.evaluate(() => { location.hash = "#insights"; });
await page.waitForTimeout(1200);
const ins = await page.evaluate(() => {
  const card = [...document.querySelectorAll("#view-insights .insight")]
    .find((n) => /Stool colour|Farba stolice/.test(n.querySelector("h3")?.textContent || ""));
  return {
    found: !!card,
    swatches: card ? card.querySelectorAll(".stoolchk .swatch").length : 0,
    groups: card ? card.querySelectorAll(".stoolchk .stoolgroup").length : 0,
    text: card ? card.textContent : "",
  };
});
check("Insights shows the stool-colour reference card", ins.found);
check("card carries the 8-swatch scale", ins.swatches === 8);
check("card groups the scale too (normal vs attention)", ins.groups === 2);
check("card explains the normal vs doctor-bound colours", /pale|bled/i.test(ins.text) && /red|červen/i.test(ins.text));

await browser.close();
const noise = errors.filter((e) => !/favicon|net::ERR_/.test(e));
for (const n of noise) console.log("JS-ERR:", n);
console.log(failures === 0 && noise.length === 0 ? "RESULT: ALL OK" : `RESULT: ${failures} fail / ${noise.length} js errors`);
process.exit(failures === 0 && noise.length === 0 ? 0 : 1);
