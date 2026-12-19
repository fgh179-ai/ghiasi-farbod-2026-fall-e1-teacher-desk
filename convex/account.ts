import { v, ConvexError } from "convex/values";
import { mutation, query, QueryCtx } from "./_generated/server";
import { requireTeacher } from "./auth";

// Mr. Farbod's account page: who he is on this site, his classes in counts
// only (from the local roster summary), and what the AI has cost. Nothing
// about any student.

const DEFAULTS = { displayName: "Mr. Farbod", school: "Richmond Charter Academy", gradeSubject: "6th grade math (i-Ready)" };

export async function teacherName(ctx: QueryCtx) {
  return (await ctx.db.query("teacherProfile").first())?.displayName ?? DEFAULTS.displayName;
}

export const me = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    const session = await requireTeacher(ctx, token);
    const p = await ctx.db.query("teacherProfile").first();
    const summary = await ctx.db.query("classSummary").order("desc").first();
    const since = Date.now() - 7 * 86400000;
    const recent = await ctx.db.query("aiOutputs").withIndex("by_creation_time", (q) => q.gt("_creationTime", since)).collect();
    const all = await ctx.db.query("aiOutputs").collect();
    const cost = (rows: typeof all) => Math.round(rows.reduce((t, r) => t + r.estimatedCostUsd, 0) * 100) / 100;
    return {
      profile: {
        displayName: p?.displayName ?? DEFAULTS.displayName,
        fullName: p?.fullName ?? null,
        school: p?.school ?? DEFAULTS.school,
        gradeSubject: p?.gradeSubject ?? DEFAULTS.gradeSubject,
        room: p?.room ?? null,
        contactNote: p?.contactNote ?? null,
      },
      classes: summary
        ? {
            students: summary.students,
            sections: summary.studentsBySection.filter((s) => s.section !== "unknown").length,
            sectionsKnown: summary.studentsBySection.some((s) => s.section !== "unknown"),
            studentsWithIep: summary.studentsWithIep,
            madeAt: summary.madeAt,
          }
        : null,
      ai: { last7Days: cost(recent), callsLast7Days: recent.length, total: cost(all), calls: all.length },
      signedInUntil: session.expiresAt,
    };
  },
});

export const update = mutation({
  args: {
    token: v.string(),
    displayName: v.optional(v.string()),
    fullName: v.optional(v.string()),
    school: v.optional(v.string()),
    gradeSubject: v.optional(v.string()),
    room: v.optional(v.string()),
    contactNote: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { token, ...changes }) => {
    await requireTeacher(ctx, token);
    const clean = Object.fromEntries(Object.entries(changes).filter(([, x]) => x !== undefined).map(([k, x]) => [k, (x as string).trim().slice(0, 200)]));
    if (clean.displayName === "") throw new ConvexError("Your name can't be empty. Families see it, like “Mr. Farbod”.");
    const p = await ctx.db.query("teacherProfile").first();
    if (p) await ctx.db.patch(p._id, clean);
    else await ctx.db.insert("teacherProfile", { ...DEFAULTS, ...clean } as any);
    return null;
  },
});
