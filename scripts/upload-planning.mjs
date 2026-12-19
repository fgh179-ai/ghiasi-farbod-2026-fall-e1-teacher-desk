#!/usr/bin/env node
// Sends one planning period's files to Teacher Desk, then asks the AI to read
// the calendar, the solved i-Ready lesson and the quiz. Farbod confirms what
// it found on the Planning page before anything is planned.
//
//   node scripts/upload-planning.mjs "<period folder name>"
//
// Example: node scripts/upload-planning.mjs "2026-11-09 to 2026-11-13 (quiz 11-16)"
//
// It reads these folders inside the Teacher Desk folder:
//   School Calendar/                          the school calendar PDF
//   Planning Periods/<period>/i-Ready Teacher (solved)/   the solved lesson PDF
//   Planning Periods/<period>/i-Ready Student/            optional
//   Planning Periods/<period>/Quiz/                       PDF, images, or a .docx of images
//   Templates/Student Handout/<M:D>/  handout .docx and exemplar .pdf for one day
//   Templates/Homework/<M:D>/         homework .docx and answers .pdf for one day
//
// .docx files are turned into text on this Mac (textutil) before sending.
// Uses macOS tools: textutil and unzip. Asks for the teacher code, or reads it
// from the TEACHER_CODE environment variable.

import { ConvexHttpClient } from "convex/browser";
import { readFile, readdir, mkdtemp, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CONVEX_URL = process.env.CONVEX_URL ?? "https://first-dalmatian-216.convex.cloud";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const STUDENT_INFO = /roster|grades|gradebook|powerschool|contacts|phone|address|iep.?(list|roster|caseload)/i;
const TYPES = { ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg" };

const periodName = process.argv[2];
const m = periodName?.match(/(\d{4})-(\d{2})-(\d{2}) to (\d{4})-(\d{2})-(\d{2})(?: \(quiz (\d{2})-(\d{2})\))?/);
if (!m) {
  console.error('Usage: node scripts/upload-planning.mjs "2026-11-09 to 2026-11-13 (quiz 11-16)"');
  process.exit(1);
}
const startDate = `${m[1]}-${m[2]}-${m[3]}`;
const endDate = `${m[4]}-${m[5]}-${m[6]}`;
const quizDate = m[7] ? `${m[4]}-${m[7]}-${m[8]}` : undefined;
const periodDir = path.join(ROOT, "Planning Periods", periodName);

async function list(dir) {
  try {
    return (await readdir(dir)).filter((f) => !f.startsWith(".") && !f.startsWith("~$")).sort();
  } catch {
    return [];
  }
}

function refuseIfStudentInfo(name) {
  if (STUDENT_INFO.test(name)) {
    console.error(`"${name}" looks like student information, so nothing was sent. Move it out and run again.`);
    process.exit(1);
  }
}

let code = process.env.TEACHER_CODE;
if (!code) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  code = await rl.question("Teacher code: ");
  rl.close();
}
const client = new ConvexHttpClient(CONVEX_URL);
const signIn = await client.mutation("auth:signIn", { as: "teacher", code });
if (!signIn.ok) {
  console.error(signIn.message);
  process.exit(1);
}
const token = signIn.token;

async function store(filePath, contentType) {
  const url = await client.mutation("planning:generateUploadUrl", { token });
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": contentType }, body: await readFile(filePath) });
  if (!res.ok) throw new Error(`Upload failed for ${path.basename(filePath)}`);
  return (await res.json()).storageId;
}

function docxText(filePath) {
  return execFileSync("textutil", ["-convert", "txt", "-stdout", filePath], { encoding: "utf8", maxBuffer: 20 * 1024 * 1024 });
}

async function docxImages(filePath) {
  const dir = await mkdtemp(path.join(tmpdir(), "quiz-"));
  try {
    execFileSync("unzip", ["-q", "-o", filePath, "word/media/*", "-d", dir]);
  } catch {
    return [];
  }
  const media = path.join(dir, "word", "media");
  const names = (await list(media)).filter((n) => TYPES[path.extname(n).toLowerCase()]);
  // Word numbers images in the order they were added, which is the page order.
  names.sort((a, b) => Number(a.match(/\d+/)?.[0] ?? 0) - Number(b.match(/\d+/)?.[0] ?? 0));
  const ids = [];
  for (const n of names) ids.push(await store(path.join(media, n), TYPES[path.extname(n).toLowerCase()]));
  await rm(dir, { recursive: true, force: true });
  return ids;
}

const periodId = await client.mutation("planning:createPeriod", { token, title: periodName, startDate, endDate, quizDate });
console.log(`Period ${startDate} to ${endDate}${quizDate ? `, quiz ${quizDate}` : ""}`);
const toRead = [];

// School calendar
for (const f of (await list(path.join(ROOT, "School Calendar"))).filter((f) => f.toLowerCase().endsWith(".pdf"))) {
  refuseIfStudentInfo(f);
  const storageId = await store(path.join(ROOT, "School Calendar", f), "application/pdf");
  toRead.push(await client.mutation("planning:addUpload", { token, kind: "school_calendar", fileName: f, storageId }));
  console.log(`  calendar: ${f}`);
}

// School logo for the PDFs (Templates/Logo/*.png)
for (const f of (await list(path.join(ROOT, "Templates", "Logo"))).filter((f) => f.toLowerCase().endsWith(".png"))) {
  const storageId = await store(path.join(ROOT, "Templates", "Logo", f), "image/png");
  await client.mutation("planning:addUpload", { token, kind: "school_logo", fileName: f, storageId });
  console.log(`  logo: ${f}`);
}

// i-Ready lessons
for (const [sub, kind] of [["i-Ready Teacher (solved)", "iready_teacher"], ["i-Ready Student", "iready_student"]]) {
  for (const f of (await list(path.join(periodDir, sub))).filter((f) => f.toLowerCase().endsWith(".pdf"))) {
    refuseIfStudentInfo(f);
    const storageId = await store(path.join(periodDir, sub, f), "application/pdf");
    const id = await client.mutation("planning:addUpload", { token, kind, fileName: f, storageId, periodId });
    if (kind === "iready_teacher") toRead.push(id);
    console.log(`  ${sub}: ${f}`);
  }
}

// Quiz
for (const f of await list(path.join(periodDir, "Quiz"))) {
  refuseIfStudentInfo(f);
  const full = path.join(periodDir, "Quiz", f);
  const ext = path.extname(f).toLowerCase();
  let args;
  if (ext === ".docx") {
    const pageImages = await docxImages(full);
    if (!pageImages.length) {
      console.error(`  quiz: ${f} has no images inside. Save the quiz as a PDF and run again.`);
      continue;
    }
    args = { pageImages };
  } else if (TYPES[ext]) {
    args = { storageId: await store(full, TYPES[ext]) };
  } else continue;
  toRead.push(await client.mutation("planning:addUpload", { token, kind: "quiz", fileName: f, periodId, ...args }));
  console.log(`  quiz: ${f}`);
}

// Example week: handouts, exemplars, homework, and answers, by day
const year = Number(m[1]);
for (const [folder, docxKind, pdfKind] of [
  ["Student Handout", "example_handout", "example_exemplar"],
  ["Homework", "example_homework", "example_homework_answers"],
]) {
  const base = path.join(ROOT, "Templates", folder);
  for (const day of await list(base)) {
    const md = day.match(/^(\d{1,2})[:_-](\d{1,2})$/);
    if (!md) continue;
    const exampleDate = `${year}-${md[1].padStart(2, "0")}-${md[2].padStart(2, "0")}`;
    for (const f of await list(path.join(base, day))) {
      refuseIfStudentInfo(f);
      const full = path.join(base, day, f);
      const ext = path.extname(f).toLowerCase();
      if (ext === ".docx") {
        await client.mutation("planning:addUpload", { token, kind: docxKind, fileName: f, text: docxText(full), periodId, exampleDate });
      } else if (ext === ".pdf") {
        const storageId = await store(full, "application/pdf");
        await client.mutation("planning:addUpload", { token, kind: pdfKind, fileName: f, storageId, periodId, exampleDate });
      } else continue;
      console.log(`  example ${exampleDate}: ${f}`);
    }
  }
}

for (const uploadId of toRead) await client.mutation("planning:readUpload", { token, uploadId });
console.log(`\nThe AI is reading ${toRead.length} file(s). Open the Planning page to confirm what it found.`);
