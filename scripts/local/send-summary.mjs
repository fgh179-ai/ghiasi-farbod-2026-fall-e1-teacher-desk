#!/usr/bin/env node
// Sends ONLY the counts in Extracted/platform-summary.json to Teacher Desk:
// how many students per section, and how many need each kind of IEP
// accommodation. It shows you everything it will send, and refuses anything
// that looks like a name or a phone number.
//
//   node scripts/local/send-summary.mjs

import { ConvexHttpClient } from "convex/browser";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PRIVATE = process.env.PRIVATE_DIR ?? path.resolve(HERE, "../../../Private Student Info (local only).nosync");
const s = JSON.parse(await readFile(path.join(PRIVATE, "Extracted", "platform-summary.json"), "utf8"));
const toList = (o) => Object.entries(o ?? {}).map(([section, count]) => ({ section: String(section), count: Number(count) }));
const payload = {
  students: Number(s.students),
  studentsBySection: toList(s.studentsBySection),
  studentsWithIep: Number(s.studentsWithIep),
  accommodations: (s.accommodations ?? []).map((a) => ({ type: String(a.type), total: Number(a.total), bySection: toList(a.bySection) })),
  madeAt: String(s.madeAt),
  // Anonymous versions of the handout: a letter, the support types, and a count
  profiles: (s.profiles ?? []).map((p) => ({ label: String(p.label), accommodations: (p.accommodations ?? []).map(String), students: Number(p.students) })),
};
const text = JSON.stringify(payload);
if (/\d{3}[\s.)-]*\d{3}[\s.-]*\d{4}/.test(text) || payload.studentsBySection.some((x) => !/^(\d{1,2}|unknown)$/.test(x.section))) {
  console.error("This doesn't look like counts only, so nothing was sent.");
  process.exit(1);
}
console.log("This is everything that will be sent:");
console.log(`  ${payload.students} students: ${payload.studentsBySection.map((x) => `section ${x.section}: ${x.count}`).join(", ")}`);
console.log(`  ${payload.studentsWithIep} with an IEP. Accommodations: ${payload.accommodations.map((a) => `${a.type} ×${a.total}`).join(", ") || "none"}`);
for (const p of payload.profiles) console.log(`  Version ${p.label}: ${p.students} student(s) · ${p.accommodations.join(", ")}`);
if (payload.profiles.some((p) => !/^[A-Z]$/.test(p.label))) {
  console.error("A version label isn't a single letter, so nothing was sent.");
  process.exit(1);
}
let code = process.env.TEACHER_CODE;
const rl = createInterface({ input: process.stdin, output: process.stdout });
if ((await rl.question("Send these counts? (yes/no) ")).trim().toLowerCase() !== "yes") {
  console.log("Nothing was sent.");
  process.exit(0);
}
if (!code) code = await rl.question("Teacher code: ");
rl.close();
const client = new ConvexHttpClient(process.env.CONVEX_URL ?? "https://first-dalmatian-216.convex.cloud");
const signIn = await client.mutation("auth:signIn", { as: "teacher", code });
if (!signIn.ok) {
  console.error(signIn.message);
  process.exit(1);
}
await client.mutation("planning:saveClassSummary", { token: signIn.token, ...payload });
console.log("Sent. On the Planning page, click Make the PDFs again: each exemplar gets an IEP supports part, and each day gets a student handout for every version.");
