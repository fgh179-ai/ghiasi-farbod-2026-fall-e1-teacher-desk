import { v, ConvexError } from "convex/values";
import { mutation, query, QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import { Doc, Id } from "./_generated/dataModel";
import { requireTeacher } from "./auth";
import { startJob } from "./jobs";
import { reasonTag } from "./schema";
import { operationWordsIn, rolesOf, workFor } from "./mathLayout";
import { byLesson, chantForWeek, latestPeriod, opWordsForWeek, whereLabel } from "./planning";

// The week the teacher pages show: the one for the shown planning period (the
// newest, or an older one opened from Records), else the newest by first day.
export async function currentWeek(ctx: QueryCtx) {
  const weeks = (await ctx.db.query("weeks").collect()).sort((a, b) => b.startDate.localeCompare(a.startDate));
  const shown = await latestPeriod(ctx);
  return (shown && weeks.find((w) => w.startDate === shown.startDate)) ?? weeks[0] ?? null;
}

async function questionWithResources(ctx: QueryCtx, q: Doc<"questions">) {
  const resources = await ctx.db
    .query("resources")
    .withIndex("by_question", (r) => r.eq("questionId", q._id))
    .collect();
  const jobs = await ctx.db
    .query("jobs")
    .withIndex("by_target", (j) => j.eq("targetId", q._id))
    .collect();
  const corrections = await ctx.db
    .query("corrections")
    .withIndex("by_target", (c) => c.eq("targetId", q._id))
    .collect();
  // The same card format as This week: choices, steps, and stacked work
  const prompt = q.prompt.split(/\n○ /)[0];
  const steps = q.steps ?? (q.reasoning ? q.reasoning.split("\n").filter(Boolean) : []);
  const chant = await chantForWeek(ctx, q.weekId);
  return {
    ...q,
    display: { prompt, choices: q.choices ?? [], steps, roles: rolesOf(steps, chant), work: workFor(steps, prompt, chant, q.answer), opWords: operationWordsIn(prompt, workFor(steps, prompt, chant, q.answer), await opWordsForWeek(ctx, q.weekId)), where: whereLabel(q), answer: q.answer.split(/\s*I know this because/i)[0].trim() },
    resources,
    runningJobs: jobs.filter((j) => j.status === "running").map((j) => j.kind),
    lastJobProblem: jobs
      .filter((j) => j.status === "failed" || j.status === "refused")
      .sort((a, b) => b._creationTime - a._creationTime)[0]?.message ?? null,
    corrections,
  };
}

// ---------- This week ----------

export const dashboard = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    await requireTeacher(ctx, token);
    const week = await currentWeek(ctx);
    if (!week) return null;
    const questions = await ctx.db
      .query("questions")
      .withIndex("by_week", (q) => q.eq("weekId", week._id))
      .collect();
    const packet = questions.filter((q) => !q.createdFor);
    const approved = packet.filter((q) => q.status === "approved");
    let resourcesApproved = 0;
    for (const q of approved) {
      const rs = await ctx.db
        .query("resources")
        .withIndex("by_question", (r) => r.eq("questionId", q._id))
        .collect();
      if (rs.some((r) => r.status === "approved")) resourcesApproved++;
    }
    const messages = await ctx.db
      .query("familyMessages")
      .withIndex("by_week", (m) => m.eq("weekId", week._id))
      .collect();
    const students = await ctx.db.query("students").collect();
    const studentQuestions = questions.filter((q) => q.createdFor && q.status === "needs_review");
    const lastImport = await ctx.db
      .query("importRuns")
      .withIndex("by_week", (r) => r.eq("weekId", week._id))
      .order("desc")
      .first();
    return {
      week,
      counts: {
        questions: packet.length,
        needsReview: packet.filter((q) => q.status === "needs_review").length,
        approved: approved.length,
        withResource: resourcesApproved,
        messagesApproved: messages.filter((m) => m.status === "approved" || m.status === "copied").length,
        students: students.length,
        studentPracticeToReview: studentQuestions.length,
      },
      lastImport,
    };
  },
});

export const createWeek = mutation({
  args: {
    token: v.string(),
    weekNumber: v.number(),
    startDate: v.string(),
    endDate: v.string(),
    standardCode: v.string(),
    standardEn: v.string(),
    standardEs: v.string(),
  },
  returns: v.id("weeks"),
  handler: async (ctx, { token, ...week }) => {
    await requireTeacher(ctx, token);
    const existing = await ctx.db
      .query("weeks")
      .withIndex("by_weekNumber", (q) => q.eq("weekNumber", week.weekNumber))
      .unique();
    if (existing) {
      await ctx.db.patch(existing._id, week);
      return existing._id;
    }
    return await ctx.db.insert("weeks", { ...week, status: "draft" });
  },
});

export const setWeekStatus = mutation({
  args: { token: v.string(), weekId: v.id("weeks"), status: v.union(v.literal("draft"), v.literal("published")) },
  returns: v.null(),
  handler: async (ctx, { token, weekId, status }) => {
    await requireTeacher(ctx, token);
    await ctx.db.patch(weekId, { status, publishedAt: status === "published" ? Date.now() : undefined });
    return null;
  },
});

// ---------- Questions ----------

export const questions = query({
  args: {
    token: v.string(),
    weekId: v.optional(v.id("weeks")),
    filter: v.optional(v.union(v.literal("packet"), v.literal("review"), v.literal("student_practice"))),
  },
  handler: async (ctx, { token, weekId, filter }) => {
    await requireTeacher(ctx, token);
    const week = weekId ? await ctx.db.get(weekId) : await currentWeek(ctx);
    if (!week) return [];
    let rows = await ctx.db
      .query("questions")
      .withIndex("by_week", (q) => q.eq("weekId", week._id))
      .collect();
    if (filter === "packet") rows = rows.filter((q) => !q.createdFor && q.status !== "rejected");
    if (filter === "review") rows = rows.filter((q) => !q.createdFor && q.status === "needs_review");
    if (filter === "student_practice") rows = rows.filter((q) => q.createdFor);
    rows.sort(byLesson);
    return await Promise.all(rows.map((q) => questionWithResources(ctx, q)));
  },
});

// Every edit is kept as a correction, so the AI's original stays auditable.
export const editQuestion = mutation({
  args: {
    token: v.string(),
    questionId: v.id("questions"),
    prompt: v.optional(v.string()),
    answer: v.optional(v.string()),
    reasoning: v.optional(v.string()),
    difficulty: v.optional(v.union(v.literal("easy"), v.literal("similar"), v.literal("hard"))),
    reasonTag: v.optional(reasonTag),
    note: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { token, questionId, reasonTag, note, ...changes }) => {
    await requireTeacher(ctx, token);
    const q = await ctx.db.get(questionId);
    if (!q) throw new ConvexError("That question no longer exists.");
    const patch: Partial<Doc<"questions">> = {};
    for (const field of ["prompt", "answer", "reasoning", "difficulty"] as const) {
      const next = changes[field];
      if (next === undefined || next === (q[field] ?? "")) continue;
      (patch as Record<string, unknown>)[field] = next;
      await ctx.db.insert("corrections", {
        aiOutputId: q.aiOutputId,
        targetTable: "questions",
        targetId: q._id,
        field,
        originalValue: String(q[field] ?? ""),
        correctedValue: String(next),
        reasonTag: reasonTag ?? "other",
        note,
        correctedAt: Date.now(),
      });
    }
    if (Object.keys(patch).length) {
      if (patch.prompt || patch.answer) patch.unreadable = false;
      await ctx.db.patch(questionId, patch);
    }
    return null;
  },
});

export const reviewQuestion = mutation({
  args: {
    token: v.string(),
    questionId: v.id("questions"),
    status: v.union(v.literal("approved"), v.literal("rejected"), v.literal("needs_review")),
    reasonTag: v.optional(reasonTag),
    note: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { token, questionId, status, reasonTag, note }) => {
    await requireTeacher(ctx, token);
    const q = await ctx.db.get(questionId);
    if (!q) throw new ConvexError("That question no longer exists.");
    if (status === "approved" && q.unreadable) {
      throw new ConvexError("Part of this question couldn't be read. Fix the text before approving it.");
    }
    if (status === "approved" && !q.answer.trim()) {
      throw new ConvexError("Add an answer before approving this question.");
    }
    if (status === "rejected") {
      await ctx.db.insert("corrections", {
        aiOutputId: q.aiOutputId,
        targetTable: "questions",
        targetId: q._id,
        field: "status",
        originalValue: q.status,
        correctedValue: "rejected",
        reasonTag: reasonTag ?? "other",
        note,
        correctedAt: Date.now(),
      });
    }
    await ctx.db.patch(questionId, { status, reviewedAt: Date.now() });
    return null;
  },
});

// The reason for a rejection, added after the one-click Reject on This week.
export const setRejectReason = mutation({
  args: { token: v.string(), questionId: v.id("questions"), reasonTag, note: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { token, questionId, reasonTag: tag, note }) => {
    await requireTeacher(ctx, token);
    const last = (await ctx.db.query("corrections").withIndex("by_target", (c) => c.eq("targetId", questionId)).collect())
      .filter((c) => c.field === "status" && c.correctedValue === "rejected")
      .pop();
    if (!last) throw new ConvexError("This question isn't rejected.");
    await ctx.db.patch(last._id, { reasonTag: tag, note: note?.trim() || undefined });
    return null;
  },
});

// Use the AI's reasoning draft, as written or edited. An edit is a correction.
export const resolveReasoningDraft = mutation({
  args: {
    token: v.string(),
    questionId: v.id("questions"),
    use: v.boolean(),
    text: v.optional(v.string()),
    reasonTag: v.optional(reasonTag),
  },
  returns: v.null(),
  handler: async (ctx, { token, questionId, use, text, reasonTag }) => {
    await requireTeacher(ctx, token);
    const q = await ctx.db.get(questionId);
    if (!q || !q.reasoningDraft) throw new ConvexError("There's no draft to use.");
    const finalText = text ?? q.reasoningDraft;
    if (!use || finalText !== q.reasoningDraft) {
      await ctx.db.insert("corrections", {
        aiOutputId: q.reasoningDraftOutputId,
        targetTable: "questions",
        targetId: q._id,
        field: "reasoning",
        originalValue: q.reasoningDraft,
        correctedValue: use ? finalText : "(discarded)",
        reasonTag: reasonTag ?? (use ? "other" : "wrong_method"),
        correctedAt: Date.now(),
      });
    }
    await ctx.db.patch(questionId, {
      reasoning: use ? finalText : q.reasoning,
      reasoningDraft: undefined,
      reasoningDraftOutputId: undefined,
    });
    return null;
  },
});

export const addQuestion = mutation({
  args: {
    token: v.string(),
    weekId: v.id("weeks"),
    setting: v.union(v.literal("classwork"), v.literal("homework"), v.literal("exit_ticket")),
    prompt: v.string(),
    answer: v.string(),
    reasoning: v.optional(v.string()),
    source: v.union(v.literal("farbod"), v.literal("sped_teacher")),
  },
  returns: v.id("questions"),
  handler: async (ctx, { token, ...q }) => {
    await requireTeacher(ctx, token);
    const last = await ctx.db
      .query("questions")
      .withIndex("by_week", (r) => r.eq("weekId", q.weekId))
      .collect();
    return await ctx.db.insert("questions", {
      ...q,
      order: last.length,
      difficulty: "similar",
      status: "approved",
      reviewedAt: Date.now(),
    });
  },
});

// ---------- AI requests from the week packet ----------

export const requestReasoning = mutation({
  args: { token: v.string(), questionId: v.id("questions") },
  returns: v.id("jobs"),
  handler: async (ctx, { token, questionId }) => {
    await requireTeacher(ctx, token);
    const jobId = await startJob(ctx, { kind: "reasoning", requesterId: "teacher", targetId: questionId });
    await ctx.scheduler.runAfter(0, internal.ai.draftReasoning, { jobId, questionId });
    return jobId;
  },
});

export const requestVideos = mutation({
  args: { token: v.string(), questionId: v.id("questions") },
  returns: v.id("jobs"),
  handler: async (ctx, { token, questionId }) => {
    await requireTeacher(ctx, token);
    const jobId = await startJob(ctx, { kind: "find_videos", requesterId: "teacher", targetId: questionId });
    await ctx.scheduler.runAfter(0, internal.ai.findVideos, { jobId, questionId });
    return jobId;
  },
});

export const requestPractice = mutation({
  args: {
    token: v.string(),
    questionId: v.id("questions"),
    level: v.union(v.literal("easy"), v.literal("similar"), v.literal("hard")),
    count: v.number(),
  },
  returns: v.id("jobs"),
  handler: async (ctx, { token, questionId, level, count }) => {
    await requireTeacher(ctx, token);
    const jobId = await startJob(ctx, {
      kind: "practice_questions",
      requesterId: "teacher",
      targetId: questionId,
    });
    await ctx.scheduler.runAfter(0, internal.ai.generatePractice, {
      jobId,
      questionId,
      level,
      count: Math.min(Math.max(Math.round(count), 1), 5),
    });
    return jobId;
  },
});

// ---------- Resources ----------

export const addResource = mutation({
  args: { token: v.string(), questionId: v.id("questions"), url: v.string(), title: v.string() },
  returns: v.id("resources"),
  handler: async (ctx, { token, questionId, url, title }) => {
    await requireTeacher(ctx, token);
    if (!/^https:\/\//.test(url.trim())) throw new ConvexError("Links must start with https://");
    const id = await ctx.db.insert("resources", {
      questionId,
      url: url.trim(),
      title: title.trim() || url.trim(),
      foundBy: "farbod",
      linkCheck: "unchecked",
      status: "approved",
    });
    await ctx.scheduler.runAfter(0, internal.ai.checkLinks, { resourceIds: [id] });
    return id;
  },
});

export const reviewResource = mutation({
  args: {
    token: v.string(),
    resourceId: v.id("resources"),
    status: v.union(v.literal("approved"), v.literal("rejected")),
    rejectReason: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { token, resourceId, status, rejectReason }) => {
    await requireTeacher(ctx, token);
    const r = await ctx.db.get(resourceId);
    if (!r) throw new ConvexError("That link no longer exists.");
    if (status === "approved" && r.linkCheck === "broken") {
      throw new ConvexError("This link doesn't load, so it can't be approved.");
    }
    if (status === "rejected" && r.foundBy === "ai") {
      await ctx.db.insert("corrections", {
        aiOutputId: r.aiOutputId,
        targetTable: "resources",
        targetId: r._id,
        field: "status",
        originalValue: r.status,
        correctedValue: "rejected",
        reasonTag: "wrong_topic",
        note: rejectReason,
        correctedAt: Date.now(),
      });
    }
    await ctx.db.patch(resourceId, { status, rejectReason });
    return null;
  },
});

export const recheckLinks = mutation({
  args: { token: v.string() },
  returns: v.null(),
  handler: async (ctx, { token }) => {
    await requireTeacher(ctx, token);
    const all = await ctx.db.query("resources").collect();
    const ids = all.filter((r) => r.status !== "rejected").map((r) => r._id);
    if (ids.length) await ctx.scheduler.runAfter(0, internal.ai.checkLinks, { resourceIds: ids });
    return null;
  },
});

// ---------- Families and messages ----------

export const families = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    await requireTeacher(ctx, token);
    const week = await currentWeek(ctx);
    const families = await ctx.db.query("families").collect();
    return await Promise.all(
      families.map(async (f) => {
        const students = await ctx.db
          .query("students")
          .withIndex("by_family", (s) => s.eq("familyId", f._id))
          .collect();
        return {
          ...f,
          students: await Promise.all(
            students.map(async (s) => {
              const message = week
                ? await ctx.db
                    .query("familyMessages")
                    .withIndex("by_student_week", (m) => m.eq("studentId", s._id).eq("weekId", week._id))
                    .order("desc")
                    .first()
                : null;
              return { ...s, message };
            }),
          ),
        };
      }),
    );
  },
});

export const updateFamilyNotes = mutation({
  args: { token: v.string(), familyId: v.id("families"), notes: v.string() },
  returns: v.null(),
  handler: async (ctx, { token, familyId, notes }) => {
    await requireTeacher(ctx, token);
    await ctx.db.patch(familyId, { notes });
    return null;
  },
});

export const requestFamilyMessage = mutation({
  args: { token: v.string(), studentId: v.id("students"), teacherNote: v.string() },
  returns: v.id("familyMessages"),
  handler: async (ctx, { token, studentId, teacherNote }) => {
    await requireTeacher(ctx, token);
    const week = await currentWeek(ctx);
    const student = await ctx.db.get(studentId);
    if (!week || !student) throw new ConvexError("Set up this week first.");
    const family = (await ctx.db.get(student.familyId))!;
    const messageId = await ctx.db.insert("familyMessages", {
      familyId: family._id,
      studentId,
      weekId: week._id,
      teacherNote,
      language: family.preferredLanguage,
      status: "drafting",
    });
    const jobId = await startJob(ctx, { kind: "family_message", requesterId: "teacher", targetId: messageId });
    await ctx.scheduler.runAfter(0, internal.ai.draftFamilyMessage, { jobId, messageId });
    return messageId;
  },
});

export const messages = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    await requireTeacher(ctx, token);
    const week = await currentWeek(ctx);
    if (!week) return [];
    const rows = await ctx.db
      .query("familyMessages")
      .withIndex("by_week", (m) => m.eq("weekId", week._id))
      .order("desc")
      .collect();
    return await Promise.all(
      rows.map(async (m) => {
        const family = await ctx.db.get(m.familyId);
        const student = await ctx.db.get(m.studentId);
        const ai = m.aiOutputId ? await ctx.db.get(m.aiOutputId) : null;
        const job = await ctx.db
          .query("jobs")
          .withIndex("by_target", (j) => j.eq("targetId", m._id))
          .order("desc")
          .first();
        return {
          ...m,
          familyName: family?.displayName ?? "",
          familyNotes: family?.notes ?? "",
          device: family?.device ?? "phone_only",
          studentName: student?.displayName ?? "",
          aiOriginal: ai?.output ?? null,
          problem: job && job.status !== "running" && job.status !== "done" ? job.message ?? null : null,
        };
      }),
    );
  },
});

export const decideMessage = mutation({
  args: {
    token: v.string(),
    messageId: v.id("familyMessages"),
    decision: v.union(v.literal("approved"), v.literal("declined"), v.literal("copied")),
    language: v.optional(v.union(v.literal("es"), v.literal("en"))),
    finalText: v.optional(v.string()),
    reasonTag: v.optional(reasonTag),
    note: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { token, messageId, decision, language, finalText, reasonTag, note }) => {
    await requireTeacher(ctx, token);
    const m = await ctx.db.get(messageId);
    if (!m) throw new ConvexError("That message no longer exists.");
    if (decision === "copied" && m.status !== "approved" && m.status !== "copied") {
      throw new ConvexError("Approve the message before copying it.");
    }
    const lang = language ?? m.language;
    const draft = lang === "es" ? m.draftEs : m.draftEn;
    if (decision === "approved" && finalText !== undefined && finalText !== draft) {
      await ctx.db.insert("corrections", {
        aiOutputId: m.aiOutputId,
        targetTable: "familyMessages",
        targetId: m._id,
        field: lang === "es" ? "draftEs" : "draftEn",
        originalValue: draft ?? "",
        correctedValue: finalText,
        reasonTag: reasonTag ?? "other",
        note,
        correctedAt: Date.now(),
      });
    }
    if (decision === "declined") {
      await ctx.db.insert("corrections", {
        aiOutputId: m.aiOutputId,
        targetTable: "familyMessages",
        targetId: m._id,
        field: "status",
        originalValue: m.status,
        correctedValue: "declined",
        reasonTag: reasonTag ?? "other",
        note,
        correctedAt: Date.now(),
      });
    }
    await ctx.db.patch(messageId, {
      status: decision,
      language: lang,
      finalText: decision === "approved" ? finalText ?? draft : m.finalText,
      decidedAt: Date.now(),
    });
    return null;
  },
});

// ---------- AI history ----------

export const aiHistory = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    await requireTeacher(ctx, token);
    const outputs = await ctx.db.query("aiOutputs").order("desc").take(200);
    const corrections = await ctx.db.query("corrections").collect();
    const byOutput = new Map<string, Doc<"corrections">[]>();
    for (const c of corrections) {
      if (!c.aiOutputId) continue;
      byOutput.set(c.aiOutputId, [...(byOutput.get(c.aiOutputId) ?? []), c]);
    }
    const totalCost = outputs.reduce((sum, o) => sum + o.estimatedCostUsd, 0);
    return {
      totals: {
        calls: outputs.length,
        failed: outputs.filter((o) => o.outcome === "failed").length,
        refused: outputs.filter((o) => o.outcome === "refused").length,
        corrected: outputs.filter((o) => byOutput.has(o._id)).length,
        costUsd: Math.round(totalCost * 10000) / 10000,
        avgLatencyMs: outputs.length
          ? Math.round(outputs.reduce((s, o) => s + o.latencyMs, 0) / outputs.length)
          : 0,
      },
      outputs: outputs.map((o) => ({ ...o, corrections: byOutput.get(o._id) ?? [] })),
    };
  },
});

// ---------- Import (used by scripts/import-week.mjs) ----------

export const generateUploadUrl = mutation({
  args: { token: v.string() },
  returns: v.string(),
  handler: async (ctx, { token }) => {
    await requireTeacher(ctx, token);
    return await ctx.storage.generateUploadUrl();
  },
});

export const startImport = mutation({
  args: {
    token: v.string(),
    weekNumber: v.number(),
    files: v.array(v.object({ name: v.string(), storageId: v.id("_storage") })),
  },
  returns: v.id("importRuns"),
  handler: async (ctx, { token, weekNumber, files }) => {
    await requireTeacher(ctx, token);
    const week = await ctx.db
      .query("weeks")
      .withIndex("by_weekNumber", (q) => q.eq("weekNumber", weekNumber))
      .unique();
    if (!week) throw new ConvexError(`Create week ${weekNumber} on the teacher page first.`);
    const runId = await ctx.db.insert("importRuns", {
      weekId: week._id,
      files: files.map((f) => f.name),
      startedAt: Date.now(),
      questionsFound: 0,
      questionsFlagged: 0,
      errors: [],
    });
    for (const f of files) {
      const jobId = await startJob(ctx, { kind: "extract", requesterId: "teacher", targetId: `${runId}:${f.name}` });
      await ctx.scheduler.runAfter(0, internal.ai.extractFile, {
        jobId,
        runId,
        weekId: week._id,
        fileName: f.name,
        storageId: f.storageId,
      });
    }
    return runId;
  },
});

export const importRun = query({
  args: { token: v.string(), runId: v.id("importRuns") },
  handler: async (ctx, { token, runId }) => {
    await requireTeacher(ctx, token);
    const run = await ctx.db.get(runId);
    if (!run) return null;
    const jobs = await Promise.all(
      run.files.map((f) =>
        ctx.db
          .query("jobs")
          .withIndex("by_target", (j) => j.eq("targetId", `${runId}:${f}`))
          .first(),
      ),
    );
    return { ...run, pending: jobs.filter((j) => j?.status === "running").length };
  },
});

export type QuestionId = Id<"questions">;

// Refine a family follow-up from Mr. Farbod's note: the AI drafts it again with
// the note added. The old draft is kept as a correction.
export const refineFamilyMessage = mutation({
  args: { token: v.string(), messageId: v.id("familyMessages"), note: v.string() },
  returns: v.null(),
  handler: async (ctx, { token, messageId, note }) => {
    await requireTeacher(ctx, token);
    const m = await ctx.db.get(messageId);
    if (!m) throw new ConvexError("That message doesn't exist.");
    const clean = note.trim();
    if (clean.length < 3) throw new ConvexError("Say what to change, like “shorter” or “thank them for coming to conferences”.");
    await ctx.db.insert("corrections", { aiOutputId: m.aiOutputId, targetTable: "familyMessages", targetId: messageId, field: "draft", originalValue: JSON.stringify({ en: m.draftEn, es: m.draftEs }), correctedValue: "(redrafted)", reasonTag: "other", note: `Refined by the AI from Mr. Farbod's note: ${clean}`, correctedAt: Date.now() });
    await ctx.db.patch(messageId, { teacherNote: `${m.teacherNote}\nChange requested by Mr. Farbod: ${clean.slice(0, 600)}`, status: "drafting" });
    const jobId = await startJob(ctx, { kind: "family_message", requesterId: "teacher", targetId: messageId });
    await ctx.scheduler.runAfter(0, internal.ai.draftFamilyMessage, { jobId, messageId });
    return null;
  },
});
