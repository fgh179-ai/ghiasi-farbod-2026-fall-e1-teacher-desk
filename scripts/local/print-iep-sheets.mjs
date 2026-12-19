#!/usr/bin/env node
// ONE PDF to print, made on this Mac only: every IEP student's support sheet,
// with their name on top, two pages each (front and back, so double-sided
// printing lines up), day by day.
//
//   node scripts/local/print-iep-sheets.mjs              the whole week
//   node scripts/local/print-iep-sheets.mjs 2026-11-09   one day
//
// The sheets come from Teacher Desk without names ("Version A", "Version B"…).
// The names come from Extracted/iep-versions.json in the private folder, are
// stamped here, and are never sent anywhere. The PDF is saved in the private
// folder's Printouts/ folder. The terminal shows only counts.

import { ConvexHttpClient } from "convex/browser";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PRIVATE = process.env.PRIVATE_DIR ?? path.resolve(HERE, "../../../Private Student Info (local only).nosync");
const onlyDate = process.argv[2];
if (onlyDate && !/^\d{4}-\d{2}-\d{2}$/.test(onlyDate)) {
  console.error("Give the day as 2026-11-09, or nothing for the whole week.");
  process.exit(1);
}

let people;
try {
  people = JSON.parse(await readFile(path.join(PRIVATE, "Extracted", "iep-versions.json"), "utf8"));
} catch {
  console.error("No iep-versions.json yet. Run node scripts/local/private-extract.mjs --from-csv first.");
  process.exit(1);
}
people.sort((a, b) => String(a.section).localeCompare(String(b.section)) || String(a.name).localeCompare(String(b.name)));

let code = process.env.TEACHER_CODE;
if (!code) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  code = await rl.question("Teacher code: ");
  rl.close();
}
const client = new ConvexHttpClient(process.env.CONVEX_URL ?? "https://first-dalmatian-216.convex.cloud");
const signIn = await client.mutation("auth:signIn", { as: "teacher", code });
if (!signIn.ok) {
  console.error(signIn.message);
  process.exit(1);
}
const token = signIn.token;
const overview = await client.query("planning:overview", { token });
if (!overview.period) {
  console.error("No week is planned yet.");
  process.exit(1);
}
const docs = (await client.query("planning:documents", { token, periodId: overview.period._id })).docs.filter((d) => d.kind === "iep_handout");
const dates = [...new Set(docs.map((d) => d.date))].filter((d) => !onlyDate || d === onlyDate).sort();
if (!dates.length) {
  console.error("No support sheets for that week yet. On the Planning page, press Make the PDFs, then run this again.");
  process.exit(1);
}

const out = await PDFDocument.create();
const bold = await out.embedFont(StandardFonts.HelveticaBold);
const cache = new Map();
let sheets = 0, missing = 0, drafts = 0;
for (const date of dates) {
  for (const p of people) {
    const d = docs.find((x) => x.date === date && x.profile === p.version);
    if (!d?.url) {
      missing++;
      continue;
    }
    if (!d.approved) drafts++;
    if (!cache.has(d.url)) cache.set(d.url, await PDFDocument.load(await (await fetch(d.url)).arrayBuffer()));
    const src = cache.get(d.url);
    const pages = await out.copyPages(src, [0, 1].filter((i) => i < src.getPageCount()));
    pages.forEach((pg, i) => {
      out.addPage(pg);
      // The name on top of the front, and small on the back
      const label = `${p.name}${p.section ? ` · Section ${p.section}` : ""}`;
      if (i === 0) pg.drawText(label, { x: 86, y: 742, size: 13, font: bold, color: rgb(0, 0, 0) });
      else pg.drawText(label, { x: 40, y: 770, size: 9, font: bold, color: rgb(0.35, 0.35, 0.35) });
    });
    if (pages.length < 2) out.addPage([612, 792]);
    sheets++;
  }
}
await mkdir(path.join(PRIVATE, "Printouts"), { recursive: true });
const name = `IEP support sheets ${onlyDate ?? `${dates[0]} to ${dates[dates.length - 1]}`}.pdf`;
const file = path.join(PRIVATE, "Printouts", name);
await writeFile(file, await out.save());
console.log(`Made ${sheets} support sheet(s) for ${people.length} student(s) over ${dates.length} day(s): ${out.getPageCount()} pages, two per student per day.`);
if (drafts) console.log(`${drafts} of them say DRAFT: approve those versions on each Day plan, press Make the PDFs again, then run this again.`);
if (missing) console.log(`${missing} sheet(s) had no PDF for that student's version. Make the PDFs again after sending the versions.`);
console.log(`Saved: ${file}`);
