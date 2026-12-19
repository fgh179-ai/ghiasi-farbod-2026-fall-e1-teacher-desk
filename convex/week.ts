import { v, ConvexError } from "convex/values";
import { mutation, query, QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import { Doc, Id } from "./_generated/dataModel";
import { requireTeacher } from "./auth";
import { startJob } from "./jobs";
import { byLesson, chantForWeek, opWordList, latestPeriod, scheduleDocuments, planKey, runInProgress, setupState, syncWeek, whereLabel } from "./planning";
import { chantOf, operationWordsIn, rolesOf, walkFor, workFor } from "./mathLayout";
import { filesFor, isApproved, resetFiles, reviewsFor } from "./review";

// This week (Farbod's notes, 2026-11-11): one page to start the week and see
// where it stands. Drop the quiz and the i-Ready teacher PDF, type how many
// questions, press Generate, and watch them arrive while reviewing the first
// ones. Three rows say where things are: questions, messages, and the
// practice the AI made for students. Every count here is computed from the
// tables, never estimated by the AI.

async function weekFor(ctx: QueryCtx, period: Doc<"planningPeriods">) {
  return (await ctx.db.query("weeks").collect()).find((w) => w.startDate === period.startDate) ?? null;
}

async function uploadView(ctx: QueryCtx, periodId: Id<"planningPeriods">, kind: "iready_teacher" | "quiz") {
  const all = await ctx.db.query("uploads").withIndex("by_period", (q) => q.eq("periodId", periodId)).collect();
  const u = all.filter((x) => x.kind === kind).sort((a, b) => a._creationTime - b._creationTime).pop();
  if (!u) return null;
  return { fileName: u.fileName, readStatus: u.readStatus, readMessage: u.readMessage ?? null, url: u.storageId ? await ctx.storage.getUrl(u.storageId) : null };
}

async function averageCost(ctx: QueryCtx, kind: "draft_day" | "read_lesson" | "read_quiz") {
  const rows = (await ctx.db.query("aiOutputs").withIndex("by_kind", (q) => q.eq("kind", kind)).order("desc").take(12)).filter(
    (r) => r.outcome === "shown" && r.estimatedCostUsd > 0,
  );
  return rows.length ? rows.reduce((t, r) => t + r.estimatedCostUsd, 0) / rows.length : null;
}

export const board = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    await requireTeacher(ctx, token);
    const period = await latestPeriod(ctx);
    if (!period) return { period: null };
    const week = await weekFor(ctx, period);
    const questions = week ? await ctx.db.query("questions").withIndex("by_week", (q) => q.eq("weekId", week._id)).collect() : [];
    const packet = questions.filter((q) => !q.createdFor);
    const practice = questions.filter((q) => q.createdFor);
    const plans = await ctx.db.query("dayPlans").withIndex("by_period", (q) => q.eq("periodId", period._id)).collect();

    // Generate questions: the latest run and what each day is doing
    const run = await ctx.db.query("generationRuns").withIndex("by_period", (q) => q.eq("periodId", period._id)).order("desc").first();
    let generation = null;
    if (run) {
      const days = await Promise.all(
        run.perDay.map(async (d) => {
          const asked = d.youDo + d.exitTicket + d.homework;
          const job = await ctx.db.query("jobs").withIndex("by_target", (q) => q.eq("targetId", `${period._id}:${d.date}`)).order("desc").first();
          const mine = job && job._creationTime >= run.startedAt ? job : null;
          const plan = plans.find((p) => p.date === d.date && p.status !== "rejected" && p._creationTime >= run.startedAt);
          const ready = plan ? packet.filter((q) => q.planId === plan._id).length : 0;
          const state = plan ? "ready" : mine?.status === "running" ? "writing" : mine && mine.status !== "done" ? "failed" : "waiting";
          return {
            date: d.date,
            asked,
            written: plan ? asked : mine?.status === "running" ? Math.min(mine.progress ?? 0, asked) : 0,
            ready,
            state,
            message: state === "failed" ? (mine?.message ?? "This day didn't finish.") : null,
          };
        }),
      );
      generation = {
        stage: run.stage,
        message: run.message ?? null,
        requested: run.requested,
        startedAt: run.startedAt,
        running: await runInProgress(ctx, run),
        written: days.reduce((t, d) => t + d.written, 0),
        ready: days.reduce((t, d) => t + d.ready, 0),
        days,
      };
    }

    // What one more run would cost, from the average of earlier calls
    const s = await setupState(ctx, period);
    const toDraft = s.days.slice(0, period.pacing.length || s.days.length).filter((d) => !plans.some((p) => p.date === d && p.status === "approved")).length;
    const lesson = await uploadView(ctx, period._id, "iready_teacher");
    const quiz = await uploadView(ctx, period._id, "quiz");
    const perDay = await averageCost(ctx, "draft_day");
    const readCost = (lesson && lesson.readStatus !== "read" ? ((await averageCost(ctx, "read_lesson")) ?? 0) : 0) + (quiz && quiz.readStatus !== "read" ? ((await averageCost(ctx, "read_quiz")) ?? 0) : 0);

    // Messages: the Monday message and the family follow-ups
    const monday = await ctx.db.query("mondayMessages").withIndex("by_period", (q) => q.eq("periodId", period._id)).order("desc").first();
    const family = week ? await ctx.db.query("familyMessages").withIndex("by_week", (q) => q.eq("weekId", week._id)).collect() : [];
    const countFamily = (...st: string[]) => family.filter((m) => st.includes(m.status)).length;

    const studentIds = [...new Set(practice.map((q) => q.createdFor as string))];
    return {
      period: {
        _id: period._id, title: period.title, startDate: period.startDate, endDate: period.endDate, quizDate: period.quizDate ?? null, lessonTitle: period.lessonTitle ?? null,
        // Teacher side: the standard as written. Students get the kid version.
        standardCode: period.standardCode ?? null, standardText: period.standardText ?? null, standardKid: period.standardKid ?? null,
      },
      week: week ? { _id: week._id, weekNumber: week.weekNumber, standardCode: week.standardCode, standardEn: week.standardEn, published: week.status === "published" } : null,
      lesson,
      quiz,
      daysToDraft: toDraft,
      estimate: perDay !== null ? { usd: Math.round((perDay * toDraft + readCost) * 100) / 100, perDay: Math.round(perDay * 100) / 100 } : null,
      generation,
      files: await (async () => {
        let total = 0, approved = 0;
        for (const p of plans.filter((x) => x.status !== "rejected")) {
          const reviews = await reviewsFor(ctx, p._id);
          for (const f of await filesFor(ctx, p)) {
            total++;
            if (isApproved(reviews, f.kind, f.profile)) approved++;
          }
        }
        return { total, approved };
      })(),
      questions: {
        proposed: packet.length,
        waiting: packet.filter((q) => q.status === "needs_review").length,
        approved: packet.filter((q) => q.status === "approved").length,
        rejected: packet.filter((q) => q.status === "rejected").length,
        refined: packet.filter((q) => (q.refinedCount ?? 0) > 0).length,
      },
      messages: {
        monday: monday ? { status: monday.status, checks: monday.checks.length } : null,
        familyWaiting: countFamily("draft", "drafting"),
        familyApproved: countFamily("approved"),
        familySent: countFamily("copied"),
        familyDeclined: countFamily("declined"),
      },
      practice: {
        made: practice.length,
        unchecked: practice.filter((q) => q.status === "needs_review").length,
        rejected: practice.filter((q) => q.status === "rejected").length,
        students: studentIds.length,
      },
    };
  },
});

const deckFilter = v.union(v.literal("waiting"), v.literal("approved"), v.literal("rejected"), v.literal("all"), v.literal("student"));

// The questions as cards, one at a time, with the stacked work computed the
// same way as on the printed exemplar.
export const deck = query({
  args: { token: v.string(), filter: deckFilter },
  handler: async (ctx, { token, filter }) => {
    await requireTeacher(ctx, token);
    const period = await latestPeriod(ctx);
    if (!period) return [];
    const week = await weekFor(ctx, period);
    if (!week) return [];
    let rows = await ctx.db.query("questions").withIndex("by_week", (q) => q.eq("weekId", week._id)).collect();
    if (filter === "student") rows = rows.filter((q) => q.createdFor).sort((a, b) => b._creationTime - a._creationTime);
    else {
      rows = rows.filter((q) => !q.createdFor).sort(byLesson);
      if (filter === "waiting") rows = rows.filter((q) => q.status === "needs_review");
      if (filter === "approved") rows = rows.filter((q) => q.status === "approved");
      if (filter === "rejected") rows = rows.filter((q) => q.status === "rejected");
    }
    const students = new Map<string, string>();
    const chant = chantOf(period);
    const words = await opWordList(ctx, period);
    return await Promise.all(
      rows.map(async (q) => {
        const prompt = q.prompt.split(/\n○ /)[0];
        const steps = q.steps ?? (q.reasoning ? q.reasoning.split("\n").filter(Boolean) : []);
        const job = await ctx.db.query("jobs").withIndex("by_target", (x) => x.eq("targetId", q._id)).order("desc").first();
        const own = await ctx.db.query("corrections").withIndex("by_target", (x) => x.eq("targetId", q._id)).collect();
        const k = q.sourcePage?.match(/^plan:\d{4}-\d{2}-\d{2}:(\w+):(\d+)$/);
        const planEdits = q.planId && k ? (await ctx.db.query("corrections").withIndex("by_target", (x) => x.eq("targetId", q.planId!)).collect()).filter((c) => c.field === `${k[1]}[${k[2]}]`) : [];
        let studentName: string | null = null;
        if (q.createdFor) {
          if (!students.has(q.createdFor)) students.set(q.createdFor, (await ctx.db.get(q.createdFor))?.displayName ?? "A student");
          studentName = students.get(q.createdFor)!;
        }
        const base = q.basedOnQuestionId ? await ctx.db.get(q.basedOnQuestionId) : null;
        const history = [...own, ...planEdits]
          .sort((a, b) => a.correctedAt - b.correctedAt)
          .map((c) => (c.field === "status" ? `Rejected (${c.reasonTag.replace(/_/g, " ")})${c.note ? `: ${c.note}` : ""}` : c.note ?? `Changed ${c.field}`));
        return {
          _id: q._id,
          status: q.status,
          where: q.createdFor ? `Practice ${studentName} asked for` : (whereLabel(q) ?? (q.setting === "homework" ? "Homework" : "Classwork")),
          difficulty: q.difficulty,
          quizItemOrder: q.quizItemOrder ?? 0,
          prompt,
          choices: q.choices ?? [],
          answer: q.answer.split(/\s*I know this because/i)[0].trim(),
          steps,
          roles: rolesOf(steps, chant),
          work: workFor(steps, prompt, chant, q.answer),
          opWords: operationWordsIn(prompt, workFor(steps, prompt, chant, q.answer), words),
          // The units the AI wrote for each number (approved with the question), and the worked animation
          units: q.units ?? [],
          walk: walkFor(steps, prompt, chant, q.answer, q.units),
          source: q.source,
          refinedCount: q.refinedCount ?? 0,
          history,
          basedOn: base ? base.prompt.split(/\n○ /)[0] : null,
          studentName,
          madeAt: q._creationTime,
          job: job && job.kind === "refine_question" ? { status: job.status, message: job.message ?? null, startedAt: job._creationTime } : null,
        };
      }),
    );
  },
});

// Farbod's note goes to the AI, which rewrites just this question. The old
// version is kept as a correction, and the question goes back to waiting.
// Refine by section (Bakhtiar meeting, 2026-11-14): each part of the card,
// such as the question, the choices, the answer, or one thinking step, can
// carry its own note. Each note goes to the AI quoted with the part it's about,
// so the AI knows which step the feedback is for. A general note can go at the bottom.
const partArg = v.object({ part: v.string(), note: v.string() });

export function composeRefineNote(
  q: { prompt: string; choices?: string[]; answer: string; steps?: string[]; reasoning?: string; units?: Array<{ of: string; unit: string }> },
  parts: Array<{ part: string; note: string }>,
  general: string,
) {
  const prompt = q.prompt.split(/\n○ /)[0];
  const steps = q.steps ?? (q.reasoning ? q.reasoning.split("\n").filter(Boolean) : []);
  const lines: string[] = [];
  for (const { part, note } of parts) {
    const text = note.trim();
    if (!text) continue;
    const step = part.match(/^step:(\d+)$/);
    if (part === "prompt") lines.push(`About the question, its choices, and its answer ("${prompt}" → "${q.answer}"): ${text}`);
    else if (part === "work") lines.push(`About the stacked work (it is drawn from the SOLVE step): ${text}`);
    else if (part === "choices") lines.push(`About the answer choices (${(q.choices ?? []).join(" | ") || "none"}): ${text}`);
    else if (part === "units") lines.push(`About the units of the numbers (${(q.units ?? []).map((u) => `${u.of}: ${u.unit || "no unit"}`).join(", ") || "none written yet"}): ${text}`);
    else if (part === "answer") lines.push(`About the answer ("${q.answer}"): ${text}`);
    else if (step && steps[Number(step[1])] !== undefined) lines.push(`About step ${Number(step[1]) + 1} ("${steps[Number(step[1])]}"): ${text}`);
    else throw new ConvexError("That part of the question doesn't exist anymore. Open it again.");
  }
  if (general.trim()) lines.push(`About the whole problem: ${general.trim()}`);
  return lines.join("\n");
}

export const requestRefine = mutation({
  args: { token: v.string(), questionId: v.id("questions"), note: v.optional(v.string()), parts: v.optional(v.array(partArg)) },
  returns: v.id("jobs"),
  handler: async (ctx, { token, questionId, note, parts }) => {
    await requireTeacher(ctx, token);
    const q = await ctx.db.get(questionId);
    if (!q) throw new ConvexError("That question no longer exists.");
    const clean = composeRefineNote(q, parts ?? [], note ?? "");
    if (clean.replace(/^About [^:]+: /gm, "").trim().length < 3)
      throw new ConvexError("Write what to change next to a step, or at the bottom, like “use money” or “make the numbers smaller”.");
    const jobId = await startJob(ctx, { kind: "refine_question", requesterId: "teacher", targetId: questionId });
    await ctx.scheduler.runAfter(0, internal.aiPlan.refineQuestion, { jobId, questionId, note: clean.slice(0, 3000) });
    return jobId;
  },
});

// Every version of a question, newest first: what it says now, then what it
// said before each change, made by the AI or by Mr. Farbod. Picking an older
// version brings it back. That's saved as one more change, so nothing is lost.
type Item = { prompt: string; choices: string[]; answer: string; steps: string[] };

async function versionsOf(ctx: QueryCtx, q: Doc<"questions">) {
  const k = planKey(q);
  const out: Array<{ id: string; at: number; label: string; item: Item }> = [];
  if (q.planId && k) {
    const plan = await ctx.db.get(q.planId);
    const field = `${k.section}[${k.index}]`;
    const cs = (await ctx.db.query("corrections").withIndex("by_target", (x) => x.eq("targetId", q.planId!)).collect())
      .filter((c) => c.field === field)
      .sort((a, b) => b.correctedAt - a.correctedAt);
    const now = plan?.[k.section][k.index];
    if (now) out.push({ id: "current", at: cs[0]?.correctedAt ?? plan!._creationTime, label: "Now", item: now });
    for (const c of cs) {
      try {
        const it = JSON.parse(c.originalValue);
        out.push({ id: c._id, at: c.correctedAt, label: `Before: ${c.note ?? "a change"}`, item: { prompt: it.prompt, choices: it.choices ?? [], answer: it.answer, steps: it.steps ?? [] } });
      } catch {
        // an unreadable old row is skipped, never shown wrong
      }
    }
    return out;
  }
  // A practice question: changes are saved field by field, so rebuild each version backwards.
  let cur: Item = { prompt: q.prompt, choices: q.choices ?? [], answer: q.answer, steps: q.steps ?? (q.reasoning ? q.reasoning.split("\n").filter(Boolean) : []) };
  out.push({ id: "current", at: q._creationTime, label: "Now", item: cur });
  const cs = (await ctx.db.query("corrections").withIndex("by_target", (x) => x.eq("targetId", q._id)).collect()).filter((c) => ["prompt", "answer", "reasoning"].includes(c.field));
  const groups = new Map<number, typeof cs>();
  for (const c of cs) groups.set(c.correctedAt, [...(groups.get(c.correctedAt) ?? []), c]);
  for (const [at, g] of [...groups.entries()].sort((a, b) => b[0] - a[0])) {
    cur = { ...cur };
    for (const c of g) {
      if (c.field === "reasoning") cur.steps = c.originalValue.split("\n").filter(Boolean);
      else cur[c.field as "prompt" | "answer"] = c.originalValue;
    }
    out.push({ id: g[0]._id, at, label: `Before: ${g[0].note ?? "a change"}`, item: cur });
  }
  if (out.length > 1) out[0].at = Math.max(...cs.map((c) => c.correctedAt));
  return out;
}

export const versions = query({
  args: { token: v.string(), questionId: v.id("questions") },
  handler: async (ctx, { token, questionId }) => {
    await requireTeacher(ctx, token);
    const q = await ctx.db.get(questionId);
    if (!q) return [];
    const chant = await chantForWeek(ctx, q.weekId);
    return (await versionsOf(ctx, q)).map((x) => ({ ...x, roles: rolesOf(x.item.steps, chant), work: workFor(x.item.steps, x.item.prompt.split(/\n○ /)[0], chant, x.item.answer) }));
  },
});

export const restoreVersion = mutation({
  args: { token: v.string(), questionId: v.id("questions"), versionId: v.string() },
  returns: v.null(),
  handler: async (ctx, { token, questionId, versionId }) => {
    await requireTeacher(ctx, token);
    const q = await ctx.db.get(questionId);
    if (!q) throw new ConvexError("That question no longer exists.");
    const all = await versionsOf(ctx, q);
    const pick = all.find((x) => x.id === versionId);
    if (!pick || pick.id === "current") throw new ConvexError("That version isn't there anymore. Open the history again.");
    const when = new Date(pick.at).toLocaleString("en-US", { timeZone: "America/New_York", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" });
    const note = `Mr. Farbod went back to the version from ${when}`;
    const now = Date.now();
    const k = planKey(q);
    const plan = q.planId ? await ctx.db.get(q.planId) : null;
    if (plan && k && plan[k.section][k.index]) {
      const list = [...plan[k.section]];
      const next = { ...list[k.index], ...pick.item };
      await ctx.db.insert("corrections", {
        targetTable: "dayPlans", targetId: plan._id, field: `${k.section}[${k.index}]`,
        originalValue: JSON.stringify(list[k.index]), correctedValue: JSON.stringify(next), reasonTag: "other", note, correctedAt: now,
      });
      list[k.index] = next;
      await ctx.db.patch(plan._id, { [k.section]: list, iepScaffolds: undefined });
      await resetFiles(ctx, plan._id, k.section === "homework" ? "homework" : "handout");
      await ctx.db.patch(questionId, { status: "needs_review", reviewedAt: undefined });
      await syncWeek(ctx, plan.periodId);
      await scheduleDocuments(ctx, plan.periodId);
      return null;
    }
    const next = { prompt: pick.item.prompt, answer: pick.item.answer, reasoning: pick.item.steps.join("\n") };
    for (const field of ["prompt", "answer", "reasoning"] as const) {
      if ((q[field] ?? "") === next[field]) continue;
      await ctx.db.insert("corrections", { targetTable: "questions", targetId: q._id, field, originalValue: String(q[field] ?? ""), correctedValue: next[field], reasonTag: "other", note, correctedAt: now });
    }
    await ctx.db.patch(questionId, { ...next, choices: pick.item.choices, steps: pick.item.steps, status: "needs_review", reviewedAt: undefined });
    return null;
  },
});
