/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test, beforeEach } from "vitest";
import { api, internal } from "./_generated/api";
import schema from "./schema";
import { checkByRule } from "./check";

const modules = import.meta.glob("./**/*.ts");

beforeEach(() => {
  process.env.TEACHER_CODE = "test-code";
  delete process.env.ANTHROPIC_API_KEY;
});

test("rule check treats equal forms as the same answer", () => {
  expect(checkByRule("1/2", "0.5")).toBe("correct");
  expect(checkByRule("2/4", "50%")).toBe("correct");
  expect(checkByRule("$2.50", "2.50")).toBe("correct");
  expect(checkByRule("2.5", "2.50")).toBe("correct");
  expect(checkByRule("60 miles", "60")).toBe("correct");
  expect(checkByRule("1 1/2", "1.5")).toBe("correct");
  expect(checkByRule("6:8", "3:4")).toBe("correct");
  expect(checkByRule("3 to 4", "3:4")).toBe("correct");
  expect(checkByRule("4:3", "3:4")).toBe("incorrect");
  expect(checkByRule("0.6", "60")).toBe("incorrect");
  expect(checkByRule("7", "7")).toBe("correct");
  expect(checkByRule("10 for $4.50", "10 for $4.50")).toBe("correct");
  // A written answer can't be compared by rule
  expect(checkByRule("because both are times 3", "Both parts are multiplied by 3")).toBe(null);
});

async function setup() {
  const t = convexTest(schema, modules);
  await t.mutation(internal.seed.run, {});
  const teacher = await t.mutation(api.auth.signIn, { as: "teacher", code: "test-code" });
  if (!teacher.ok) throw new Error("teacher sign-in failed");
  return { t, teacherToken: teacher.token };
}

test("wrong codes fail without signing in, and a correct PIN signs in", async () => {
  const { t } = await setup();
  const bad = await t.mutation(api.auth.signIn, { as: "teacher", code: "nope" });
  expect(bad.ok).toBe(false);
  const badPin = await t.mutation(api.auth.signIn, { as: "parent", code: "000000" });
  expect(badPin.ok).toBe(false);
  const family = await t.run(async (ctx) => await ctx.db.query("families").first());
  const good = await t.mutation(api.auth.signIn, { as: "parent", code: family!.demoPin });
  expect(good.ok).toBe(true);
});

test("open sign-in lets any code in as all three personas, and only while it is on", async () => {
  const { t } = await setup();
  process.env.OPEN_SIGN_IN = "1";
  try {
    for (const as of ["teacher", "parent", "student"] as const) {
      const r = await t.mutation(api.auth.signIn, { as, code: "anything" });
      expect(r.ok).toBe(true);
      if (r.ok) expect((await t.query(api.auth.whoAmI, { token: r.token }))?.role).toBe(as);
    }
  } finally {
    delete process.env.OPEN_SIGN_IN;
  }
  expect((await t.mutation(api.auth.signIn, { as: "parent", code: "anything" })).ok).toBe(false);
});

test("families and students only see approved questions", async () => {
  const { t } = await setup();
  const student = await t.run(async (ctx) => await ctx.db.query("students").first());
  const s = await t.mutation(api.auth.signIn, { as: "student", code: student!.demoPin });
  if (!s.ok) throw new Error();
  const week = await t.query(api.family.myWeek, { token: s.token });
  expect(week.questions.length).toBe(10); // 12 seeded, 2 still need review
  expect(week.questions.some((q) => q.prompt.includes("5 pencils"))).toBe(false);
});

test("a student answer is checked by rule and saved", async () => {
  const { t } = await setup();
  const student = await t.run(async (ctx) => await ctx.db.query("students").first());
  const s = await t.mutation(api.auth.signIn, { as: "student", code: student!.demoPin });
  if (!s.ok) throw new Error();
  const week = await t.query(api.family.myWeek, { token: s.token });
  const notebook = week.questions.find((q) => q.prompt.includes("notebooks"))!;
  expect((await t.mutation(api.family.submitAnswer, { token: s.token, questionId: notebook._id, answer: "$2.5" })).result).toBe("correct");
  expect((await t.mutation(api.family.submitAnswer, { token: s.token, questionId: notebook._id, answer: "2.40" })).result).toBe("incorrect");
  const after = await t.query(api.family.myWeek, { token: s.token });
  expect(after.questions.find((q) => q._id === notebook._id)!.tries).toBe(2);
});

test("a parent can't open another family's child", async () => {
  const { t } = await setup();
  const [a, b] = await t.run(async (ctx) => await ctx.db.query("families").take(2));
  const otherChild = await t.run(
    async (ctx) => await ctx.db.query("students").withIndex("by_family", (q) => q.eq("familyId", b._id)).first(),
  );
  const p = await t.mutation(api.auth.signIn, { as: "parent", code: a.demoPin });
  if (!p.ok) throw new Error();
  await expect(t.query(api.family.childWeek, { token: p.token, studentId: otherChild!._id })).rejects.toThrow();
});

test("teacher edits are kept as corrections, and unreadable questions can't be approved", async () => {
  const { t, teacherToken } = await setup();
  const review = await t.query(api.teacher.questions, { token: teacherToken, filter: "review" });
  const pencils = review.find((q) => q.prompt.includes("5 pencils"))!;
  await t.mutation(api.teacher.editQuestion, {
    token: teacherToken,
    questionId: pencils._id,
    answer: "3.00",
    reasonTag: "wrong_answer",
  });
  await t.mutation(api.teacher.reviewQuestion, { token: teacherToken, questionId: pencils._id, status: "approved" });
  const corrections = await t.run(async (ctx) => await ctx.db.query("corrections").collect());
  expect(corrections[0]).toMatchObject({ originalValue: "3.25", correctedValue: "3.00", reasonTag: "wrong_answer" });

  await t.run(async (ctx) => await ctx.db.patch(pencils._id, { unreadable: true, status: "needs_review" }));
  await expect(
    t.mutation(api.teacher.reviewQuestion, { token: teacherToken, questionId: pencils._id, status: "approved" }),
  ).rejects.toThrow(/couldn't be read/);
});

test("an AI request without an API key fails honestly and is recorded", async () => {
  const { t, teacherToken } = await setup();
  const [q] = await t.query(api.teacher.questions, { token: teacherToken, filter: "packet" });
  const jobId = await t.mutation(api.teacher.requestReasoning, { token: teacherToken, questionId: q._id });
  await t.finishAllScheduledFunctions(() => {});
  const job = await t.query(api.jobs.get, { token: teacherToken, jobId });
  expect(job!.status).toBe("failed");
  expect(job!.message).toMatch(/ANTHROPIC_API_KEY/);
  const outputs = await t.run(async (ctx) => await ctx.db.query("aiOutputs").collect());
  expect(outputs).toHaveLength(1);
  expect(outputs[0].outcome).toBe("failed");
});

test("a family message can't be copied before it's approved", async () => {
  const { t, teacherToken } = await setup();
  const student = await t.run(async (ctx) => await ctx.db.query("students").first());
  const messageId = await t.mutation(api.teacher.requestFamilyMessage, {
    token: teacherToken,
    studentId: student!._id,
    teacherNote: "Great work on unit rates. Practice the better-buy problems.",
  });
  await t.finishAllScheduledFunctions(() => {});
  await expect(
    t.mutation(api.teacher.decideMessage, { token: teacherToken, messageId, decision: "copied" }),
  ).rejects.toThrow(/Approve/);
});
