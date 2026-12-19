import { v, ConvexError } from "convex/values";
import { mutation, query, QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import { Doc } from "./_generated/dataModel";
import { requireTeacher } from "./auth";
import { byLesson, weekday, whereLabel } from "./planning";
import { filesFor, isApproved, reviewsFor } from "./review";

// Records (Farbod, 2026-11-14): every planning period is kept. Pick one from
// the list and see what happened: each student's work on the problems, every
// problem with how it went, and every link (PDFs, Google Drive links, videos).
// Nothing here is written by the AI; it's all counted from the tables.

const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;

async function weekOf(ctx: QueryCtx, period: Doc<"planningPeriods">) {
  return (await ctx.db.query("weeks").collect()).find((w) => w.startDate === period.startDate) ?? null;
}

export const periods = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    await requireTeacher(ctx, token);
    const all = await ctx.db.query("planningPeriods").withIndex("by_start").order("desc").collect();
    return all.map((p, i) => ({
      _id: p._id,
      label: `${weekday(p.startDate)} ${md(p.startDate)} – ${weekday(p.endDate)} ${md(p.endDate)}${p.lessonTitle ? ` · ${p.lessonTitle}` : ""}${i === 0 ? " (this week)" : ""}`,
      startDate: p.startDate,
    }));
  },
});

export const period = query({
  args: { token: v.string(), periodId: v.id("planningPeriods") },
  handler: async (ctx, { token, periodId }) => {
    await requireTeacher(ctx, token);
    const p = await ctx.db.get(periodId);
    if (!p) return null;
    const week = await weekOf(ctx, p);
    const qs = week ? await ctx.db.query("questions").withIndex("by_week", (q) => q.eq("weekId", week._id)).collect() : [];
    const packet = qs.filter((q) => !q.createdFor).sort(byLesson);
    const practice = qs.filter((q) => q.createdFor);
    const attempts = (await Promise.all(qs.map((q) => ctx.db.query("attempts").withIndex("by_question", (a) => a.eq("questionId", q._id)).collect()))).flat();

    // Problems: how each one went
    const problems = packet.map((q) => {
      const a = attempts.filter((x) => x.questionId === q._id);
      const students = new Set(a.map((x) => x.studentId as string));
      const firstTry = [...students].map((s) => a.filter((x) => x.studentId === s).sort((x, y) => x._creationTime - y._creationTime)[0]);
      const right = [...students].filter((s) => a.some((x) => x.studentId === s && x.result === "correct")).length;
      return {
        _id: q._id,
        where: whereLabel(q) ?? (q.setting === "homework" ? "Homework" : "Classwork"),
        prompt: q.prompt.split(/\n○ /)[0],
        status: q.status,
        studentsTried: students.size,
        tries: a.length,
        rightFirstTry: firstTry.filter((x) => x?.result === "correct").length,
        rightInTheEnd: right,
      };
    });

    // Students: what each one did
    const studentIds = [...new Set([...attempts.map((a) => a.studentId as string), ...practice.map((q) => q.createdFor as string)])];
    const students = await Promise.all(
      studentIds.map(async (id) => {
        const s = await ctx.db.get(id as any) as Doc<"students"> | null;
        const a = attempts.filter((x) => x.studentId === id);
        const byQ = new Map<string, Doc<"attempts">[]>();
        for (const x of a) byQ.set(x.questionId, [...(byQ.get(x.questionId) ?? []), x]);
        const last = a.reduce((t, x) => Math.max(t, x._creationTime), 0);
        return {
          _id: id,
          name: s?.displayName ?? "A student",
          section: s?.section ?? "",
          problemsTried: byQ.size,
          tries: a.length,
          correct: [...byQ.values()].filter((xs) => xs.some((x) => x.result === "correct")).length,
          notYet: [...byQ.values()].filter((xs) => !xs.some((x) => x.result === "correct") && xs.some((x) => x.result === "incorrect")).length,
          teacherWillCheck: [...byQ.values()].filter((xs) => xs.every((x) => x.result === "unsure")).length,
          practiceAsked: practice.filter((q) => q.createdFor === id).length,
          lastActive: last || null,
        };
      }),
    );
    students.sort((a, b) => a.section.localeCompare(b.section) || a.name.localeCompare(b.name));

    // Links: PDFs, Google Drive links, videos
    const docs = await ctx.db.query("documents").withIndex("by_period", (q) => q.eq("periodId", periodId)).collect();
    const pdfs = await Promise.all(
      docs
        .filter((d) => d.kind !== "day_zip")
        .sort((a, b) => (a.date ?? "").localeCompare(b.date ?? "") || a.fileName.localeCompare(b.fileName))
        .map(async (d) => ({ day: d.date ? `${weekday(d.date)} ${md(d.date)}` : "Whole week", name: d.fileName, approved: d.approved, url: await ctx.storage.getUrl(d.storageId) })),
    );
    const links = await ctx.db.query("weekLinks").withIndex("by_period", (q) => q.eq("periodId", periodId)).collect();
    const drive = links
      .filter((l) => l.kind !== "video")
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((l) => ({ day: l.date ? `${weekday(l.date)} ${md(l.date)}` : "Whole week", kind: l.kind, url: l.url, check: l.check }));
    const resources = (await Promise.all(packet.map((q) => ctx.db.query("resources").withIndex("by_question", (r) => r.eq("questionId", q._id)).collect()))).flat();
    const videos = [
      ...links.filter((l) => l.kind === "video").map((l) => ({ title: l.title ?? "Video", url: l.url, from: "For the whole week" })),
      ...resources.filter((r) => r.status === "approved").map((r) => ({ title: r.title, url: r.url, from: "Linked to a question" })),
    ];

    // Overview
    const plans = (await ctx.db.query("dayPlans").withIndex("by_period", (q) => q.eq("periodId", periodId)).collect()).filter((x) => x.status !== "rejected");
    let files = 0, filesOk = 0;
    for (const pl of plans) {
      const r = await reviewsFor(ctx, pl._id);
      for (const f of await filesFor(ctx, pl)) {
        files++;
        if (isApproved(r, f.kind, f.profile)) filesOk++;
      }
    }
    const monday = await ctx.db.query("mondayMessages").withIndex("by_period", (q) => q.eq("periodId", periodId)).order("desc").first();
    return {
      overview: {
        dates: `${weekday(p.startDate)} ${md(p.startDate)} – ${weekday(p.endDate)} ${md(p.endDate)}`,
        quiz: p.quizDate ? `${weekday(p.quizDate)} ${md(p.quizDate)}` : null,
        lesson: p.lessonTitle ?? null,
        standard: p.standardCode ? `${p.standardCode}: ${p.standardText ?? ""}` : null,
        days: plans.length,
        questions: packet.length,
        questionsApproved: packet.filter((q) => q.status === "approved").length,
        files,
        filesApproved: filesOk,
        studentsActive: students.length,
        tries: attempts.filter((a) => packet.some((q) => q._id === a.questionId)).length,
        mondayMessage: monday?.status ?? "not written",
      },
      students,
      problems,
      links: { pdfs, drive, videos },
    };
  },
});

// A video link for a week (Khan Academy, YouTube…): kept in the records.
export const addVideo = mutation({
  args: { token: v.string(), periodId: v.id("planningPeriods"), title: v.string(), url: v.string() },
  returns: v.null(),
  handler: async (ctx, { token, periodId, title, url }) => {
    await requireTeacher(ctx, token);
    if (!/^https:\/\/\S+$/.test(url.trim())) throw new ConvexError("Paste the whole link, starting with https://");
    const id = await ctx.db.insert("weekLinks", { periodId, date: "", kind: "video", title: title.trim().slice(0, 120) || "Video", url: url.trim(), check: "checking" });
    await ctx.scheduler.runAfter(0, internal.monday.checkLink, { linkId: id });
    return null;
  },
});

// The week's videos, for the Planning page: each new week needs its own, since
// they're picked for its skill. Students see them ranked by what they're working on.
export const videos = query({
  args: { token: v.string(), periodId: v.id("planningPeriods") },
  handler: async (ctx, { token, periodId }) => {
    await requireTeacher(ctx, token);
    const links = await ctx.db.query("weekLinks").withIndex("by_period", (q) => q.eq("periodId", periodId)).collect();
    return links.filter((l) => l.kind === "video").map((l) => ({ _id: l._id, title: l.title ?? "Video", url: l.url, check: l.check, message: l.message ?? null }));
  },
});

export const removeVideo = mutation({
  args: { token: v.string(), linkId: v.id("weekLinks") },
  returns: v.null(),
  handler: async (ctx, { token, linkId }) => {
    await requireTeacher(ctx, token);
    const l = await ctx.db.get(linkId);
    if (l && l.kind === "video") await ctx.db.delete(linkId);
    return null;
  },
});
