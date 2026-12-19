import { v, ConvexError } from "convex/values";
import { internalMutation, internalQuery, mutation, query, MutationCtx, QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import { Doc, Id } from "./_generated/dataModel";
import { requireTeacher } from "./auth";
import { startJob } from "./jobs";
import { artifactKind, planItem } from "./schema";
import { checkDay, loadCalendar, ruleFor, scheduleDocuments, syncWeek, weekday } from "./planning";

// Every file the AI makes for a day waits for Mr. Farbod (2026-11-14): the
// student handout, the exemplar, the homework, the homework answer key, and
// each student version (IEP). He approves it, or writes a note and the AI
// rewrites that part. A rewrite sends that file, and the files made from it,
// back to waiting. When every file of a day is approved, the day is approved.

type Kind = "handout" | "exemplar" | "homework" | "homework_key" | "iep_version";
export const KIND_LABEL: Record<Kind, string> = {
  handout: "Student handout",
  exemplar: "Exemplar (solved handout)",
  homework: "Homework",
  homework_key: "Homework answer key",
  iep_version: "Support sheet (IEP), version",
};
// What a rewrite of one file also changes
const DEPENDS: Record<Kind, Kind[]> = {
  handout: ["handout", "exemplar", "iep_version"],
  exemplar: ["exemplar"],
  homework: ["homework", "homework_key"],
  homework_key: ["homework_key"],
  iep_version: ["iep_version"],
};

export async function filesFor(ctx: QueryCtx, plan: Doc<"dayPlans">) {
  const summary = await ctx.db.query("classSummary").first();
  const out: Array<{ kind: Kind; profile?: string; label: string }> = [
    { kind: "handout", label: KIND_LABEL.handout },
    { kind: "exemplar", label: KIND_LABEL.exemplar },
  ];
  if (plan.homework.length) out.push({ kind: "homework", label: KIND_LABEL.homework }, { kind: "homework_key", label: KIND_LABEL.homework_key });
  for (const p of summary?.profiles ?? []) out.push({ kind: "iep_version", profile: p.label, label: `${KIND_LABEL.iep_version} ${p.label}` });
  return out;
}

export async function reviewsFor(ctx: QueryCtx, planId: Id<"dayPlans">) {
  return await ctx.db.query("artifactReviews").withIndex("by_plan", (q) => q.eq("planId", planId)).collect();
}

export function isApproved(reviews: Doc<"artifactReviews">[], kind: Kind, profile?: string) {
  return reviews.some((r) => r.kind === kind && (r.profile ?? "") === (profile ?? "") && r.status === "approved");
}

// A rewrite sends the file and what's made from it back to waiting.
export async function resetFiles(ctx: MutationCtx, planId: Id<"dayPlans">, kind: Kind) {
  const kinds = DEPENDS[kind];
  for (const r of await reviewsFor(ctx, planId)) if (kinds.includes(r.kind) && r.status === "approved") await ctx.db.patch(r._id, { status: "needs_review", reviewedAt: Date.now() });
  const plan = await ctx.db.get(planId);
  if (plan?.status === "approved") await ctx.db.patch(planId, { status: "needs_review" });
}

const target = (planId: string, kind: string, profile?: string) => `${planId}:${kind}${profile ? ":" + profile : ""}`;

export const dayFiles = query({
  args: { token: v.string(), planId: v.id("dayPlans") },
  handler: async (ctx, { token, planId }) => {
    await requireTeacher(ctx, token);
    const plan = await ctx.db.get(planId);
    if (!plan) return null;
    const reviews = await reviewsFor(ctx, planId);
    const docs = (await ctx.db.query("documents").withIndex("by_period", (q) => q.eq("periodId", plan.periodId)).collect()).filter((d) => d.date === plan.date);
    const DOC: Record<Kind, string> = { handout: "handout", exemplar: "exemplar", homework: "homework", homework_key: "homework_key", iep_version: "iep_handout" };
    const files = await Promise.all(
      (await filesFor(ctx, plan)).map(async (f) => {
        const doc = docs.find((d) => d.kind === DOC[f.kind] && (d.profile ?? "") === (f.profile ?? ""));
        const job = await ctx.db.query("jobs").withIndex("by_target", (q) => q.eq("targetId", target(planId, f.kind, f.profile))).order("desc").first();
        const history = (await ctx.db.query("corrections").withIndex("by_target", (q) => q.eq("targetId", target(planId, f.kind, f.profile))).collect()).map((c) => c.note ?? "Changed");
        return {
          ...f,
          status: isApproved(reviews, f.kind, f.profile) ? "approved" : "needs_review",
          pdf: doc ? { url: await ctx.storage.getUrl(doc.storageId), madeAt: doc._creationTime, saysDraft: !doc.approved } : null,
          job: job ? { status: job.status, message: job.message ?? null, startedAt: job._creationTime } : null,
          history,
        };
      }),
    );
    const summary = await ctx.db.query("classSummary").first();
    return { date: plan.date, label: `${weekday(plan.date)} ${Number(plan.date.slice(5, 7))}/${Number(plan.date.slice(8, 10))}`, files, profiles: summary?.profiles ?? [] };
  },
});

export const decide = mutation({
  args: { token: v.string(), planId: v.id("dayPlans"), kind: artifactKind, profile: v.optional(v.string()), status: v.union(v.literal("approved"), v.literal("needs_review")) },
  returns: v.null(),
  handler: async (ctx, { token, planId, kind, profile, status }) => {
    await requireTeacher(ctx, token);
    const plan = await ctx.db.get(planId);
    if (!plan) throw new ConvexError("That day doesn't exist.");
    if (status === "approved") {
      const period = await ctx.db.get(plan.periodId);
      const fails = period ? checkDay(plan, await loadCalendar(ctx), period.thinkingSteps) : [];
      if (fails.length) throw new ConvexError(`Fix these first: ${fails.join(" ")}`);
      if (kind === "iep_version" && !plan.iepScaffolds) throw new ConvexError("Make the PDFs first, so the student version exists to check.");
      // You approve what you've seen: the file's PDF has to exist first
      const docKind = kind === "iep_version" ? "iep_handout" : kind;
      const doc = (await ctx.db.query("documents").withIndex("by_period", (q) => q.eq("periodId", plan.periodId)).collect()).find(
        (d) => d.date === plan.date && d.kind === docKind && (kind !== "iep_version" || d.profile === profile),
      );
      if (!doc) throw new ConvexError("This file's PDF is still being made. Open it first, then approve it.");
    }
    const old = (await reviewsFor(ctx, planId)).find((r) => r.kind === kind && (r.profile ?? "") === (profile ?? ""));
    if (old) await ctx.db.patch(old._id, { status, reviewedAt: Date.now() });
    else await ctx.db.insert("artifactReviews", { planId, kind, profile, status, reviewedAt: Date.now() });
    // The day is approved when every file is; its waiting questions are then approved too.
    const all = await filesFor(ctx, plan);
    const reviews = await reviewsFor(ctx, planId);
    const everything = all.every((f) => isApproved(reviews, f.kind, f.profile));
    if (everything && plan.status !== "approved") {
      await ctx.db.patch(planId, { status: "approved" });
      await syncWeek(ctx, plan.periodId);
      const qs = (await ctx.db.query("questions").collect()).filter((q) => q.planId === planId && q.status === "needs_review");
      for (const q of qs) await ctx.db.patch(q._id, { status: "approved", reviewedAt: Date.now() });
    } else if (!everything && plan.status === "approved") await ctx.db.patch(planId, { status: "needs_review" });
    return null;
  },
});

export const requestRefine = mutation({
  args: { token: v.string(), planId: v.id("dayPlans"), kind: artifactKind, profile: v.optional(v.string()), note: v.string() },
  returns: v.id("jobs"),
  handler: async (ctx, { token, planId, kind, profile, note }) => {
    await requireTeacher(ctx, token);
    const clean = note.trim();
    if (clean.length < 3) throw new ConvexError("Say what to change, like “fewer problems in the Do Now” or “use money in the homework”.");
    const plan = await ctx.db.get(planId);
    if (!plan) throw new ConvexError("That day doesn't exist.");
    if (kind === "iep_version" && !plan.iepScaffolds) throw new ConvexError("Make the PDFs first, so there's a student version to refine.");
    const jobId = await startJob(ctx, { kind: "refine_artifact", requesterId: "teacher", targetId: target(planId, kind, profile) });
    await ctx.scheduler.runAfter(0, internal.aiPlan.refineArtifact, { jobId, planId, kind, profile, note: clean.slice(0, 1500) });
    return jobId;
  },
});

// ---------- Used by the AI actions ----------

export const artifactContext = internalQuery({
  args: { planId: v.id("dayPlans") },
  handler: async (ctx, { planId }) => {
    const plan = await ctx.db.get(planId);
    if (!plan) return null;
    const period = await ctx.db.get(plan.periodId);
    const exemplar = await ruleFor(ctx, period, "exemplar");
    const summary = await ctx.db.query("classSummary").first();
    return { plan, period, exemplarInstruction: exemplar?.text ?? "", profiles: summary?.profiles ?? [] };
  },
});

const SECTIONS = ["doNow", "iDo", "weDo", "youDo", "exitTicket", "earlyFinishers", "homework"] as const;
type Section = (typeof SECTIONS)[number];

// Saves the AI's rewrite of one file. The old version is kept as a correction.
export const applyArtifact = internalMutation({
  args: {
    planId: v.id("dayPlans"),
    kind: artifactKind,
    profile: v.optional(v.string()),
    note: v.string(),
    aiOutputId: v.id("aiOutputs"),
    sections: v.optional(v.array(v.object({ section: v.string(), items: v.array(planItem) }))),
    fields: v.optional(v.object({ title: v.optional(v.string()), todaysFocus: v.optional(v.string()), turnAndTalk: v.optional(v.string()), kidObjectives: v.optional(v.array(v.string())) })),
    misconception: v.optional(v.string()),
    scaffolds: v.optional(v.object({
      wordBank: v.array(v.object({ term: v.string(), termEs: v.string() })),
      items: v.array(v.object({ section: v.string(), index: v.number(), problemStart: v.optional(v.string()), hint: v.string(), started: v.string(), frame: v.string() })),
    })),
  },
  returns: v.null(),
  handler: async (ctx, { planId, kind, profile, note, aiOutputId, sections, fields, misconception, scaffolds }) => {
    const plan = await ctx.db.get(planId);
    if (!plan) return null;
    const patch: Record<string, unknown> = {};
    const before: Record<string, unknown> = {};
    for (const s of sections ?? []) {
      if (!SECTIONS.includes(s.section as Section)) continue;
      before[s.section] = plan[s.section as Section];
      patch[s.section] = s.items;
    }
    for (const [k, val] of Object.entries(fields ?? {})) {
      if (val === undefined) continue;
      before[k] = (plan as any)[k];
      patch[k] = val;
    }
    if (misconception !== undefined && plan.teacherNotes) {
      before.misconception = plan.teacherNotes.misconception;
      patch.teacherNotes = { ...plan.teacherNotes, misconception };
    }
    if (scaffolds) {
      before.iepScaffolds = plan.iepScaffolds;
      patch.iepScaffolds = { ...scaffolds, aiOutputId };
    }
    // New problems need new margin notes and scaffolds, made at the next PDF build.
    if (kind === "handout" || kind === "homework") {
      patch.iepScaffolds = undefined;
      if (kind === "handout") patch.teacherNotes = undefined;
    }
    await ctx.db.insert("corrections", {
      aiOutputId,
      targetTable: "dayPlans",
      targetId: target(planId, kind, profile),
      field: kind,
      originalValue: JSON.stringify(before),
      correctedValue: JSON.stringify(patch),
      reasonTag: "other",
      note: `Refined by the AI from Mr. Farbod's note: ${note}`,
      correctedAt: Date.now(),
    });
    await ctx.db.patch(planId, patch);
    await resetFiles(ctx, planId, kind);
    await scheduleDocuments(ctx, plan.periodId); // the rewritten file's PDF is made again
    await syncWeek(ctx, plan.periodId);
    return null;
  },
});

export const saveScaffolds = internalMutation({
  args: {
    planId: v.id("dayPlans"),
    aiOutputId: v.id("aiOutputs"),
    wordBank: v.array(v.object({ term: v.string(), termEs: v.string() })),
    items: v.array(v.object({ section: v.string(), index: v.number(), problemStart: v.optional(v.string()), hint: v.string(), started: v.string(), frame: v.string() })),
  },
  returns: v.null(),
  handler: async (ctx, { planId, aiOutputId, wordBank, items }) => {
    await ctx.db.patch(planId, { iepScaffolds: { wordBank, items, aiOutputId } });
    return null;
  },
});

export const scaffoldJob = internalMutation({
  args: { planId: v.id("dayPlans") },
  returns: v.id("jobs"),
  handler: async (ctx, { planId }) => await startJob(ctx, { kind: "iep_scaffolds", requesterId: "teacher", targetId: `${planId}:scaffolds` }),
});

// The review state of every file, for the PDF build (DRAFT stamps).
export const approvals = internalQuery({
  args: { periodId: v.id("planningPeriods") },
  handler: async (ctx, { periodId }) => {
    const plans = await ctx.db.query("dayPlans").withIndex("by_period", (q) => q.eq("periodId", periodId)).collect();
    const out: Record<string, boolean> = {};
    for (const p of plans) for (const r of await reviewsFor(ctx, p._id)) if (r.status === "approved") out[`${p._id}:${r.kind}:${r.profile ?? ""}`] = true;
    return out;
  },
});

// Every file of the week, for the Monday message: families get only approved files.
export async function unapprovedFiles(ctx: QueryCtx, periodId: Id<"planningPeriods">) {
  const plans = (await ctx.db.query("dayPlans").withIndex("by_period", (q) => q.eq("periodId", periodId)).collect()).filter((p) => p.status !== "rejected");
  const out: string[] = [];
  for (const p of plans.sort((a, b) => a.date.localeCompare(b.date))) {
    const reviews = await reviewsFor(ctx, p._id);
    for (const f of await filesFor(ctx, p)) {
      if (f.kind === "iep_version" || f.kind === "exemplar") continue; // not sent to families
      if (!isApproved(reviews, f.kind, f.profile)) out.push(`${weekday(p.date)} ${Number(p.date.slice(5, 7))}/${Number(p.date.slice(8, 10))} ${f.label}`);
    }
  }
  return out;
}

// Clears the student-version supports of a week so they're written again at
// the next PDF build (used after the scaffold prompt changed).
export const clearScaffolds = internalMutation({
  args: { periodId: v.id("planningPeriods") },
  returns: v.number(),
  handler: async (ctx, { periodId }) => {
    const plans = await ctx.db.query("dayPlans").withIndex("by_period", (q) => q.eq("periodId", periodId)).collect();
    let n = 0;
    for (const p of plans) if (p.iepScaffolds) { await ctx.db.patch(p._id, { iepScaffolds: undefined }); n++; }
    return n;
  },
});
