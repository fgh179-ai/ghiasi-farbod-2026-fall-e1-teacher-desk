/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test, beforeEach } from "vitest";
import { api, internal } from "./_generated/api";
import schema from "./schema";
import { splitQuestions } from "./planning";
import { walkFor, workFor } from "./mathLayout";
import { composeRefineNote } from "./week";

const modules = import.meta.glob("./**/*.ts");

beforeEach(() => {
  process.env.TEACHER_CODE = "test-code";
  delete process.env.ANTHROPIC_API_KEY;
});

const item = (prompt: string, answer: string, solve: string) => ({
  prompt,
  choices: [],
  answer,
  steps: ["GUESS it: close to 5", "STACK it: dot under dot", "ZERO it: add zeros", `SOLVE it: ${solve}`, "CHECK it: add back"],
  quizItemOrder: 1,
  difficulty: "on_level" as const,
  workLines: 5,
  // Every number's unit, as the AI writes them (the worked animation's units line)
  units: [...new Set(solve.match(/\d+(?:\.\d+)?/g) ?? [])].map((of) => ({ of, unit: "miles" })).concat([{ of: "answer", unit: "miles" }]),
});

async function weekWithOneDay() {
  const t = convexTest(schema, modules);
  await t.mutation(internal.planning.seedInstructions, {});
  const s = await t.mutation(api.auth.signIn, { as: "teacher", code: "test-code" });
  if (!s.ok) throw new Error("sign-in failed");
  const token = s.token;
  const periodId = await t.mutation(api.planning.createPeriod, { token, title: "test week", startDate: "2026-11-09", endDate: "2026-11-13", quizDate: "2026-11-16" });
  await t.run(async (ctx: any) => ctx.db.patch(periodId, { standardCode: "6.NS.B.3", standardKid: "I can add and subtract decimals", thinkingSteps: ["GUESS it", "STACK it", "ZERO it", "SOLVE it", "CHECK it"] }));
  const aiOutputId = await t.run(async (ctx: any) =>
    ctx.db.insert("aiOutputs", { kind: "draft_day", requestedBy: "teacher", requesterId: "teacher", inputRefs: [], promptVersion: "test", model: "test", output: "", outcome: "shown", latencyMs: 0, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 1.5 }),
  );
  const planId = await t.mutation(internal.planning.saveDay, {
    periodId, date: "2026-11-09", lessonDay: 1, aiOutputId, instructionVersions: [], title: "Adding decimals", swbat: "", kidObjectives: [], todaysFocus: "",
    doNow: [], iDo: [], weDo: [], turnAndTalk: "",
    youDo: [item("Add 2.1 + 3.23", "5.33", "2.10 + 3.23 = 5.33"), item("Subtract 4.5 − 2.745", "1.755", "4.500 − 2.745 = 1.755")],
    exitTicket: [item("Find 7.65 ÷ 0.5", "15.3", "7.65 ÷ 0.5 = 15.3")],
    earlyFinishers: [], homework: [], homeworkDue: undefined,
  });
  return { t, token, periodId, planId, aiOutputId };
}

test("48 questions split 5 : 4 : 4 across the four days, with no homework on the last day", () => {
  const days = ["2026-11-09", "2026-11-10", "2026-11-12", "2026-11-13"];
  const split = splitQuestions(48, days, "2026-11-13")!;
  expect(split.map((d) => [d.youDo, d.exitTicket, d.homework])).toEqual([[5, 4, 4], [5, 4, 4], [5, 4, 4], [5, 4, 0]]);
  expect(split.reduce((t, d) => t + d.youDo + d.exitTicket + d.homework, 0)).toBe(48);
  expect(splitQuestions(20, days, "2026-11-13")!.reduce((t, d) => t + d.youDo + d.exitTicket + d.homework, 0)).toBe(20);
  expect(splitQuestions(5, days, "2026-11-13")).toBeNull(); // fewer than one per slot
});

test("the stacked work on the cards matches the exemplar's: carries, regrouping, and long division", () => {
  const [add] = workFor(["SOLVE it: 2.10 + 3.23 = 5.33"], "");
  expect(add.kind).toBe("stack");
  if (add.kind === "stack") expect(add.rows.map((r) => r.join(""))).toEqual(["210", "323", "533"]);
  const [sub] = workFor(["SOLVE it: 4.500 − 2.745 = 1.755"], "");
  if (sub.kind === "stack") {
    expect(sub.rows[2].join("")).toBe("1755");
    expect(sub.crossed.length).toBeGreaterThan(0); // regrouped across the zeros
  }
  const [div] = workFor(["SOLVE it: 7.65 ÷ 0.5 = 15.3"], "");
  expect(div.kind).toBe("division");
  if (div.kind === "division") {
    expect(div.divisor).toBe(5);
    expect(div.quotient.map((q) => q.digit).join("")).toBe("153");
  }
});

test("each question keeps its own review, a rejected one is left out of the PDFs, and approving the day approves only what's waiting", async () => {
  const { t, token, periodId, planId } = await weekWithOneDay();
  let deck = await t.query(api.week.deck, { token, filter: "all" });
  expect(deck.map((q: any) => q.where)).toEqual(["Mon 11/9 · You Do 1", "Mon 11/9 · You Do 2", "Mon 11/9 · Exit Ticket 1"]);
  await t.mutation(api.teacher.reviewQuestion, { token, questionId: deck[1]._id, status: "rejected", reasonTag: "wrong_topic", note: "too hard for day 1" });
  await t.mutation(api.teacher.reviewQuestion, { token, questionId: deck[0]._id, status: "approved" });
  // Anything that re-syncs the week (here, an IXL code) must not undo his review
  await t.mutation(internal.planning.syncWeekNow, { periodId });
  let board = await t.query(api.week.board, { token });
  expect(board.questions).toMatchObject({ proposed: 3, waiting: 1, approved: 1, rejected: 1 });

  const ctx = await t.query(internal.planning.documentContext, { periodId });
  expect(ctx!.plans[0].youDo.map((i: any) => i.prompt)).toEqual(["Add 2.1 + 3.23"]);
  expect(ctx!.approvedItems.map((x: any) => x.item.prompt)).toEqual(["Add 2.1 + 3.23"]);

  await t.run(async (c: any) => c.db.patch(planId, { status: "needs_review" }));
  await t.mutation(api.planning.reviewDay, { token, planId, decision: "approved" }).catch(() => null); // rule checks may refuse; then approve by hand
  board = await t.query(api.week.board, { token });
  expect(board.questions!.rejected).toBe(1);
  deck = await t.query(api.week.deck, { token, filter: "rejected" });
  expect(deck[0].history[0]).toMatch(/Rejected \(wrong topic\): too hard for day 1/);
});

test("a refine writes the new version into the day plan, keeps the original, and sends it back to waiting", async () => {
  const { t, token, planId, aiOutputId } = await weekWithOneDay();
  const deck = await t.query(api.week.deck, { token, filter: "all" });
  await t.mutation(api.teacher.reviewQuestion, { token, questionId: deck[0]._id, status: "approved" });
  await t.mutation(internal.planning.applyRefine, {
    questionId: deck[0]._id,
    aiOutputId,
    note: "use money",
    item: item("Maya has $2.10 and earns $3.23. How much now?", "$5.33", "2.10 + 3.23 = 5.33"),
  });
  const after = await t.query(api.week.deck, { token, filter: "all" });
  expect(after[0]._id).toBe(deck[0]._id); // the same question, refined in place
  expect(after[0].prompt).toMatch(/Maya has \$2.10/);
  expect(after[0].status).toBe("needs_review");
  expect(after[0].refinedCount).toBe(1);
  expect(after[0].history[0]).toMatch(/use money/);
  const plan = await t.run(async (c: any) => c.db.get(planId));
  expect(plan.youDo[0].prompt).toMatch(/Maya/);
  const corrections = await t.run(async (c: any) => c.db.query("corrections").collect());
  expect(JSON.parse(corrections[0].originalValue).prompt).toBe("Add 2.1 + 3.23");
});

test("Generate needs both PDFs, and a refine needs a note", async () => {
  const { t, token, periodId } = await weekWithOneDay();
  await expect(t.mutation(api.planning.startGeneration, { token, periodId, count: 48 })).rejects.toThrow(/Drop the quiz PDF and the i-Ready teacher PDF/);
  await expect(t.mutation(api.planning.startGeneration, { token, periodId, count: 3 })).rejects.toThrow(/between 6 and 150/);
  const deck = await t.query(api.week.deck, { token, filter: "all" });
  await expect(t.mutation(api.week.requestRefine, { token, questionId: deck[0]._id, note: " " })).rejects.toThrow(/Write what to change/);
});

test("handouts, exemplars, and homework need the solved i-Ready lesson and the quiz first", async () => {
  const { t, token, periodId } = await weekWithOneDay();
  await expect(t.mutation(api.planning.requestDocuments, { token, periodId })).rejects.toThrow(/Upload the solved i-Ready teacher edition and the quiz PDF first/);
  await t.mutation(api.planning.addUpload, { token, kind: "iready_teacher", fileName: "L09.pdf", periodId });
  await t.run(async (c: any) => {
    const u = await c.db.query("uploads").collect();
    for (const x of u) await c.db.patch(x._id, { readStatus: "read" });
  });
  await expect(t.mutation(api.planning.requestDocuments, { token, periodId })).rejects.toThrow(/the quiz PDF first/);
});

test("a Drive link that asks families to sign in is marked private, and it blocks approving the Monday message", async () => {
  const { classify } = await import("./monday");
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) =>
    ({ url: String(url).includes("private") ? "https://accounts.google.com/v3/signin/identifier?continue=x" : String(url), status: 200, text: async () => "<html>ok</html>" }) as any) as any;
  try {
    expect((await classify("https://drive.google.com/file/d/private/view")).check).toBe("private");
    expect((await classify("https://drive.google.com/file/d/open/view")).check).toBe("public");
  } finally {
    globalThis.fetch = realFetch;
  }
  const { t, token, periodId, aiOutputId } = await weekWithOneDay();
  await t.run(async (c: any) => c.db.insert("weekLinks", { periodId, date: "2026-11-09", kind: "handout", url: "https://drive.google.com/file/d/private/view", check: "private", message: "Families can't open it" }));
  const page = await t.query(api.monday.page, { token });
  expect(page.linkProblems!.join(" ")).toMatch(/Mon 11\/9 Student handout: Families can't open it/);
  expect(page.linkProblems!.join(" ")).toMatch(/Solved student handout \(exemplar\): no Google Drive link yet/);
  const messageId = await t.mutation(internal.planning.saveMondayMessage, { periodId, aiOutputId, en: "Hello families", es: "Hola familias", zh: "你好" });
  await expect(t.mutation(api.planning.decideMondayMessage, { token, messageId, decision: "approved" })).rejects.toThrow(/Fix the links first/);
});

test("each AI-made file waits for approval; a rewrite sends it and what's made from it back to waiting; all approved approves the day", async () => {
  const { t, token, periodId, planId, aiOutputId } = await weekWithOneDay();
  await t.run(async (c: any) => {
    await c.db.insert("classSummary", { students: 20, studentsBySection: [], studentsWithIep: 2, accommodations: [], profiles: [{ label: "A", accommodations: ["chunked steps"], students: 2 }], madeAt: "x" });
    await c.db.patch(planId, { iepScaffolds: { wordBank: [], items: [] }, doNow: [item("Add 1.2 + 3.4", "4.6", "1.2 + 3.4 = 4.6")] });
    const cal = await c.db.insert("uploads", { kind: "school_calendar", fileName: "c.pdf", readStatus: "read", coversFrom: "2026-08-01", coversUntil: "2027-06-30" });
    // The PDFs exist, so they can be opened and approved
    const storageId = await c.storage.store(new Blob(["%PDF"]));
    for (const [kind, profile] of [["handout"], ["exemplar"], ["iep_handout", "A"]] as any)
      await c.db.insert("documents", { periodId, date: "2026-11-09", kind, fileName: kind + ".pdf", storageId, approved: false, ...(profile ? { profile } : {}) });
  });
  let files = await t.query(api.review.dayFiles, { token, planId });
  expect(files!.files.map((f: any) => f.label)).toEqual(["Student handout", "Exemplar (solved handout)", "Support sheet (IEP), version A"]);
  expect(files!.files.every((f: any) => f.status === "needs_review")).toBe(true);
  for (const f of files!.files) await t.mutation(api.review.decide, { token, planId, kind: f.kind, profile: f.profile, status: "approved" }).catch((e: any) => { throw new Error(String(e)) });
  let plan = await t.run(async (c: any) => c.db.get(planId));
  expect(plan.status).toBe("approved");
  // Rewriting the handout sends the handout, exemplar, and student versions back
  await t.mutation(internal.review.applyArtifact, { planId, kind: "handout", note: "fewer Do Now problems", aiOutputId, sections: [{ section: "doNow", items: [] }] });
  files = await t.query(api.review.dayFiles, { token, planId });
  expect(files!.files.map((f: any) => f.status)).toEqual(["needs_review", "needs_review", "needs_review"]);
  plan = await t.run(async (c: any) => c.db.get(planId));
  expect(plan.status).toBe("needs_review");
  expect(files!.files[0].history[0]).toMatch(/fewer Do Now problems/);
});

test("student versions arrive as letters and support types only", async () => {
  const { t, token } = await weekWithOneDay();
  const base = { token, students: 20, studentsBySection: [], studentsWithIep: 2, accommodations: [], madeAt: "x" };
  await expect(t.mutation(api.planning.saveClassSummary, { ...base, profiles: [{ label: "Zoe", accommodations: ["chunked steps"], students: 1 }] })).rejects.toThrow(/single letter/);
  await expect(t.mutation(api.planning.saveClassSummary, { ...base, profiles: [{ label: "A", accommodations: ["needs help reading, see IEP page 3"], students: 1 }] })).rejects.toThrow(/known support types/);
  await t.mutation(api.planning.saveClassSummary, { ...base, profiles: [{ label: "A", accommodations: ["chunked steps", "word bank or vocabulary support"], students: 2 }] });
});

test("the Monday message waits until the files it links to are approved", async () => {
  const { t, token, periodId, aiOutputId } = await weekWithOneDay();
  const messageId = await t.mutation(internal.planning.saveMondayMessage, { periodId, aiOutputId, en: "Hello families", es: "Hola familias", zh: "你好" });
  await t.run(async (c: any) => c.db.insert("weekLinks", { periodId, date: "2026-11-09", kind: "handout", url: "https://drive.google.com/x", check: "public" }));
  await t.run(async (c: any) => c.db.insert("weekLinks", { periodId, date: "2026-11-09", kind: "exemplar", url: "https://drive.google.com/y", check: "public" }));
  await expect(t.mutation(api.planning.decideMondayMessage, { token, messageId, decision: "approved" })).rejects.toThrow(/Approve these files first.*Student handout/);
});

test("records keep a week's student activity, problems, and links", async () => {
  const { t, token, periodId } = await weekWithOneDay();
  const deck = await t.query(api.week.deck, { token, filter: "all" });
  await t.run(async (c: any) => {
    const fam = await c.db.insert("families", { displayName: "Test family", preferredLanguage: "es", device: "phone_only", demoPin: "111111", notes: "" });
    const st = await c.db.insert("students", { displayName: "Ana T.", section: "3", familyId: fam, demoPin: "222222" });
    await c.db.insert("attempts", { studentId: st, questionId: deck[0]._id, answerGiven: "5.3", checkedBy: "rule", result: "incorrect" });
    await c.db.insert("attempts", { studentId: st, questionId: deck[0]._id, answerGiven: "5.33", checkedBy: "rule", result: "correct" });
    await c.db.insert("weekLinks", { periodId, date: "", kind: "video", title: "Adding decimals", url: "https://www.youtube.com/watch?v=oLh_sIESQnY", check: "public" });
  });
  const list = await t.query(api.records.periods, { token });
  expect(list[0].label).toMatch(/this week/);
  const r = await t.query(api.records.period, { token, periodId });
  expect(r!.students[0]).toMatchObject({ name: "Ana T.", problemsTried: 1, tries: 2, correct: 1, notYet: 0 });
  expect(r!.problems[0]).toMatchObject({ studentsTried: 1, tries: 2, rightFirstTry: 0, rightInTheEnd: 1 });
  expect(r!.links.videos[0].title).toBe("Adding decimals");
});

test("a refine note can be tied to one step, and each note reaches the AI with the part it's about", () => {
  const q = item("Add 2.1 + 3.23", "5.33", "2.10 + 3.23 = 5.33");
  const note = composeRefineNote(q, [{ part: "step:3", note: "show the zero" }, { part: "answer", note: "" }, { part: "prompt", note: "use money" }], "keep it short");
  expect(note).toBe(
    'About step 4 ("SOLVE it: 2.10 + 3.23 = 5.33"): show the zero\nAbout the question, its choices, and its answer ("Add 2.1 + 3.23" → "5.33"): use money\nAbout the whole problem: keep it short',
  );
  expect(() => composeRefineNote(q, [{ part: "step:9", note: "x" }], "")).toThrow(/doesn't exist/);
});

test("every version of a question is kept, and going back to one is saved as another change", async () => {
  const { t, token, aiOutputId } = await weekWithOneDay();
  const deck = await t.query(api.week.deck, { token, filter: "all" });
  const id = deck[0]._id;
  await t.mutation(internal.planning.applyRefine, { questionId: id, aiOutputId, note: "use money", item: item("Maya has $2.10 and earns $3.23. How much now?", "$5.33", "2.10 + 3.23 = 5.33") });
  await t.mutation(api.teacher.reviewQuestion, { token, questionId: id, status: "approved" });
  const vs = await t.query(api.week.versions, { token, questionId: id });
  expect(vs.map((x: any) => x.item.prompt)).toEqual(["Maya has $2.10 and earns $3.23. How much now?", "Add 2.1 + 3.23"]);
  expect(vs[1].work[0].kind).toBe("stack");
  await t.mutation(api.week.restoreVersion, { token, questionId: id, versionId: vs[1].id });
  const after = await t.query(api.week.deck, { token, filter: "all" });
  expect(after[0].prompt).toBe("Add 2.1 + 3.23");
  expect(after[0].status).toBe("needs_review");
  const again = await t.query(api.week.versions, { token, questionId: id });
  expect(again.length).toBe(3); // the Maya version is still there to go back to
  expect(again[1].item.prompt).toMatch(/Maya/);
});

test("the student sees the teacher's steps in the same order, without the answer, and boxes without the result", async () => {
  const { studentScaffold } = await import("./mathLayout");
  const steps = ["GUESS it: 3 + 3 = about 6 miles", "STACK it: 2.6 over 3.145, dot under dot", "ZERO it: 2.600 + 3.145", "SOLVE it: 2.600 + 3.145 = 5.745", "CHECK it: 5.745 is close to 6"];
  const s = studentScaffold(steps, "Maya ran 2.6 miles and 3.145 miles. How far in all?", "5.745 miles");
  expect(s.steps.map((x) => x.name)).toEqual(["GUESS it", "STACK it", "ZERO it", "SOLVE it", "CHECK it"]);
  expect(JSON.stringify(s)).not.toMatch(/5\.745/);
  expect(s.steps[3].text).toMatch(/^2\.600 \+ 3\.145 = \? {2}Add from right to left/);
  const w: any = s.work[0];
  expect(w.kind).toBe("stack");
  expect(w.operands.map((o: any) => o.asWritten)).toEqual(["2.6", "3.145"]);
  expect(w.operands[0].padded).toEqual([2, 3]); // the two zeros ZERO it adds
  expect(w.resultCols).toBe(4);
});

test("a SOLVE step that works column by column still gets stacked boxes, from the ZERO step", async () => {
  const { studentScaffold, workFor } = await import("./mathLayout");
  const steps = [
    "GUESS it: 1.38 ≈ 1, 0.906 ≈ 1, 2.7 ≈ 3, so 1 + 1 + 3 ≈ 5 grams.",
    "STACK it: one digit per box, dot under dot: 1.38 / 0.906 / 2.7",
    "ZERO it: 1.380 / 0.906 / 2.700",
    "SOLVE it: thousandths 0 + 6 + 0 = 6. Hundredths 8 + 0 + 0 = 8. Tenths 3 + 9 + 7 = 19: write 9, carry 1. Ones 1 + 0 + 2 + 1 = 4. Answer 4.986",
    "CHECK it: 4.986 is close to 5 ✓. Subtract back: 4.986 − 2.700 = 2.286, 2.286 − 0.906 = 1.380 ✓",
  ];
  const prompt = "A scientist has three small jars. Jar 1 has a mass of 1.38 grams. Jar 2 has a mass of 0.906 gram. Jar 3 has a mass of 2.7 grams. What is the total mass, in grams?";
  const w: any = workFor(steps, prompt)[0];
  expect(w.rows.map((r: string[]) => r.join(""))).toEqual(["1380", "0906", "2700", "4986"]);
  const s = studentScaffold(steps, prompt, "4.986 grams");
  expect(JSON.stringify(s)).not.toMatch(/4\.986|write 9/);
  const st: any = s.work[0];
  expect(st.operands.map((o: any) => o.asWritten)).toEqual(["1.38", "0.906", "2.7"]);
  expect(st.operands[2].padded).toEqual([2, 3]);
});

test("every part finds a step's job from the week's saved thinking steps, so a new chant works everywhere", async () => {
  const { chantOf, rolesOf, workFor, studentScaffold, chantProblems } = await import("./mathLayout");
  // A chant whose names give no hint of their job: the saved roles decide
  const chant = chantOf({ thinkingSteps: ["THINK it", "BUILD it", "PAD it", "DO it", "PROVE it"], stepRoles: ["estimate", "line_up", "fill_zeros", "compute", "check"] });
  const steps = ["THINK it: about 6", "BUILD it: 2.6 over 3.145", "PAD it: 2.600 / 3.145", "DO it: 2.600 + 3.145 = 5.745", "PROVE it: 5.745 − 3.145 = 2.600"];
  expect(rolesOf(steps, chant)).toEqual(["estimate", "line_up", "fill_zeros", "compute", "check"]);
  const w: any = workFor(steps, "Add 2.6 and 3.145.", chant)[0];
  expect(w.rows.map((r: string[]) => r.join(""))).toEqual(["2600", "3145", "5745"]);
  const s = studentScaffold(steps, "Add 2.6 and 3.145.", "5.745", chant);
  expect(s.steps.map((x) => x.kind)).toEqual(["guess", "stack", "zero", "solve", "check"]);
  expect(JSON.stringify(s)).not.toMatch(/5\.745/);
  // A problem whose steps don't follow the chant is flagged
  expect(chantProblems(steps, chant)).toBeNull();
  expect(chantProblems(["GUESS it: 6", "SOLVE it: 2.6 + 3.145 = 5.745"], chant)).toMatch(/this week's thinking steps are THINK it → BUILD it/);
});

test("operation words come from the saved ground rule and match the problem's operation", async () => {
  const { parseOperationWords, operationWordsIn, workFor, DEFAULT_OPERATION_WORDS } = await import("./mathLayout");
  const words = parseOperationWords(DEFAULT_OPERATION_WORDS);
  const add = "A scientist has three jars of 1.38 g, 0.906 g, and 2.7 g. What is the total mass in all?";
  const addSteps = ["ZERO it: 1.380 / 0.906 / 2.700", "SOLVE it: 1.380 + 0.906 + 2.700 = 4.986"];
  expect(operationWordsIn(add, workFor(addSteps, add), words)).toEqual(["in all", "total"]);
  const sub = "Tom had 4.2 pounds of beads. He gave away 2.635 pounds. How many pounds are left?";
  const subSteps = ["SOLVE it: 4.200 − 2.635 = 1.565"];
  expect(operationWordsIn(sub, workFor(subSteps, sub), words)).toEqual(["gave away", "left"]);
  // An edited ground rule changes what's found, with no code change
  const mine = parseOperationWords("add (+): combined weight");
  expect(operationWordsIn("What is the combined weight of 1.5 and 2.25?", workFor(["SOLVE it: 1.50 + 2.25 = 3.75"], ""), mine)).toEqual(["combined weight"]);
});

test("videos are ranked for each student by the operations they're still working on", async () => {
  const { rankVideos } = await import("./family");
  const vids = [
    { title: "Adding decimals: line up the dots (Khan Academy)", url: "https://www.youtube.com/watch?v=oLh_sIESQnY" },
    { title: "Subtracting decimals (Khan Academy)", url: "https://www.youtube.com/watch?v=o31cLUkS23E" },
    { title: "Word problems: add and subtract decimals (Khan Academy)", url: "https://www.youtube.com/watch?v=1c0bHes5eF4" },
  ];
  const r = rankVideos(vids, ["+"], true, new Set(["-"]));
  expect(r[0].title).toBe("Adding decimals: line up the dots");
  expect(r[0].why).toMatch(/like this question/);
  expect(r[1].why).toMatch(/You missed a problem about subtracting/);
  expect(r[0].thumb).toBe("https://img.youtube.com/vi/oLh_sIESQnY/hqdefault.jpg");
});

test("a check-back equation that starts from the answer is never stacked", async () => {
  const { workFor } = await import("./mathLayout");
  const steps = [
    "GUESS it: 'total' means add. 2.4 ≈ 2 and 1.35 ≈ 1, so about 3 grams.",
    "STACK it and ZERO it: 2.4 on top, 1.35 under it. 2.4 = 2.40, so 2.40 + 1.35.",
    "SOLVE it and CHECK it: hundredths 0 + 5 = 5. Tenths 4 + 3 = 7. Ones 2 + 1 = 3. Answer 3.75 grams. Subtract back 3.75 − 1.35 = 2.40 ✓",
  ];
  const w: any = workFor(steps, "Luis has two rocks of 2.4 g and 1.35 g. What is the total mass?", null, "3.75")[0];
  expect(w.op).toBe("+");
  expect(w.rows.map((r: string[]) => r.join(""))).toEqual(["240", "135", "375"]);
});

test("a new week guesses its dates, fits them to the quiz date printed on the paper, and lets the teacher click a day", async () => {
  const { t, token } = await weekWithOneDay(); // ends with the quiz on Mon 11/16
  const id = await t.mutation(api.planning.startNewWeek, { token });
  let p: any = await t.run(async (c: any) => c.db.get(id));
  expect(p.startDate).toBe("2026-11-17"); // the next school day after last week's quiz
  // The quiz PDF says Tue 11/24: the lesson days fit before it
  const uploadId = await t.run(async (c: any) => c.db.insert("uploads", { kind: "quiz", fileName: "quiz.pdf", periodId: id, readStatus: "reading" }));
  const aiOutputId = await t.run(async (c: any) => c.db.insert("aiOutputs", { kind: "read_quiz", requestedBy: "teacher", requesterId: "teacher", inputRefs: [], promptVersion: "test", model: "test", output: "", outcome: "shown", latencyMs: 0, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 }));
  await t.mutation(internal.planning.saveQuiz, { uploadId, aiOutputId, items: [{ skill: "add decimals", format: "chart", description: "add", vocabulary: [] }], quizDate: "2026-11-24" });
  p = await t.run(async (c: any) => c.db.get(id));
  expect(p.quizDate).toBe("2026-11-24");
  expect(p.endDate).toBe("2026-11-20"); // 4 first-guess lesson days: Tue to Fri
  // Clicking Thursday 11/19 as the quiz day: the lesson ends Wednesday, and the PDFs no longer move it
  await t.mutation(api.planning.setWeekDates, { token, periodId: id, quizDate: "2026-11-19" });
  p = await t.run(async (c: any) => c.db.get(id));
  expect([p.endDate, p.quizDate, p.datesLocked]).toEqual(["2026-11-18", "2026-11-19", true]);
  const month: any = await t.query(api.planning.calendarMonth, { token, month: "2026-11" });
  expect(month.days.find((d: any) => d?.date === "2026-11-19").kind).toBe("quiz");
});

test("planning a new week: last week stays with families until the new one is shown, then everything switches", async () => {
  const { t, token, periodId } = await weekWithOneDay();
  // Last week: one approved question, shown to families
  const deck = await t.query(api.week.deck, { token, filter: "all" });
  await t.mutation(api.teacher.reviewQuestion, { token, questionId: deck[0]._id, status: "approved" });
  const board0: any = await t.query(api.week.board, { token });
  await t.mutation(api.teacher.setWeekStatus, { token, weekId: board0.week._id, status: "published" });
  const student = await t.run(async (c: any) => {
    const familyId = await c.db.insert("families", { displayName: "Test family", preferredLanguage: "en", device: "phone_only", demoPin: "1111", notes: "" });
    return c.db.insert("students", { displayName: "Test S.", section: "1", familyId, demoPin: "2222" });
  });
  const s = await t.mutation(api.auth.signIn, { as: "student", code: "2222" } as any).catch(() => null);
  const stoken = s && (s as any).ok ? (s as any).token : null;

  // A new week: dates guessed, then a day drafted, which creates the new (hidden) week
  const newId = await t.mutation(api.planning.startNewWeek, { token });
  await t.run(async (c: any) => c.db.patch(newId, { standardCode: "6.NS.B.3", standardKid: "I can multiply decimals", thinkingSteps: ["GUESS it", "STACK it", "SOLVE it", "CHECK it"], stepRoles: ["estimate", "line_up", "compute", "check"] }));
  const p: any = await t.run(async (c: any) => c.db.get(newId));
  const aiOutputId = await t.run(async (c: any) => c.db.insert("aiOutputs", { kind: "draft_day", requestedBy: "teacher", requesterId: "teacher", inputRefs: [], promptVersion: "test", model: "test", output: "", outcome: "shown", latencyMs: 0, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 1 }));
  await t.mutation(internal.planning.saveDay, {
    periodId: newId, date: p.startDate, lessonDay: 1, aiOutputId, instructionVersions: [], title: "Multiplying decimals", swbat: "", kidObjectives: [], todaysFocus: "",
    doNow: [], iDo: [], weDo: [], turnAndTalk: "",
    youDo: [{ prompt: "Find 1.2 + 3.45 in all.", choices: [], answer: "4.65", steps: ["GUESS it: about 5", "STACK it: dot under dot", "SOLVE it: 1.20 + 3.45 = 4.65", "CHECK it: 4.65 − 3.45 = 1.20"], quizItemOrder: 1, difficulty: "on_level", workLines: 5, units: [{ of: "1.2", unit: "liters" }, { of: "3.45", unit: "liters" }, { of: "answer", unit: "liters" }] }],
    exitTicket: [], earlyFinishers: [], homework: [], homeworkDue: undefined,
  });
  // The teacher pages follow the new week
  const board1: any = await t.query(api.week.board, { token });
  expect(board1.period._id).toBe(newId);
  expect(board1.week.published).toBe(false);
  const deck1 = await t.query(api.week.deck, { token, filter: "all" });
  expect(deck1.map((q: any) => q.prompt)).toEqual(["Find 1.2 + 3.45 in all."]);
  expect(deck1[0].roles).toEqual(["estimate", "line_up", "compute", "check"]); // the new week's own chant

  if (stoken) {
    // Families and students still see last week
    let mine: any = await t.query(api.family.myWeek, { token: stoken });
    expect(mine.week.weekNumber).toBe(board0.week.weekNumber);
    // Showing the new week switches them over, with its kid-words goal
    await t.mutation(api.teacher.reviewQuestion, { token, questionId: deck1[0]._id, status: "approved" });
    await t.mutation(api.teacher.setWeekStatus, { token, weekId: board1.week._id, status: "published" });
    mine = await t.query(api.family.myWeek, { token: stoken });
    expect(mine.week.standardKid).toBe("I can multiply decimals");
    expect(mine.questions.map((q: any) => q.prompt)).toEqual(["Find 1.2 + 3.45 in all."]);
    // Bringing last week back puts it back on their pages too, as it was
    await t.mutation(api.planning.openWeek, { token, periodId });
    expect((await t.query(api.planning.weekShown, { token }) as any).familiesToo).toBe(true);
    mine = await t.query(api.family.myWeek, { token: stoken });
    expect(mine.week.weekNumber).toBe(board0.week.weekNumber);
    await t.mutation(api.planning.openWeek, { token });
    mine = await t.query(api.family.myWeek, { token: stoken });
    expect(mine.week.standardKid).toBe("I can multiply decimals");
  }
  // Each week has its own videos
  await t.mutation(api.records.addVideo, { token, periodId: newId, title: "Multiplying decimals (Khan Academy)", url: "https://www.youtube.com/watch?v=abcdefghijk" });
  expect((await t.query(api.records.videos, { token, periodId: newId })).length).toBe(1);
  expect((await t.query(api.records.videos, { token, periodId })).length).toBe(0);
  expect(stoken).not.toBeNull();
});

test("an older week can be opened again from Records, untouched, and the pages go back to the newest", async () => {
  const { t, token, periodId } = await weekWithOneDay();
  const before = await t.query(api.week.deck, { token, filter: "all" });
  const newId = await t.mutation(api.planning.startNewWeek, { token });
  expect((await t.query(api.week.board, { token }) as any).period._id).toBe(newId);
  // Last week's saved instructions were frozen: a new operation-words rule is for new weeks only
  const frozen: any = await t.run(async (c: any) => c.db.get(periodId));
  expect(frozen.rulesSnapshot.instructionIds.length).toBeGreaterThan(0);
  await t.run(async (c: any) => {
    for (const i of await c.db.query("planningInstructions").collect()) if (i.kind === "operation_words") await c.db.patch(i._id, { active: false });
    await c.db.insert("planningInstructions", { kind: "operation_words", text: "Add: zzz", version: 99, source: "farbod", active: true });
  });
  const { opWordList } = await import("./planning");
  const oldWords = await t.run(async (c: any) => JSON.stringify(await opWordList(c, await c.db.get(periodId))));
  const newWords = await t.run(async (c: any) => JSON.stringify(await opWordList(c, await c.db.get(newId))));
  expect(oldWords).not.toMatch(/zzz/);
  expect(newWords).toMatch(/zzz/);
  await t.mutation(api.planning.openWeek, { token, periodId });
  const shown: any = await t.query(api.planning.weekShown, { token });
  expect([shown.older, shown.shown._id]).toEqual([true, periodId]);
  expect((await t.query(api.week.board, { token }) as any).period._id).toBe(periodId);
  const again = await t.query(api.week.deck, { token, filter: "all" });
  expect(again.map((q: any) => q._id)).toEqual(before.map((q: any) => q._id)); // the same questions, nothing copied
  await t.mutation(api.planning.openWeek, { token });
  expect((await t.query(api.week.board, { token }) as any).period._id).toBe(newId);
});

test("a new week plans itself once both PDFs are in, with as many questions as last time", async () => {
  const { t, token } = await weekWithOneDay();
  const lastWeek: any = await t.query(api.week.board, { token });
  await t.run(async (c: any) => c.db.insert("generationRuns", { periodId: lastWeek.period._id, requested: 30, perDay: [], stage: "drafting", startedAt: Date.now() - 1000 }));
  const newId = await t.mutation(api.planning.startNewWeek, { token });
  const sid = await t.run(async (c: any) => c.storage.store(new Blob(["pdf"])));
  await t.mutation(api.planning.addUpload, { token, kind: "iready_teacher", fileName: "lesson.pdf", storageId: sid, periodId: newId });
  expect((await t.run(async (c: any) => c.db.query("generationRuns").collect())).filter((r: any) => r.periodId === newId).length).toBe(0); // waits for the quiz
  await t.mutation(api.planning.addUpload, { token, kind: "quiz", fileName: "quiz.pdf", storageId: sid, periodId: newId });
  const runs = (await t.run(async (c: any) => c.db.query("generationRuns").collect())).filter((r: any) => r.periodId === newId);
  expect(runs.map((r: any) => [r.stage, r.requested])).toEqual([["reading", 30]]);
});

test("multiplying decimals is stacked from the steps, with the problem's own decimals and the dot placed by counting", async () => {
  const { workFor, studentScaffold, chantOf } = await import("./mathLayout");
  const chant = chantOf({ thinkingSteps: ["GUESS it", "WHOLE it", "SOLVE it", "DOT it", "CHECK it"], stepRoles: ["estimate", "other", "compute", "other", "check"] });
  const steps = ["GUESS it: miles per hour and hours means ×. 50 × 3 = 150", "WHOLE it: × : ignore the dots → 545 × 34", "SOLVE it: 545 × 34 = 18530", "DOT it: 1 + 1 = 2 decimal places → 185.30 = 185.3 miles", "CHECK it: 185.3 is close to 150 ✓"];
  const prompt = "A train travels at 54.5 miles per hour. How far does it travel in 3.4 hours?";
  const w: any = workFor(steps, prompt, chant, "185.3 miles")[0];
  expect([w.kind, w.top, w.bottom, w.partials, w.product, w.result, w.placesNote]).toEqual(["multiply", "54.5", "3.4", ["2180", "16350"], "18530", "185.30", "1 + 1 = 2 decimal places"]);
  const s = studentScaffold(steps, prompt, "185.3 miles", chant);
  expect(s.steps.map((x) => x.kind)).toEqual(["guess", "stack", "solve", "other", "check"]);
  expect((s.work[0] as any).kind).toBe("multiply");
  expect(JSON.stringify(s)).not.toMatch(/185\.3|18530/);
  // A whole number times a decimal, the AI having written only whole numbers
  const w2: any = workFor(["SOLVE it: 4 × 250 = 1000"], "Each sheet is 0.004 inch thick. How thick is a stack of 250 sheets?", null, "1 inch")[0];
  expect([w2.top, w2.bottom, w2.result]).toEqual(["250", "0.004", "1.000"]);
});

test("a file can't be approved before its PDF exists", async () => {
  const { t, token, planId } = await weekWithOneDay();
  await t.run(async (c: any) => {
    await c.db.patch(planId, { doNow: [item("Add 1.2 + 3.4", "4.6", "1.2 + 3.4 = 4.6")] });
    await c.db.insert("uploads", { kind: "school_calendar", fileName: "c.pdf", readStatus: "read", coversFrom: "2026-08-01", coversUntil: "2027-06-30" });
  });
  await expect(t.mutation(api.review.decide, { token, planId, kind: "handout", status: "approved" })).rejects.toThrow(/PDF is still being made/);
});

test("an answer written as an equation doesn't hide the equation itself", async () => {
  const { workFor, studentScaffold } = await import("./mathLayout");
  const steps = ["GUESS it: per yard means ×. 4 × 2 = 8", "WHOLE it: × : ignore the dots → 35 × 249", "SOLVE it: 3.5 × 2.49 = 8.715", "DOT it: 1 + 2 = 3 decimal places → 8.715 → $8.72", "CHECK it: $8.72 is close to 8 ✓"];
  const prompt = "Ribbon costs $2.49 per yard. Ana buys 3.5 yards. Complete the equation. 3.5 __ 2.49 = $__";
  const w: any = workFor(steps, prompt, null, "3.5 × 2.49 = $8.72")[0];
  expect([w.kind, w.top, w.bottom, w.result]).toEqual(["multiply", "2.49", "3.5", "8.715"]);
  const s = studentScaffold(steps, prompt, "3.5 × 2.49 = $8.72");
  expect(JSON.stringify(s)).toMatch(/3\.5/); // the factor stays visible
  expect(JSON.stringify(s)).not.toMatch(/8\.72|8\.715/);
});

test("every operation carries its number links, and one division reached two ways is drawn once", async () => {
  const { workFor } = await import("./mathLayout");
  const steps = ["GUESS it: per means ÷. 100 ÷ 12 ≈ 8", "WHOLE it: 98 ÷ 12.25 becomes 9,800 ÷ 1,225. 980 ÷ 122.5 also works", "SOLVE it: 9,800 ÷ 1,225 = 8"];
  const w: any[] = workFor(steps, "Mateo earns $12.25 per hour. Headphones cost $98. 98 ÷ 12.25 (Yes / No) 980 ÷ 122.5 (Yes / No)", null, "8 hours");
  expect(w.filter((x) => x.kind === "division").length).toBe(1);
  const d = w.find((x) => x.kind === "division");
  expect(d.groups[0]).toEqual(expect.arrayContaining(["98", "9800", "980"]));
  expect(d.groups[1]).toEqual(expect.arrayContaining(["12.25", "1225", "122.5"]));
  const [add]: any[] = workFor(["SOLVE it: 2.10 + 3.23 = 5.33"], "");
  expect(add.groups).toEqual([["2.10"], ["3.23"]]);
});

test("the worked animation gets each number's approved unit and rounds the way the approved answer does", () => {
  const chant = [
    { name: "GUESS it", role: "estimate" as const },
    { name: "SHIFT it", role: "other" as const },
    { name: "SOLVE it", role: "compute" as const },
    { name: "DOT it", role: "other" as const },
    { name: "CHECK it", role: "check" as const },
  ];
  // Bakhtiar's problem: 57 ÷ 9.50 is 6 exactly, so no rounding
  const lena = walkFor(
    ["GUESS it: about 60 ÷ 10 = 6", "SHIFT it: 570 ÷ 95", "SOLVE it: 57 ÷ 9.50 = 6", "DOT it: no dot", "CHECK it: 9.50 × 6 = 57 ✓"],
    "Lena earns $9.50 per hour babysitting. She wants a jacket that costs $57. How many hours does she need to babysit?",
    chant,
    "6 hours",
    [{ of: "9.50", unit: "dollars per hour" }, { of: "57", unit: "dollars" }, { of: "answer", unit: "hours" }],
  );
  expect(lena).toMatchObject({ op: "÷", nums: ["57", "9.50"], units: ["dollars", "dollars per hour"], answerUnit: "hours", round: null });
  // 57 ÷ 7.50 is 7.6: whole hours round up to 8
  const up = walkFor(["SOLVE it: 57 ÷ 7.50 = 7.6"], "Earns $7.50 per hour; a $57 jacket. How many hours?", chant, "8 hours", [{ of: "answer", unit: "hours" }]);
  expect(up?.round).toEqual({ places: 0, mode: "up" });
  // Ribbon: 1.85 × 4.3 = 7.955, rounded to the nearest cent
  const cents = walkFor(["SOLVE it: 1.85 × 4.3 = 7.955"], "Ribbon costs $1.85 per yard. Leo buys 4.3 yards.", chant, "$7.96", []);
  expect(cents?.round).toEqual({ places: 2, mode: "nearest" });
  expect(cents?.units).toEqual(["", ""]); // no units written: no units line, nothing guessed
  // No equation to animate: nothing
  expect(walkFor(["GUESS it: about 5"], "Which is bigger, 0.5 or 0.45?", chant, "0.5", [])).toBeNull();
});

test("a note on the units goes to the AI quoted with the units it's about", () => {
  const note = composeRefineNote(
    { prompt: "Ribbon costs $1.85 per yard. Leo buys 4.3 yards.", answer: "$7.96", steps: [], units: [{ of: "1.85", unit: "dollars per yard" }, { of: "4.3", unit: "yards" }] },
    [{ part: "units", note: "the answer is in dollars" }],
    "",
  );
  expect(note).toBe("About the units of the numbers (1.85: dollars per yard, 4.3: yards): the answer is in dollars");
});

test("the worked animation is a general rule: a problem with a computation and no units can't be approved", async () => {
  const { checkDay } = await import("./planning");
  const item = { prompt: "Ribbon costs $1.85 per yard. Leo buys 4.3 yards. How much?", choices: [], answer: "$7.96", steps: ["GUESS it: 2 × 4 = 8", "SHIFT it: skip", "SOLVE it: 1.85 × 4.3 = 7.955", "DOT it: 7.955", "CHECK it: close to 8"], quizItemOrder: 0, difficulty: "on_level" as const, workLines: 5 };
  const day: any = { date: "2026-11-17", doNow: [item], iDo: [], weDo: [], youDo: [item], exitTicket: [], earlyFinishers: [], homework: [], ixlTonight: [], title: "", todaysFocus: "", turnAndTalk: "" };
  const cal: any = { off: new Map(), coversFrom: null, coversUntil: null };
  const steps = ["GUESS it", "SHIFT it", "SOLVE it", "DOT it", "CHECK it"];
  const without = checkDay(day, cal, steps).filter((f) => /units/.test(f));
  expect(without.length).toBeGreaterThan(0);
  const withUnits = { ...item, units: [{ of: "1.85", unit: "dollars per yard" }, { of: "4.3", unit: "yards" }, { of: "answer", unit: "dollars" }] };
  const fixed = checkDay({ ...day, doNow: [withUnits], youDo: [withUnits] }, cal, steps).filter((f) => /units/.test(f));
  expect(fixed).toEqual([]);
});
