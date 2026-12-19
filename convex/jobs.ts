import { v, ConvexError } from "convex/values";
import { query, internalMutation, MutationCtx } from "./_generated/server";
import { getSession } from "./auth";
import { aiKind } from "./schema";

// A job is one AI request in progress. The front end watches it to show the
// latency state ("Working…"), then the result or the failure.

const DAY_MS = 24 * 60 * 60 * 1000;
const STUDENT_DAILY_LIMIT = 15;
const DEFAULT_GLOBAL_DAILY_LIMIT = 300;

export async function startJob(
  ctx: MutationCtx,
  args: { kind: typeof aiKind.type; requesterId: string; targetId: string },
) {
  const since = Date.now() - DAY_MS;
  const today = await ctx.db
    .query("jobs")
    .withIndex("by_creation_time", (q) => q.gt("_creationTime", since))
    .collect();
  const globalLimit = Number(process.env.AI_DAILY_LIMIT ?? DEFAULT_GLOBAL_DAILY_LIMIT);
  if (today.length >= globalLimit) {
    throw new ConvexError("Today's AI limit for the whole site is used up. Try again tomorrow.");
  }
  if (args.requesterId !== "teacher") {
    const mine = today.filter((j) => j.requesterId === args.requesterId).length;
    if (mine >= STUDENT_DAILY_LIMIT) {
      throw new ConvexError("You've used today's help. Try the video, or bring it to class.");
    }
  }
  const running = today.find(
    (j) => j.targetId === args.targetId && j.kind === args.kind && j.status === "running",
  );
  if (running) return running._id;
  return await ctx.db.insert("jobs", { ...args, status: "running" });
}

export const finish = internalMutation({
  args: {
    jobId: v.id("jobs"),
    status: v.union(v.literal("done"), v.literal("failed"), v.literal("refused")),
    message: v.optional(v.string()),
    aiOutputId: v.optional(v.id("aiOutputs")),
    resultId: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { jobId, ...rest }) => {
    await ctx.db.patch(jobId, rest);
    return null;
  },
});

// Problems written so far while the AI streams its answer.
export const progress = internalMutation({
  args: { jobId: v.id("jobs"), progress: v.number(), progressOf: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, { jobId, progress, progressOf }) => {
    const job = await ctx.db.get(jobId);
    if (job?.status === "running") await ctx.db.patch(jobId, { progress, progressOf });
    return null;
  },
});

// For internal pipelines (This week's Generate questions) that start AI jobs.
export const startInternal = internalMutation({
  args: { kind: aiKind, targetId: v.string() },
  returns: v.id("jobs"),
  handler: async (ctx, { kind, targetId }) => await startJob(ctx, { kind, requesterId: "teacher", targetId }),
});

export const get = query({
  args: { token: v.string(), jobId: v.id("jobs") },
  handler: async (ctx, { token, jobId }) => {
    const session = await getSession(ctx, token);
    const job = await ctx.db.get(jobId);
    if (!session || !job || job.requesterId !== session.accountId) return null;
    const output = job.aiOutputId ? await ctx.db.get(job.aiOutputId) : null;
    return {
      status: job.status,
      message: job.message ?? null,
      resultId: job.resultId ?? null,
      output: output?.output ?? null,
      latencyMs: output?.latencyMs ?? null,
      startedAt: job._creationTime,
    };
  },
});
