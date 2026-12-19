import { v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";
import { aiKind, role, unitTag } from "./schema";
import { chantForWeek, periodOfWeek, ruleFor, stripMarkup } from "./planning";

// Reads and writes for the AI actions in ai.ts. Kept here because actions in
// the Node runtime can't touch the database directly.

export const questionContext = internalQuery({
  args: { questionId: v.id("questions") },
  handler: async (ctx, { questionId }) => {
    const question = await ctx.db.get(questionId);
    if (!question) return null;
    const week = (await ctx.db.get(question.weekId))!;
    const sameWeek = await ctx.db
      .query("questions")
      .withIndex("by_week_status", (q) => q.eq("weekId", week._id).eq("status", "approved"))
      .collect();
    // Farbod's own approved reasoning is the exemplar for method and format.
    const exemplars = sameWeek
      .filter((q) => q.reasoning && q._id !== questionId && !q.createdFor)
      .slice(0, 3)
      .map((q) => ({ prompt: q.prompt, answer: q.answer, reasoning: q.reasoning! }));
    // The week's thinking steps and the operation-word ground rule, the same ones every page uses
    const chant = await chantForWeek(ctx, week._id);
    const opWordsRule = (await ruleFor(ctx, await periodOfWeek(ctx, week._id), "operation_words"))?.text ?? null;
    return { question, week, exemplars, chant, opWordsRule };
  },
});

export const messageContext = internalQuery({
  args: { messageId: v.id("familyMessages") },
  handler: async (ctx, { messageId }) => {
    const message = await ctx.db.get(messageId);
    if (!message) return null;
    const family = (await ctx.db.get(message.familyId))!;
    const student = (await ctx.db.get(message.studentId))!;
    const week = (await ctx.db.get(message.weekId))!;
    const questions = await ctx.db
      .query("questions")
      .withIndex("by_week_status", (q) => q.eq("weekId", week._id).eq("status", "approved"))
      .collect();
    const resources = [];
    for (const q of questions) {
      const rs = await ctx.db
        .query("resources")
        .withIndex("by_question", (r) => r.eq("questionId", q._id))
        .collect();
      for (const r of rs) {
        if (r.status === "approved" && r.linkCheck !== "broken") resources.push({ title: r.title, url: r.url });
      }
    }
    return { message, family, student, week, resources: resources.slice(0, 6) };
  },
});

export const jobStatus = internalQuery({
  args: { jobId: v.id("jobs") },
  handler: async (ctx, { jobId }) => await ctx.db.get(jobId),
});

export const recordOutput = internalMutation({
  args: {
    kind: aiKind,
    requestedBy: role,
    requesterId: v.string(),
    inputRefs: v.array(v.string()),
    promptVersion: v.string(),
    model: v.string(),
    output: v.string(),
    outcome: v.union(v.literal("shown"), v.literal("refused"), v.literal("failed")),
    error: v.optional(v.string()),
    latencyMs: v.number(),
    inputTokens: v.number(),
    outputTokens: v.number(),
    estimatedCostUsd: v.number(),
  },
  returns: v.id("aiOutputs"),
  handler: async (ctx, args) => await ctx.db.insert("aiOutputs", args),
});

// The AI declined on purpose, so its output was never shown to anyone. The
// output text itself is left exactly as it came back.
export const markRefused = internalMutation({
  args: { aiOutputId: v.id("aiOutputs") },
  returns: v.null(),
  handler: async (ctx, { aiOutputId }) => {
    await ctx.db.patch(aiOutputId, { outcome: "refused" });
    return null;
  },
});

export const saveReasoningDraft = internalMutation({
  args: { questionId: v.id("questions"), reasoning: v.string(), aiOutputId: v.id("aiOutputs"), units: v.optional(v.array(unitTag)) },
  returns: v.null(),
  handler: async (ctx, { questionId, reasoning, aiOutputId, units }) => {
    // Units come with every AI question (the general rule); a question that already has approved units keeps them
    const q = await ctx.db.get(questionId);
    await ctx.db.patch(questionId, { reasoningDraft: reasoning, reasoningDraftOutputId: aiOutputId, ...(units?.length && !q?.units?.length ? { units } : {}) });
    return null;
  },
});

export const insertResources = internalMutation({
  args: {
    questionId: v.id("questions"),
    items: v.array(v.object({ title: v.string(), url: v.string() })),
    aiOutputId: v.id("aiOutputs"),
  },
  returns: v.array(v.id("resources")),
  handler: async (ctx, { questionId, items, aiOutputId }) => {
    const existing = await ctx.db
      .query("resources")
      .withIndex("by_question", (r) => r.eq("questionId", questionId))
      .collect();
    const ids = [];
    for (const item of items) {
      if (existing.some((r) => r.url === item.url)) continue;
      ids.push(
        await ctx.db.insert("resources", {
          questionId,
          url: item.url,
          title: item.title,
          foundBy: "ai",
          linkCheck: "unchecked",
          aiOutputId,
          status: "needs_review",
        }),
      );
    }
    return ids;
  },
});

export const resourcesById = internalQuery({
  args: { ids: v.array(v.id("resources")) },
  handler: async (ctx, { ids }) => {
    const rows = await Promise.all(ids.map((id) => ctx.db.get(id)));
    return rows.filter((r) => r !== null);
  },
});

export const setLinkCheck = internalMutation({
  args: {
    resourceId: v.id("resources"),
    linkCheck: v.union(v.literal("works"), v.literal("broken"), v.literal("unchecked")),
  },
  returns: v.null(),
  handler: async (ctx, { resourceId, linkCheck }) => {
    await ctx.db.patch(resourceId, { linkCheck, checkedAt: Date.now() });
    return null;
  },
});

export const insertPractice = internalMutation({
  args: {
    basedOn: v.id("questions"),
    forStudentId: v.optional(v.id("students")),
    aiOutputId: v.id("aiOutputs"),
    items: v.array(
      v.object({
        prompt: v.string(),
        answer: v.string(),
        reasoning: v.string(),
        difficulty: v.union(v.literal("easy"), v.literal("similar"), v.literal("hard")),
        units: v.optional(v.array(unitTag)),
      }),
    ),
  },
  returns: v.array(v.id("questions")),
  handler: async (ctx, { basedOn, forStudentId, aiOutputId, items }) => {
    const base = (await ctx.db.get(basedOn))!;
    const count = (
      await ctx.db
        .query("questions")
        .withIndex("by_week", (q) => q.eq("weekId", base.weekId))
        .collect()
    ).length;
    const ids = [];
    for (const [i, item] of items.entries()) {
      ids.push(
        await ctx.db.insert("questions", {
          weekId: base.weekId,
          setting: "practice",
          order: count + i,
          ...stripMarkup(item),
          source: "ai_generated",
          basedOnQuestionId: basedOn,
          aiOutputId,
          createdFor: forStudentId,
          status: "needs_review",
        }),
      );
    }
    return ids;
  },
});

export const insertExtracted = internalMutation({
  args: {
    runId: v.id("importRuns"),
    weekId: v.id("weeks"),
    fileName: v.string(),
    aiOutputId: v.id("aiOutputs"),
    items: v.array(
      v.object({
        prompt: v.string(),
        answer: v.string(),
        setting: v.union(v.literal("classwork"), v.literal("homework"), v.literal("exit_ticket")),
        page: v.number(),
        unreadable: v.boolean(),
        units: v.optional(v.array(unitTag)),
      }),
    ),
  },
  returns: v.null(),
  handler: async (ctx, { runId, weekId, fileName, aiOutputId, items }) => {
    const count = (
      await ctx.db
        .query("questions")
        .withIndex("by_week", (q) => q.eq("weekId", weekId))
        .collect()
    ).length;
    for (const [i, item] of items.entries()) {
      await ctx.db.insert("questions", {
        weekId,
        setting: item.setting,
        order: count + i,
        prompt: item.prompt,
        answer: item.answer,
        difficulty: "similar",
        source: "ai_extracted",
        sourcePage: `${fileName}, page ${item.page}`,
        unreadable: item.unreadable,
        units: item.units,
        aiOutputId,
        status: "needs_review",
      });
    }
    const run = (await ctx.db.get(runId))!;
    await ctx.db.patch(runId, {
      questionsFound: run.questionsFound + items.length,
      questionsFlagged: run.questionsFlagged + items.filter((i) => i.unreadable).length,
      finishedAt: Date.now(),
    });
    return null;
  },
});

export const importError = internalMutation({
  args: { runId: v.id("importRuns"), message: v.string() },
  returns: v.null(),
  handler: async (ctx, { runId, message }) => {
    const run = (await ctx.db.get(runId))!;
    await ctx.db.patch(runId, { errors: [...run.errors, message], finishedAt: Date.now() });
    return null;
  },
});

export const saveMessageDraft = internalMutation({
  args: {
    messageId: v.id("familyMessages"),
    draftEn: v.optional(v.string()),
    draftEs: v.optional(v.string()),
    aiOutputId: v.optional(v.id("aiOutputs")),
    failed: v.boolean(),
  },
  returns: v.null(),
  handler: async (ctx, { messageId, failed, ...rest }) => {
    await ctx.db.patch(messageId, { ...rest, status: failed ? "failed" : "draft" });
    return null;
  },
});

export const insertAttempt = internalMutation({
  args: {
    studentId: v.id("students"),
    questionId: v.id("questions"),
    answerGiven: v.string(),
    result: v.union(v.literal("correct"), v.literal("incorrect"), v.literal("unsure")),
    aiOutputId: v.optional(v.id("aiOutputs")),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    await ctx.db.insert("attempts", { ...args, checkedBy: "ai" });
    return null;
  },
});
