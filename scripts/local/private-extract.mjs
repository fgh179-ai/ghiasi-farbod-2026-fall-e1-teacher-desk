#!/usr/bin/env node
// LOCAL ONLY. Reads the roster screenshots and the IEP files in the private
// folder on this Mac, with Apple's on-device text recognition (scripts/local/ocr.swift)
// and textutil. No AI and no internet are used.
//
//   node scripts/local/private-extract.mjs
//
// Writes, inside the private folder, in "Extracted/":
//   roster.csv          student, section, parent phone(s)       (stays on this Mac)
//   iep.csv             student, section, accommodations, notes (stays on this Mac)
//   IEP cheat sheet.html  printable, by section                  (stays on this Mac)
//   platform-summary.json  counts only: no names, no phone numbers
//
// The terminal only ever shows counts, so nothing private appears on screen or
// in a chat. Check roster.csv and iep.csv by hand: text recognition makes
// mistakes, and a wrong row is easy to fix in the file.
//
// Only platform-summary.json may go to the platform, with
//   node scripts/local/send-summary.mjs

import { execFileSync } from "node:child_process";
import { readdir, readFile, writeFile, mkdir, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PRIVATE = process.env.PRIVATE_DIR ?? path.resolve(HERE, "../../../Private Student Info (local only).nosync");
const ROSTER_DIR = path.join(PRIVATE, "Roster and Parent Phones");
const IEP_DIR = path.join(PRIVATE, "IEP Needs and Accommodations");
const OUT = path.join(PRIVATE, "Extracted");
const OCR = path.join(HERE, "ocr.swift");

const IMAGE = /\.(png|jpe?g|heic|tiff?|gif|bmp|pdf)$/i;
const TEXT = /\.(txt|md)$/i;
const DOC = /\.(docx?|rtf|pages)$/i;

// Accommodation types the platform knows, and words that signal them in an IEP.
const ACCOMMODATIONS = [
  ["extended time", /extended time|extra time|time and a half|1\.5x|additional time/i],
  ["read aloud", /read[- ]?aloud|read (test|questions|directions) (to|aloud)|oral administration|text[- ]to[- ]speech/i],
  ["reduced answer choices", /reduced (answer )?choices|fewer (answer )?choices|limited choices/i],
  ["chunked steps", /chunk|break(ing)? (tasks|assignments|problems) (down|into)|step[- ]by[- ]step|graphic organizer/i],
  ["calculator or multiplication chart", /calculator|multiplication (chart|table)|times table|math facts? chart|fact chart/i],
  ["preferential seating", /preferential seating|seat(ed)? (near|close to|at the front)|front of (the )?(room|class)/i],
  ["small group or separate setting", /small group|separate setting|quiet (room|setting|space)|alternate setting/i],
  ["word bank or vocabulary support", /word bank|vocabulary (support|list)|glossary/i],
  ["sentence frames", /sentence (frames?|starters?|stems?)/i],
  ["breaks", /(movement |sensory )?breaks?\b/i],
  ["check for understanding and repeat directions", /check(s)? for understanding|repeat(ed)? directions|restate directions|clarify directions|frequent check/i],
  ["visual supports or manipulatives", /visual (supports?|aids?|cues?)|anchor chart|manipulatives|models?\b/i],
  ["language support (Spanish or other)", /bilingual|spanish|translat|primary language|\bELD\b|\bELL\b|english learner/i],
  ["modified or shortened work", /modified (work|assignments?)|shortened|reduced (assignments?|work|problems)/i],
];

const PHONE = /(?:\+?1[\s.-]?)?\(?\b(\d{3})\)?[\s.-]?(\d{3})[\s.-]?(\d{4})\b/g;
const SECTION = /\b(?:period|per\.?|section|sec\.?|block)\s*(\d{1,2})\b|\bP(\d)\b/i;

async function files(dir) {
  try {
    const all = [];
    for (const name of await readdir(dir)) {
      if (name.startsWith(".")) continue;
      const full = path.join(dir, name);
      if ((await stat(full)).isDirectory()) all.push(...(await files(full)));
      else all.push(full);
    }
    return all;
  } catch {
    return [];
  }
}

// Reads the first sheet of an .xlsx as rows of cells, on this Mac only.
function xlsxRows(file) {
  const read = (part) => {
    try {
      return execFileSync("unzip", ["-p", file, part], { encoding: "utf8", maxBuffer: 200 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      return "";
    }
  };
  const unesc = (x) => x.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
  const strings = [...read("xl/sharedStrings.xml").matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => unesc([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join("")));
  let list = "";
  try {
    list = execFileSync("unzip", ["-Z1", file], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {}
  const sheetParts = (list.match(/xl\/worksheets\/sheet\d+\.xml/g) ?? ["xl/worksheets/sheet1.xml"]).sort((a, b) => Number(a.match(/\d+/)) - Number(b.match(/\d+/)));
  const sheet = sheetParts.map(read).join("");
  const col = (ref) => [...(ref.match(/^[A-Z]+/)?.[0] ?? "A")].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
  const rows = [];
  for (const r of sheet.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
    const row = [];
    for (const c of r[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = c[1];
      const ref = attrs.match(/r="([A-Z]+)\d+"/)?.[1] ?? "A";
      const body = c[2] ?? "";
      const v = body.match(/<v>([\s\S]*?)<\/v>/)?.[1] ?? body.match(/<t[^>]*>([\s\S]*?)<\/t>/)?.[1] ?? "";
      row[col(ref)] = /t="s"/.test(attrs) ? strings[Number(v)] ?? "" : unesc(v);
    }
    rows.push(row.map((x) => clean(x ?? "")));
  }
  return rows;
}

// The header row: among rows mentioning a name or student, the one with the
// most filled cells (a title row above the table has only one).
function headerRow(rows) {
  let best = -1;
  let bestCount = 0;
  rows.forEach((r, i) => {
    const filled = r.filter((c) => c && c.trim()).length;
    if (r.some((c) => /name|student/i.test(c ?? "")) && filled > bestCount) {
      best = i;
      bestCount = filled;
    }
  });
  return best;
}

// A roster table (Excel or CSV): finds the name, section, and phone columns by their headers.
function rosterFromTable(rows, fileSection) {
  const out = [];
  const hi = headerRow(rows);
  if (hi < 0) return out;
  const head = rows[hi].map((h) => h.toLowerCase());
  const idx = (re) => head.findIndex((h) => re.test(h));
  const full = idx(/^(student( name)?|name|student full name|full name)$/);
  const last = idx(/last/);
  const first = idx(/first/);
  const sec = idx(/^(period|per\.?|section|sec\.?|class|block|course section)$|period|section/);
  const phones = head.map((h, i) => (/phone|cell|mobile|home|contact|tel/.test(h) ? i : -1)).filter((i) => i >= 0);
  for (const r of rows.slice(hi + 1)) {
    const name = full >= 0 ? r[full] : [r[first], r[last]].filter(Boolean).join(" ");
    if (!name || !/[A-Za-zÀ-ÿ]/.test(name)) continue;
    const ph = phones.flatMap((i) => [...(r[i] ?? "").matchAll(PHONE)].map((m) => `(${m[1]}) ${m[2]}-${m[3]}`));
    PHONE.lastIndex = 0;
    const s = sec >= 0 ? (r[sec] ?? "").match(/\d{1,2}/)?.[0] ?? "" : fileSection;
    out.push({ name: clean(name.includes(",") ? name.split(",").reverse().join(" ") : name), section: s, phones: [...new Set(ph)] });
  }
  return out;
}

// One contact page per student (a PDF or screenshot): phones sit on their own
// lines. The student is the file name when it looks like a name, otherwise the
// first name-like line near a "Student" or "Name" label, or the first one on the page.
function rosterFromPage(text, file, fileSection) {
  const lines = text.split("\n").map((l) => l.replace(/ \| /g, " | ")).filter((l) => l.trim() && !l.startsWith("==="));
  const phones = [...new Set(lines.flatMap((l) => [...l.matchAll(PHONE)].map((m) => `(${m[1]}) ${m[2]}-${m[3]}`)))];
  PHONE.lastIndex = 0;
  if (!phones.length) return null;
  const isName = (p) => /^[A-Za-zÀ-ÿ'’.-]+(?:,?\s+[A-Za-zÀ-ÿ'’.-]+){1,3}$/.test(p) && !LABEL.test(p) && !CONTACT_WORDS.test(p);
  const base = path.basename(file).replace(/\.[^.]+$/, "").replace(/[_]+/g, " ").replace(/\s*\(\d+\)$/, "").trim();
  let name = isName(base.replace(/\s*-\s*/g, " ")) ? base.replace(/\s*-\s*/g, " ") : "";
  if (!name) {
    for (let i = 0; i < lines.length && !name; i++) {
      const pieces = lines[i].split("|").map(clean);
      const li = pieces.findIndex((p) => /^(student( name)?|name)\s*:?$/i.test(p));
      if (li >= 0 && pieces[li + 1] && isName(pieces[li + 1])) name = pieces[li + 1];
      else if (li >= 0 && lines[i + 1] && isName(clean(lines[i + 1].split("|")[0]))) name = clean(lines[i + 1].split("|")[0]);
      const inline = lines[i].match(/^(?:student( name)?|name)\s*:\s*(.+)$/i);
      if (!name && inline && isName(clean(inline[2]))) name = clean(inline[2]);
    }
  }
  const candidates = [...(name ? [name] : []), ...lines.slice(0, 25).flatMap((l) => l.split("|").map(clean)).filter(isName)];
  if (!candidates.length) return null;
  const sec = text.match(SECTION);
  return { candidates: [...new Set(candidates)], section: sec ? sec[1] ?? sec[2] : fileSection, phones };
}

function textOf(file) {
  if (IMAGE.test(file)) return execFileSync("swift", [OCR, file], { encoding: "utf8", maxBuffer: 50 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  if (DOC.test(file)) return execFileSync("textutil", ["-convert", "txt", "-stdout", file], { encoding: "utf8", maxBuffer: 50 * 1024 * 1024 });
  return null;
}

const clean = (s) => s.replace(/\s+/g, " ").trim();
const csv = (rows) => rows.map((r) => r.map((c) => `"${String(c ?? "").replace(/"/g, '""')}"`).join(",")).join("\n") + "\n";
// Words that mark a contact field, not a student's name.
const CONTACT_WORDS = /phone|mobile|cell|email|relationship|guardian|mother|father|parent|address|street|school|grade|contact|emergency|page|report|demographics|home|work/i;
const LABEL = /^(name|student|students?\s*name|parent|guardian|phone|cell|home|mobile|contact|period|section|grade|id|email|relationship)$/i;

// A row with a phone number: the name is the first piece made of 2+ words of
// letters (or "Last, First"), that isn't a column label.
function rosterRow(line, fileSection, periodCol = -1) {
  const phones = [...line.matchAll(PHONE)].map((m) => `(${m[1]}) ${m[2]}-${m[3]}`);
  if (!phones.length) return null;
  const pieces = line.split("|").map(clean).filter(Boolean);
  const name = pieces.find((p) => !LABEL.test(p) && !CONTACT_WORDS.test(p) && /^[A-Za-zÀ-ÿ'’.-]+(?:,?\s+[A-Za-zÀ-ÿ'’.-]+){1,3}$/.test(p) && !PHONE.test(p));
  PHONE.lastIndex = 0;
  const sec = line.match(SECTION);
  const colSec = periodCol >= 0 && /^\d{1,2}$/.test(pieces[periodCol] ?? "") ? pieces[periodCol] : "";
  return { name: name ?? "", section: sec ? sec[1] ?? sec[2] : colSec || fileSection, phones: [...new Set(phones)] };
}

function sectionFromFile(file) {
  const m = path.basename(file).match(SECTION) ?? path.basename(file).match(/\b(\d)(?:st|nd|rd|th)?\s*(?:period)\b/i);
  return m ? m[1] ?? m[2] : "";
}

const norm = (s) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z ]/g, " ").replace(/\s+/g, " ").trim();
function nameKeys(name) {
  const n = name.includes(",") ? name.split(",").reverse().join(" ") : name;
  const parts = norm(n).split(" ").filter((p) => p.length > 1);
  return parts.length >= 2 ? [parts.join(" "), `${parts[parts.length - 1]} ${parts[0]}`, parts[parts.length - 1]] : parts;
}

// Reads a CSV written by this script (after Farbod fixes it by hand).
function parseCsv(text) {
  const rows = [];
  for (const line of text.split("\n").filter(Boolean)) {
    const cells = [];
    let cur = "", q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q && ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') q = !q;
      else if (ch === "," && !q) { cells.push(cur); cur = ""; }
      else cur += ch;
    }
    cells.push(cur);
    rows.push(cells);
  }
  return rows.slice(1);
}

const main = async () => {
  await mkdir(OUT, { recursive: true });
  if (process.argv.includes("--from-csv")) return fromCsv();
  if (process.argv.includes("--shape")) return shape();
  const counts = { rosterFiles: 0, iepFiles: 0, unreadFiles: 0 };

  // Roster
  const roster = new Map();
  const pages = [];
  const add = (r) => {
    if (!r?.name) return;
    const key = norm(r.name);
    const prev = roster.get(key);
    roster.set(key, prev ? { ...prev, section: prev.section || r.section, phones: [...new Set([...prev.phones, ...r.phones])] } : r);
  };
  for (const file of await files(ROSTER_DIR)) {
    if (/\.xlsx$/i.test(file)) {
      counts.rosterFiles++;
      rosterFromTable(xlsxRows(file), sectionFromFile(file)).forEach(add);
      continue;
    }
    if (/\.csv$/i.test(file)) {
      counts.rosterFiles++;
      rosterFromTable(parseCsv("header\n" + (await readFile(file, "utf8"))).map((r) => r.map(clean)), sectionFromFile(file)).forEach(add);
      continue;
    }
    const text = TEXT.test(file) ? await readFile(file, "utf8") : textOf(file);
    if (text == null) {
      counts.unreadFiles++;
      continue;
    }
    counts.rosterFiles++;
    const fileSection = sectionFromFile(file);
    let periodCol = -1; // a "Period" or "Section" column header, if the table has one
    let rowHits = 0;
    for (const line of text.split("\n")) {
      const head = line.split("|").map(clean).findIndex((p) => /^(period|per\.?|section|sec\.?|class|block)$/i.test(p));
      if (head >= 0) periodCol = head;
      const r = rosterRow(line.replace(/,(?=\s*\(?\d{3})/g, " | "), fileSection, periodCol);
      if (!r || !r.name) continue;
      add(r);
      rowHits++;
    }
    // No row had a name and a phone together: treat the file as one student's contact page.
    if (!rowHits) {
      const page = rosterFromPage(text, file, fileSection);
      if (page) pages.push(page);
    }
  }
  // A "name" found on many pages is a header (school, report title, teacher), not a student.
  const freq = {};
  for (const p of pages) for (const c of p.candidates) freq[norm(c)] = (freq[norm(c)] ?? 0) + 1;
  const tooCommon = (c) => pages.length >= 4 && freq[norm(c)] > Math.max(2, pages.length * 0.2);
  for (const p of pages) {
    const pick = p.candidates.find((c) => !tooCommon(c));
    if (pick) add({ name: pick.includes(",") ? clean(pick.split(",").reverse().join(" ")) : pick, section: p.section, phones: p.phones });
  }
  const students = [...roster.values()].sort((a, b) => (a.section || "9").localeCompare(b.section || "9") || a.name.localeCompare(b.name));
  await writeFile(path.join(OUT, "roster.csv"), csv([["Student", "Section", "Parent phone(s)"], ...students.map((s) => [s.name, s.section, s.phones.join("; ")])]));

  // IEPs: one file per student works best; otherwise the text is split at each roster name.
  const ieps = [];
  for (const file of await files(IEP_DIR)) {
    if (/\.(xlsx|csv)$/i.test(file)) {
      const rows = /\.xlsx$/i.test(file) ? xlsxRows(file) : parseCsv("header\n" + (await readFile(file, "utf8"))).map((r) => r.map(clean));
      const hi = headerRow(rows);
      if (hi < 0) {
        counts.unreadFiles++;
        continue;
      }
      counts.iepFiles++;
      const head = rows[hi].map((h) => h.toLowerCase());
      const firstI = head.findIndex((h) => /first/.test(h) && !/parent|guardian/.test(h));
      const lastI = head.findIndex((h) => /last/.test(h) && !/parent|guardian/.test(h));
      // Any header with "student" or "name" (not a parent's), when there's no first/last pair.
      const fullI = firstI >= 0 && lastI >= 0 ? -1 : head.findIndex((h) => /student|name/.test(h) && !/parent|guardian|teacher|case ?manager|id\b|number/.test(h));
      const secI = head.findIndex((h) => /period|section|block/.test(h));
      for (const r of rows.slice(hi + 1)) {
        let nm = fullI >= 0 ? r[fullI] : [r[firstI], r[lastI]].filter(Boolean).join(" ");
        if (!nm || !/[A-Za-zÀ-ÿ]/.test(nm)) continue;
        if (nm.includes(",")) nm = clean(nm.split(",").reverse().join(" "));
        const rowText = r.join(" ");
        const match = students.find((st) => nameKeys(st.name).some((k) => k.includes(" ") && norm(nm).includes(k)) || norm(st.name) === norm(nm));
        const found = ACCOMMODATIONS.filter(([, re]) => re.test(rowText)).map(([t]) => t);
        ieps.push({ name: match?.name ?? nm, section: match?.section || (secI >= 0 ? (r[secI] ?? "").match(/\d{1,2}/)?.[0] ?? "" : ""), accommodations: found, notes: clean(rowText).slice(0, 400), matched: !!match });
      }
      continue;
    }
    const text = TEXT.test(file) ? await readFile(file, "utf8") : textOf(file);
    if (text == null) {
      counts.unreadFiles++;
      continue;
    }
    counts.iepFiles++;
    const flat = text.replace(/ \| /g, " ");
    const hits = [];
    for (const s of students) {
      for (const k of nameKeys(s.name)) {
        const i = norm(flat).indexOf(k);
        if (i >= 0 && k.includes(" ")) {
          hits.push({ s, i });
          break;
        }
      }
    }
    const byFileName = students.find((s) => nameKeys(s.name).some((k) => k.includes(" ") && norm(path.basename(file)).includes(k)));
    const chunks = byFileName || hits.length <= 1
      ? [{ s: byFileName ?? hits[0]?.s ?? null, text: flat }]
      : hits.sort((a, b) => a.i - b.i).map((h, j, arr) => ({ s: h.s, text: norm(flat).slice(h.i, arr[j + 1]?.i ?? undefined) }));
    for (const c of chunks) {
      const found = ACCOMMODATIONS.filter(([, re]) => re.test(c.text)).map(([t]) => t);
      ieps.push({ name: c.s?.name ?? `(no roster match: ${path.basename(file)})`, section: c.s?.section ?? sectionFromFile(file), accommodations: found, notes: clean(c.text).slice(0, 400) });
    }
  }
  await writeFile(path.join(OUT, "iep.csv"), csv([["Student", "Section", "Accommodations", "Text found (first 400 characters)"], ...ieps.map((r) => [r.name, r.section, r.accommodations.join("; "), r.notes])]));

  // Printable cheat sheet, local only
  const bySection = {};
  for (const r of ieps) (bySection[r.section || "?"] ??= []).push(r);
  const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
  const html = `<!doctype html><meta charset="utf-8"><title>IEP cheat sheet (private)</title>
<style>body{font:14px Arial,sans-serif;margin:32px}h1{font-size:20px}h2{font-size:16px;margin-top:24px}table{border-collapse:collapse;width:100%}td,th{border:1px solid #999;padding:6px;text-align:left;vertical-align:top}th{background:#eee}</style>
<h1>IEP accommodations by section (private, this Mac only)</h1><p>Made ${new Date().toLocaleString()} from the files in IEP Needs and Accommodations. Check against the IEPs themselves.</p>
${Object.keys(bySection).sort().map((sec) => `<h2>Section ${esc(sec)}</h2><table><tr><th>Student</th><th>Accommodations</th></tr>${bySection[sec].map((r) => `<tr><td>${esc(r.name)}</td><td>${esc(r.accommodations.join(", ") || "none found, read the IEP")}</td></tr>`).join("")}</table>`).join("")}`;
  await writeFile(path.join(OUT, "IEP cheat sheet.html"), html);

  await writeSummary(students, ieps, counts);
};

// Counts only: this is the only file that may go to the platform.
async function writeSummary(students, ieps, counts) {
  const sections = {};
  for (const s of students) sections[s.section || "unknown"] = (sections[s.section || "unknown"] ?? 0) + 1;
  const acc = {};
  for (const r of ieps) for (const a of r.accommodations) {
    acc[a] ??= { total: 0, bySection: {} };
    acc[a].total++;
    const sec = r.section || "unknown";
    acc[a].bySection[sec] = (acc[a].bySection[sec] ?? 0) + 1;
  }
  const summary = {
    note: "Counts only. No names, phone numbers, or IEP text.",
    madeAt: new Date().toISOString(),
    students: students.length,
    studentsBySection: sections,
    studentsWithIep: ieps.filter((r) => !r.name.startsWith("(no roster match")).length,
    accommodations: Object.entries(acc).map(([type, v]) => ({ type, total: v.total, bySection: v.bySection })).sort((a, b) => b.total - a.total),
    profiles: [],
  };

  // Student versions of the handout: students who need the same printed
  // supports share one version (A, B, C...). Only the letters, the support
  // types, and how many students share each go to the platform. Which student
  // gets which version stays here, in a private sheet.
  const PRINTED = ["extended time", "read aloud", "reduced answer choices", "chunked steps", "calculator or multiplication chart", "word bank or vocabulary support", "sentence frames", "breaks", "check for understanding and repeat directions", "visual supports or manipulatives", "language support (Spanish or other)", "modified or shortened work"];
  const groups = new Map();
  for (const r of ieps) {
    if (r.name.startsWith("(no roster match")) continue;
    const need = [...new Set(r.accommodations.filter((a) => PRINTED.includes(a)))].sort();
    if (!need.length) continue;
    const key = need.join("|");
    if (!groups.has(key)) groups.set(key, { accommodations: need, people: [] });
    groups.get(key).people.push(r);
  }
  const versions = [...groups.values()].sort((a, b) => b.people.length - a.people.length).map((g, i) => ({ label: String.fromCharCode(65 + i), ...g }));
  summary.profiles = versions.map((g) => ({ label: g.label, accommodations: g.accommodations, students: g.people.length }));
  const esc2 = (x) => String(x).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
  await writeFile(
    path.join(OUT, "IEP versions - who gets which (private).html"),
    `<!doctype html><meta charset="utf-8"><title>Who gets which version (private)</title>
<style>body{font:14px Arial,sans-serif;margin:32px}h1{font-size:20px}table{border-collapse:collapse;width:100%;margin-top:12px}td,th{border:1px solid #999;padding:6px;text-align:left;vertical-align:top}th{background:#eee}</style>
<h1>Student versions of the handout: who gets which (private, this Mac only)</h1>
<p>Made ${new Date().toLocaleString()}. The PDFs say only "Version A", "Version B"… Hand each student their version. Check against the IEPs themselves.</p>
<table><tr><th>Version</th><th>Student</th><th>Section</th><th>Supports printed on their copy</th></tr>
${versions.flatMap((g) => g.people.map((r) => `<tr><td>${g.label}</td><td>${esc2(r.name)}</td><td>${esc2(r.section || "?")}</td><td>${esc2(g.accommodations.join(", "))}</td></tr>`)).join("")}
</table>`,
  );
  // For print-iep-sheets.mjs: who gets which version. Stays on this Mac.
  await writeFile(path.join(OUT, "iep-versions.json"), JSON.stringify(versions.flatMap((g) => g.people.map((r) => ({ name: r.name, section: r.section || "", version: g.label }))), null, 2));
  await writeFile(path.join(OUT, "platform-summary.json"), JSON.stringify(summary, null, 2));
  console.log(`Student versions: ${versions.map((g) => `${g.label} (${g.people.length})`).join(", ") || "none"}. Who gets which is in "IEP versions - who gets which (private).html".`);
  if (counts) console.log(`Read ${counts.rosterFiles} roster file(s) and ${counts.iepFiles} IEP file(s)${counts.unreadFiles ? `; ${counts.unreadFiles} file type(s) not supported` : ""}.`);
  console.log(`Students found: ${students.length}${Object.keys(sections).length ? " (" + Object.entries(sections).map(([k, v]) => `section ${k}: ${v}`).join(", ") + ")" : ""}. Without a phone number: ${students.filter((s) => !(s.phones ?? []).length).length}.`);
  console.log(`IEP records: ${ieps.length}; not matched to a roster name: ${ieps.filter((r) => r.name.startsWith("(no roster match")).length}.`);
  console.log(`Accommodations: ${summary.accommodations.map((a) => `${a.type} ×${a.total}`).join(", ") || "none found"}.`);
  console.log(`Wrote platform-summary.json${counts ? ', roster.csv, iep.csv, and "IEP cheat sheet.html"' : ""} in the private folder's Extracted/ folder.${counts ? " Check the two .csv files by hand, fix any mistakes, then run again with --from-csv." : ""}`);
}

// Prints only the SHAPE of what text recognition found (counts, no text), so
// the parser can be fixed without anyone seeing the students' information.
async function shape() {
  const ext = {};
  const all = [...(await files(ROSTER_DIR)).map((f) => ["roster", f]), ...(await files(IEP_DIR)).map((f) => ["iep", f])];
  for (const [, f] of all) ext[path.extname(f).toLowerCase() || "(none)"] = (ext[path.extname(f).toLowerCase() || "(none)"] ?? 0) + 1;
  console.log("File types:", JSON.stringify(ext));
  const stats = { files: 0, lines: 0, phoneLines: 0, phoneOnlyLines: 0, nameLikeLines: 0, phoneAndNameSameLine: 0, piecesPerPhoneLine: {}, headerWords: {} };
  let n = 0;
  for (const [kind, f] of all) {
    if (kind !== "roster" || n >= 8) continue;
    const text = TEXT.test(f) ? await readFile(f, "utf8") : textOf(f);
    if (text == null) continue;
    n++;
    stats.files++;
    for (const line of text.split("\n")) {
      if (!line.trim() || line.startsWith("===")) continue;
      stats.lines++;
      const hasPhone = new RegExp(PHONE.source).test(line);
      const pieces = line.split("|").map(clean).filter(Boolean);
      const nameLike = pieces.some((p) => /^[A-Za-zÀ-ÿ'’.-]+(?:,?\s+[A-Za-zÀ-ÿ'’.-]+){1,3}$/.test(p) && !LABEL.test(p));
      if (hasPhone) {
        stats.phoneLines++;
        stats.piecesPerPhoneLine[pieces.length] = (stats.piecesPerPhoneLine[pieces.length] ?? 0) + 1;
        if (pieces.every((p) => new RegExp(PHONE.source).test(p) || /^[\d\s().+-]+$/.test(p))) stats.phoneOnlyLines++;
        if (nameLike) stats.phoneAndNameSameLine++;
      }
      if (nameLike) stats.nameLikeLines++;
      for (const p of pieces) if (LABEL.test(p) || /^(first|last|first name|last name|student name|parent name|guardian name|home phone|cell phone|mobile phone|phone number|primary contact|contact name)$/i.test(p)) stats.headerWords[p.toLowerCase()] = (stats.headerWords[p.toLowerCase()] ?? 0) + 1;
    }
  }
  console.log("Shape of the first", stats.files, "roster files (no text shown):", JSON.stringify(stats));
}

// After Farbod fixes roster.csv or iep.csv by hand: rebuild the counts from them.
async function fromCsv() {
  const roster = parseCsv(await readFile(path.join(OUT, "roster.csv"), "utf8")).map(([name, section, phones]) => ({ name, section, phones: (phones ?? "").split(";").filter(Boolean) }));
  const known = ACCOMMODATIONS.map(([t]) => t);
  const ieps = parseCsv(await readFile(path.join(OUT, "iep.csv"), "utf8")).map(([name, section, acc]) => ({ name, section, accommodations: (acc ?? "").split(";").map((a) => a.trim()).filter((a) => known.includes(a)) }));
  await writeSummary(roster, ieps, null);
}

main().catch((e) => {
  // No file names or text here: a file name can contain a student's name.
  console.error("Stopped: a file couldn't be read. Check that the files are images, PDFs, Word files, or text, then run again.");
  process.exit(1);
});
