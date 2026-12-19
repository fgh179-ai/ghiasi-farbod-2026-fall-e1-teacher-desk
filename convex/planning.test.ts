/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test, beforeEach } from "vitest";
import { api, internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

beforeEach(() => {
  process.env.TEACHER_CODE = "test-code";
  delete process.env.ANTHROPIC_API_KEY;
});

const item = (over: Partial<Record<string, unknown>> = {}) => ({
  prompt: "Add 2.1 + 3.23 + 3.109",
  choices: [],
  answer: "8.439",
  steps: ["GUESS 2 + 3 + 3 = 8", "STACK dot under dot", "ZERO 2.100 + 3.230 + 3.109", "SOLVE 8.439", "CHECK close to 8"],
  quizItemOrder: 1,
  difficulty: "on_level" as const,
  workLines: 5,
  ...over,
});

// The real week: Mon 11/9 to Fri 11/13 2026, Veterans Day on Wed 11/11, quiz Mon 11/16.
async function setup() {
  const t = convexTest(schema, modules);
  await t.mutation(internal.planning.seedInstructions, {});
  const s = await t.mutation(api.auth.signIn, { as: "teacher", code: "test-code" });
  if (!s.ok) throw new Error("sign-in failed");
  const token = s.token;
  const periodId = await t.mutation(api.planning.createPeriod, {
    token,
    title: "2026-11-09 to 2026-11-13 (quiz 11-16)",
    startDate: "2026-11-09",
    endDate: "2026-11-13",
    quizDate: "2026-11-16",
  });
  return { t, token, periodId };
}

async function addCalendar(t: any, token: string) {
  const uploadId = await t.mutation(api.planning.addUpload, { token, kind: "school_calendar", fileName: "calendar.pdf" });
  const aiOutputId = await t.run(async (ctx: any) =>
    ctx.db.insert("aiOutputs", {
      kind: "read_calendar", requestedBy: "teacher", requesterId: "teacher", inputRefs: [], promptVersion: "test",
      model: "test", output: "", outcome: "shown", latencyMs: 0, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0,
    }),
  );
  await t.mutation(internal.planning.saveCalendar, {
    uploadId,
    aiOutputId,
    firstDay: "2026-08-18",
    lastDay: "2027-06-10",
    events: [
      { date: "2026-11-11", endDate: "2026-11-11", kind: "day_off", label: "Veterans Day" },
      { date: "2026-11-23", endDate: "2026-11-27", kind: "day_off", label: "Fall Break" },
    ],
  });
  return { uploadId, aiOutputId };
}

test("planning stays locked until every setup step is done", async () => {
  const { t, token, periodId } = await setup();
  await expect(t.mutation(api.planning.draftDays, { token, periodId })).rejects.toThrow(/Upload the solved i-Ready teacher edition and the quiz PDF first/);
  const o = await t.query(api.planning.overview, { token, periodId });
  expect(o.planningUnlocked).toBe(false);
  expect(o.checklist!.filter((c: any) => !c.done).length).toBeGreaterThan(3);
  expect(o.reminders[0]).toMatch(/Upload this school year's calendar/);
});

test("the saved calendar skips Veterans Day, and unconfirmed days keep planning locked", async () => {
  const { t, token, periodId } = await setup();
  await addCalendar(t, token);
  let o = await t.query(api.planning.overview, { token, periodId });
  expect(o.checklist![0].done).toBe(false); // the AI's days off aren't confirmed yet
  await t.mutation(api.planning.confirmAllCalendarDays, { token });
  o = await t.query(api.planning.overview, { token, periodId });
  expect(o.checklist![0].done).toBe(true);
  expect(o.days!.map((d: any) => d.date)).toEqual(["2026-11-09", "2026-11-10", "2026-11-12", "2026-11-13"]);
  expect(o.offDays).toEqual([{ date: "2026-11-11", weekday: "Wed", label: "Veterans Day" }]);
});

test("a quiz date on a day off is not accepted", async () => {
  const { t, token, periodId } = await setup();
  await addCalendar(t, token);
  await t.mutation(api.planning.confirmAllCalendarDays, { token });
  await t.mutation(api.planning.updatePeriod, { token, periodId, quizDate: "2026-11-23" });
  const o = await t.query(api.planning.overview, { token, periodId });
  const quiz = o.checklist!.find((c: any) => c.label.startsWith("Quiz date"))!;
  expect(quiz.done).toBe(false);
  expect(quiz.detail).toMatch(/isn't a school day/);
});

test("rule checks catch i-Ready minutes, 'yesterday' after a day off, missing IXL codes, and skipped steps", async () => {
  const { t, token, periodId } = await setup();
  const { aiOutputId } = await addCalendar(t, token);
  await t.mutation(api.planning.confirmAllCalendarDays, { token });
  await t.run(async (ctx: any) => ctx.db.patch(periodId, { thinkingSteps: ["GUESS it", "STACK it", "ZERO it", "SOLVE it", "CHECK it"] }));
  const planId = await t.mutation(internal.planning.saveDay, {
    periodId,
    date: "2026-11-12",
    lessonDay: 3,
    aiOutputId,
    instructionVersions: [],
    title: "Subtracting Decimals",
    swbat: "SWBAT subtract decimals",
    kidObjectives: ["I can subtract decimals"],
    todaysFocus: "ZERO it",
    doNow: [item({ prompt: "Yesterday's skill: 2.75 + 0.6", quizItemOrder: 0 })],
    iDo: [item()],
    weDo: [item({ steps: ["SOLVE 8.439"] })],
    turnAndTalk: "With decimals we line up the ____.",
    youDo: [item({ workLines: 1 })],
    exitTicket: [item()],
    earlyFinishers: [],
    homework: [item({ prompt: "i-Ready: 15 minutes every day. Then solve 4 - 1.35" })],
    homeworkDue: "2026-11-13",
  });
  const d = await t.query(api.planning.dayPlan, { token, planId });
  const text = d!.checks.join("\n");
  expect(text).toMatch(/i-Ready minutes/);
  expect(text).toMatch(/yesterday/);
  expect(text).toMatch(/IXL code/);
  expect(text).toMatch(/weDo 1: the exemplar skips steps/);
  expect(text).toMatch(/youDo 1: not enough work space/);
  await expect(t.mutation(api.planning.reviewDay, { token, planId, decision: "approved" })).rejects.toThrow(/Fix these/);

  await t.mutation(api.planning.setIxlTonight, { token, planId, codes: ["dr9"] });
  const after = await t.query(api.planning.dayPlan, { token, planId });
  expect(after!.plan.ixlTonight).toEqual(["DR9"]);
  expect(after!.period.ixlWeekCodes).toEqual(["DR9"]);
});

test("coverage counts practice for each quiz question type before the quiz", async () => {
  const { t, token, periodId } = await setup();
  const { aiOutputId } = await addCalendar(t, token);
  await t.run(async (ctx: any) => {
    for (const [order, skill] of [[1, "Add three decimals"], [2, "Total vs. goal"]] as const)
      await ctx.db.insert("quizItemTypes", { periodId, order, skill, format: "chart", description: "", vocabulary: [], confirmed: true });
  });
  await t.mutation(internal.planning.saveDay, {
    periodId, date: "2026-11-09", lessonDay: 1, aiOutputId, instructionVersions: [], title: "Day 1", swbat: "", kidObjectives: [],
    todaysFocus: "", doNow: [], iDo: [item()], weDo: [item()], turnAndTalk: "", youDo: [item({ quizItemOrder: 2 })],
    exitTicket: [], earlyFinishers: [], homework: [],
  });
  const o = await t.query(api.planning.overview, { token, periodId });
  expect(o.coverage).toEqual([
    { order: 1, skill: "Add three decimals", count: 2, enough: true },
    { order: 2, skill: "Total vs. goal", count: 1, enough: false },
  ]);
});

test("a planning AI request without an API key fails honestly and the file is marked unread", async () => {
  const { t, token } = await setup();
  const storageId = await t.run(async (ctx: any) => ctx.storage.store(new Blob(["%PDF-1.4"], { type: "application/pdf" })));
  const uploadId = await t.mutation(api.planning.addUpload, { token, kind: "school_calendar", fileName: "calendar.pdf", storageId });
  await t.mutation(api.planning.readUpload, { token, uploadId });
  await t.finishAllScheduledFunctions(() => {});
  const u = await t.run(async (ctx: any) => ctx.db.get(uploadId));
  expect(u.readStatus).toBe("couldnt_read");
  expect(u.readMessage).toMatch(/ANTHROPIC_API_KEY/);
});

test("the class summary takes counts only, and refuses anything else", async () => {
  const { t, token } = await setup();
  await t.mutation(api.planning.saveClassSummary, {
    token,
    students: 25,
    studentsBySection: [{ section: "2", count: 25 }],
    studentsWithIep: 3,
    accommodations: [{ type: "read aloud", total: 2, bySection: [{ section: "2", count: 2 }] }],
    madeAt: "2026-11-11T00:00:00Z",
  });
  expect((await t.query(api.planning.classSummary, { token }))?.students).toBe(25);
  await expect(
    t.mutation(api.planning.saveClassSummary, {
      token, students: 1, studentsBySection: [{ section: "Zorbi Testerson", count: 1 }], studentsWithIep: 0, accommodations: [], madeAt: "x",
    }),
  ).rejects.toThrow(/Only section numbers/);
  await expect(
    t.mutation(api.planning.saveClassSummary, {
      token, students: 1, studentsBySection: [{ section: "2", count: 1 }], studentsWithIep: 1, accommodations: [{ type: "Zorbi needs a calculator", total: 1, bySection: [] }], madeAt: "x",
    }),
  ).rejects.toThrow(/Only section numbers/);
});
