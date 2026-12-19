#!/usr/bin/env node
// Weekend import: sends one week's worksheet PDFs (or photos) to Teacher Desk,
// where the AI lists every question for review on the Import review page.
//
//   node scripts/import-week.mjs <week number> <folder of worksheets>
//
// Example: node scripts/import-week.mjs 12 "../Worksheets/Week 12"
//
// Put only teaching materials in that folder. Student information belongs in a
// separate folder that this script never opens. Asks for the teacher code, or
// reads it from the TEACHER_CODE environment variable.

import { ConvexHttpClient } from "convex/browser";
import { readFile, readdir } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import path from "node:path";

const CONVEX_URL = process.env.CONVEX_URL ?? "https://first-dalmatian-216.convex.cloud";
const TYPES = { ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg" };
const STUDENT_WORDS = /roster|student|grades|powerschool|iready.?report|contacts/i;

const [weekArg, folder] = process.argv.slice(2);
const weekNumber = Number(weekArg);
if (!weekNumber || !folder) {
  console.error('Usage: node scripts/import-week.mjs <week number> "<folder of worksheets>"');
  process.exit(1);
}

const files = (await readdir(folder)).filter((f) => TYPES[path.extname(f).toLowerCase()]).sort();
const suspicious = files.filter((f) => STUDENT_WORDS.test(f));
if (suspicious.length) {
  console.error(`These file names look like student information, so nothing was sent:\n  ${suspicious.join("\n  ")}`);
  console.error("Move them out of the worksheet folder and run again.");
  process.exit(1);
}
if (!files.length) {
  console.error("No PDF, PNG, or JPG files in that folder.");
  process.exit(1);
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

console.log(`Week ${weekNumber}: sending ${files.length} file(s)…`);
const uploaded = [];
for (const name of files) {
  const url = await client.mutation("teacher:generateUploadUrl", { token });
  const body = await readFile(path.join(folder, name));
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": TYPES[path.extname(name).toLowerCase()] },
    body,
  });
  if (!res.ok) {
    console.error(`  ${name}: upload failed (${res.status})`);
    continue;
  }
  const { storageId } = await res.json();
  uploaded.push({ name, storageId });
  console.log(`  uploaded ${name}`);
}

const runId = await client.mutation("teacher:startImport", { token, weekNumber, files: uploaded });
process.stdout.write("Reading questions");
for (;;) {
  await new Promise((r) => setTimeout(r, 3000));
  const run = await client.query("teacher:importRun", { token, runId });
  if (run.pending === 0) {
    console.log(`\nDone. ${run.questionsFound} questions found, ${run.questionsFlagged} flagged as hard to read.`);
    for (const e of run.errors) console.log(`  Problem: ${e}`);
    console.log("Review them on the Import review page before anything goes home.");
    break;
  }
  process.stdout.write(".");
}
await client.mutation("auth:signOut", { token });
