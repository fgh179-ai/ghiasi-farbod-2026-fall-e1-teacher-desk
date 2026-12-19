import { v, ConvexError } from "convex/values";
import { mutation, query, QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import { Doc, Id } from "./_generated/dataModel";
import { requireParent, requireStudent } from "./auth";
import { startJob } from "./jobs";
import { checkByRule } from "./check";
import { currentWeek } from "./teacher";
import { byLesson, chantForWeek, opWordsForWeek, whereLabel } from "./planning";
import { Chant, operationWordsIn, OpWords, rolesOf, studentScaffold, walkFor, workFor } from "./mathLayout";

// Families and students see only approved questions and resources from a
// published week. Nothing the AI made reaches them before Farbod reviews it,
// except a practice question a student asks for, which is labeled as unchecked.

async function approvedResources(ctx: QueryCtx, questionId: Id<"questions">) {
  const rs = await ctx.db
    .query("resources")
    .withIndex("by_question", (r) => r.eq("questionId", questionId))
    .collect();
  return rs
    .filter((r) => r.status === "approved" && r.linkCheck !== "broken")
    .map((r) => ({ title: r.title, url: r.url, foundBy: r.foundBy }));
}

// Families and students see the newest week Mr. Farbod has shown them. A new
// week being drafted stays hidden, and last week stays visible, until he shows it.
// When he brings an older week back from Records, they see that week again (if it
// was shown to them before), exactly as it was, until he goes back to the newest.
async function publishedWeek(ctx: QueryCtx) {
  const weeks = (await ctx.db.query("weeks").collect()).sort((a, b) => b.startDate.localeCompare(a.startDate));
  const profile = await ctx.db.query("teacherProfile").first();
  const back = profile?.openPeriodId ? await ctx.db.get(profile.openPeriodId) : null;
  const brought = back && weeks.find((w) => w.startDate === back.startDate && w.status === "published");
  return brought ?? weeks.find((w) => w.status === "published") ?? null;
}

async function packet(ctx: QueryCtx, week: Doc<"weeks">) {
  const rows = await ctx.db
    .query("questions")
    .withIndex("by_week_status", (q) => q.eq("weekId", week._id).eq("status", "approved"))
    .collect();
  return rows.filter((q) => !q.createdFor).sort(byLesson);
}

// What a family or student page shows for one approved question: the same
// day label, choices, and (for families) the steps and stacked work as the
// card Mr. Farbod approved on This week.
function shown(q: Doc<"questions">, chant: Chant, words: OpWords) {
  const prompt = q.prompt.split(/\n○ /)[0];
  const steps = q.steps ?? (q.reasoning ? q.reasoning.split("\n").filter(Boolean) : []);
  const opWords = operationWordsIn(prompt, workFor(steps, prompt, chant, q.answer), words);
  return { prompt, choices: q.choices ?? [], steps, roles: rolesOf(steps, chant), opWords, where: whereLabel(q), date: q.date ?? null };
}

// Families see the standard as written (and its Spanish translation);
// students see the kid-friendly sentence.
async function officialStandard(ctx: QueryCtx, week: Doc<"weeks">) {
  const period = await ctx.db.query("planningPeriods").withIndex("by_start", (q) => q.eq("startDate", week.startDate)).first();
  return { en: period?.standardText ?? week.standardEn, es: period?.standardTextEs ?? period?.standardText ?? week.standardEs };
}

async function weekCounts(ctx: QueryCtx, week: Doc<"weeks">) {
  const all = (await ctx.db.query("questions").withIndex("by_week", (q) => q.eq("weekId", week._id)).collect()).filter((q) => !q.createdFor);
  return { approved: all.filter((q) => q.status === "approved").length, proposed: all.length };
}

// ---------- Parent ----------

export const myChildren = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    const { family } = await requireParent(ctx, token);
    const students = await ctx.db
      .query("students")
      .withIndex("by_family", (s) => s.eq("familyId", family._id))
      .collect();
    return {
      familyName: family.displayName,
      preferredLanguage: family.preferredLanguage,
      children: students.map((s) => ({ _id: s._id, displayName: s.displayName })),
    };
  },
});

export const childWeek = query({
  args: { token: v.string(), studentId: v.id("students") },
  handler: async (ctx, { token, studentId }) => {
    const { family } = await requireParent(ctx, token);
    const student = await ctx.db.get(studentId);
    if (!student || student.familyId !== family._id) throw new ConvexError("That child isn't on this account.");
    const week = await publishedWeek(ctx);
    if (!week) return { week: null, studentName: student.displayName };
    const message = await ctx.db
      .query("familyMessages")
      .withIndex("by_student_week", (m) => m.eq("studentId", studentId).eq("weekId", week._id))
      .order("desc")
      .collect();
    const sent = message.find((m) => m.status === "approved" || m.status === "copied");
    const questions = await packet(ctx, week);
    const chant = await chantForWeek(ctx, week._id);
    const words = await opWordsForWeek(ctx, week._id);
    return {
      studentName: student.displayName,
      counts: await weekCounts(ctx, week),
      week: {
        weekNumber: week.weekNumber,
        startDate: week.startDate,
        endDate: week.endDate,
        standardCode: week.standardCode,
        ...(await (async () => {
          const o = await officialStandard(ctx, week);
          return { standardEn: o.en, standardEs: o.es };
        })()),
      },
      message: sent ? { text: sent.finalText ?? "", language: sent.language } : null,
      questions: await Promise.all(
        questions.map(async (q) => {
          const attempts = await ctx.db
            .query("attempts")
            .withIndex("by_student_question", (a) => a.eq("studentId", studentId).eq("questionId", q._id))
            .collect();
          const last = attempts[attempts.length - 1];
          const v = shown(q, chant, words);
          return {
            _id: q._id,
            setting: q.setting,
            ...v,
            answer: q.answer.split(/\s*I know this because/i)[0].trim(),
            work: workFor(v.steps, v.prompt, chant, q.answer),
            // The worked animation, the same one Mr. Farbod approved on This week
            walk: walkFor(v.steps, v.prompt, chant, q.answer, q.units),
            reasoning: q.reasoning ?? null,
            resources: await approvedResources(ctx, q._id),
            childResult: last?.result ?? null,
          };
        }),
      ),
    };
  },
});

export const recordView = mutation({
  args: { token: v.string(), page: v.string() },
  returns: v.null(),
  handler: async (ctx, { token, page }) => {
    const { family } = await requireParent(ctx, token);
    const week = await publishedWeek(ctx);
    if (week) await ctx.db.insert("pageViews", { viewerId: family._id, role: "parent", weekId: week._id, page });
    return null;
  },
});

// ---------- Student ----------

export const myWeek = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    const { student } = await requireStudent(ctx, token);
    const week = await publishedWeek(ctx);
    if (!week) return { studentName: student.displayName, week: null, questions: [] };
    const base = await packet(ctx, week);
    const mine = (
      await ctx.db
        .query("questions")
        .withIndex("by_week", (q) => q.eq("weekId", week._id))
        .collect()
    ).filter((q) => q.createdFor === student._id && q.status !== "rejected");
    // Each extra practice question sits right after the question it was made from
    const all: typeof base = [];
    for (const q of base) all.push(q, ...mine.filter((m) => m.basedOnQuestionId === q._id).sort((a, b) => a._creationTime - b._creationTime));
    all.push(...mine.filter((m) => !base.some((b) => b._id === m.basedOnQuestionId)));
    const chant = await chantForWeek(ctx, week._id);
    const words = await opWordsForWeek(ctx, week._id);
    const period = await ctx.db.query("planningPeriods").withIndex("by_start", (q) => q.eq("startDate", week.startDate)).first();
    const weekVideos = period
      ? (await ctx.db.query("weekLinks").withIndex("by_period", (q) => q.eq("periodId", period._id)).collect()).filter((l) => l.kind === "video" && l.check !== "broken").map((l) => ({ title: l.title ?? "Video", url: l.url }))
      : [];
    // The operations in problems this student tried and hasn't gotten right yet
    const missedOps = new Set<string>();
    for (const q of all) {
      const tries = await ctx.db.query("attempts").withIndex("by_student_question", (a) => a.eq("studentId", student._id).eq("questionId", q._id)).collect();
      if (tries.length && !tries.some((t) => t.result === "correct")) {
        const v0 = shown(q, chant, words);
        for (const w of workFor(v0.steps, v0.prompt, chant, q.answer)) missedOps.add(w.kind === "division" ? "÷" : w.kind === "multiply" ? "×" : w.op);
      }
    }
    return {
      studentName: student.displayName,
      counts: await weekCounts(ctx, week),
      week: { weekNumber: week.weekNumber, standardCode: week.standardCode, standardEn: week.standardEn, standardEs: week.standardEs, standardKid: period?.standardKid ?? null },
      questions: await Promise.all(
        all.map(async (q) => {
          const attempts = await ctx.db
            .query("attempts")
            .withIndex("by_student_question", (a) => a.eq("studentId", student._id).eq("questionId", q._id))
            .collect();
          const last = attempts[attempts.length - 1];
          const v = shown(q, chant, words);
          return {
            _id: q._id,
            setting: q.setting,
            prompt: v.prompt,
            choices: v.choices,
            where: v.where,
            date: v.date,
            difficulty: q.difficulty,
            // A question the AI wrote just now for this student, not reviewed yet
            unchecked: q.source === "ai_generated" && q.status !== "approved",
            basedOnQuestionId: q.basedOnQuestionId ?? null,
            resources: await approvedResources(ctx, q._id),
            lastAnswer: last?.answerGiven ?? null,
            lastResult: last?.result ?? null,
            tries: attempts.length,
            // The teacher's thinking steps without the answer, and the boxes to fill
            scaffold: studentScaffold(v.steps, v.prompt, q.answer, chant),
            opWords: v.opWords,
            videos: rankVideos(
              weekVideos,
              workFor(v.steps, v.prompt, chant, q.answer).map((w) => (w.kind === "division" ? "÷" : w.kind === "multiply" ? "×" : w.op)),
              v.prompt.length > 60,
              missedOps,
            ),
          };
        }),
      ),
    };
  },
});

async function studentQuestion(ctx: QueryCtx, student: Doc<"students">, questionId: Id<"questions">) {
  const q = await ctx.db.get(questionId);
  const week = await publishedWeek(ctx);
  if (!q || !week || q.weekId !== week._id) throw new ConvexError("That question isn't in this week.");
  const visible = q.createdFor ? q.createdFor === student._id : q.status === "approved";
  if (!visible) throw new ConvexError("That question isn't in this week.");
  return q;
}

export const submitAnswer = mutation({
  args: { token: v.string(), questionId: v.id("questions"), answer: v.string() },
  returns: v.object({
    result: v.union(v.literal("correct"), v.literal("incorrect"), v.literal("unsure"), v.literal("checking")),
    jobId: v.optional(v.id("jobs")),
  }),
  handler: async (ctx, { token, questionId, answer }) => {
    const { student } = await requireStudent(ctx, token);
    const q = await studentQuestion(ctx, student, questionId);
    if (!answer.trim()) throw new ConvexError("Type an answer first.");
    const byRule = checkByRule(answer, q.answer);
    if (byRule) {
      await ctx.db.insert("attempts", {
        studentId: student._id,
        questionId,
        answerGiven: answer,
        checkedBy: "rule",
        result: byRule,
      });
      return { result: byRule };
    }
    // A written answer can't be compared by rule, so the AI checks it.
    const jobId = await startJob(ctx, { kind: "check_answer", requesterId: student._id, targetId: questionId });
    await ctx.scheduler.runAfter(0, internal.ai.checkWrittenAnswer, {
      jobId,
      studentId: student._id,
      questionId,
      answer,
    });
    return { result: "checking" as const, jobId };
  },
});

export const requestExplanation = mutation({
  args: { token: v.string(), questionId: v.id("questions"), answer: v.optional(v.string()) },
  returns: v.id("jobs"),
  handler: async (ctx, { token, questionId, answer }) => {
    const { student } = await requireStudent(ctx, token);
    await studentQuestion(ctx, student, questionId);
    const jobId = await startJob(ctx, { kind: "explain", requesterId: student._id, targetId: questionId });
    await ctx.scheduler.runAfter(0, internal.ai.explain, {
      jobId,
      studentId: student._id,
      questionId,
      answer: answer ?? "",
    });
    return jobId;
  },
});

export const requestAnotherQuestion = mutation({
  args: {
    token: v.string(),
    questionId: v.id("questions"),
    level: v.union(v.literal("easy"), v.literal("similar"), v.literal("hard")),
  },
  returns: v.id("jobs"),
  handler: async (ctx, { token, questionId, level }) => {
    const { student } = await requireStudent(ctx, token);
    await studentQuestion(ctx, student, questionId);
    const jobId = await startJob(ctx, {
      kind: "practice_questions",
      requesterId: student._id,
      targetId: questionId,
    });
    await ctx.scheduler.runAfter(0, internal.ai.generatePractice, {
      jobId,
      questionId,
      level,
      count: 1,
      forStudentId: student._id,
    });
    return jobId;
  },
});

// ---------- Videos for this student (Farbod, 2026-11-14) ----------
// The week's videos, ranked for each question by what this student is still
// working on. Counted from the student's tries, never guessed by AI: a video
// about the question's operation comes first, then one about an operation the
// student missed this week, then the rest.

const videoOp = (title: string) => (/subtract/i.test(title) ? "-" : /add/i.test(title) ? "+" : /divid/i.test(title) ? "÷" : /multipl/i.test(title) ? "×" : null);
const youtubeId = (url: string) => url.match(/(?:v=|youtu\.be\/|embed\/)([\w-]{11})/)?.[1] ?? null;
const OP_WORD: Record<string, string> = { "+": "adding", "-": "subtracting", "÷": "dividing", "×": "multiplying" };

export function rankVideos(
  videos: Array<{ title: string; url: string }>,
  questionOps: string[],
  wordProblem: boolean,
  missedOps: Set<string>,
) {
  return videos
    .map((v) => {
      const op = videoOp(v.title);
      const word = /word problem/i.test(v.title);
      let score = 0;
      let why = "For this week's skill";
      if (op && missedOps.has(op)) {
        score += 2;
        why = `You missed a problem about ${OP_WORD[op]} this week`;
      }
      if (op && questionOps.includes(op)) {
        score += 3;
        why = missedOps.has(op) ? `Shows ${OP_WORD[op]} decimals, like this question, which you're still working on` : `Shows ${OP_WORD[op]} decimals, like this question`;
      }
      if (word && wordProblem) {
        score += 1;
        if (score === 1) why = "Shows how to read a word problem like this one";
      }
      const id = youtubeId(v.url);
      return { title: v.title.replace(/\s*\(Khan Academy\)\s*$/, ""), url: v.url, thumb: id ? `https://img.youtube.com/vi/${id}/hqdefault.jpg` : null, why, score };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);
}
