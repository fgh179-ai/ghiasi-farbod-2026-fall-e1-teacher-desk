import { v, ConvexError } from "convex/values";
import { action, internalAction, internalMutation, internalQuery, mutation, query, QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import { Doc, Id } from "./_generated/dataModel";
import { requireTeacher } from "./auth";
import { latestPeriod, loadCalendar, weekday } from "./planning";
import { unapprovedFiles } from "./review";

// The Monday message page (Farbod, 2026-11-14): one general message to all
// families about the week. It links to the Google Drive copies of each day's
// homework, solved homework, student handout, and solved handout (exemplar),
// and lists events and incentives coming up. Every Drive link is opened
// without signing in; a link families can't open is shown as an error and
// blocks approving the message.

const KIND = v.union(v.literal("handout"), v.literal("exemplar"), v.literal("homework"), v.literal("homework_key"), v.literal("week_folder"), v.literal("video"));
type Kind = "handout" | "exemplar" | "homework" | "homework_key" | "week_folder" | "video";
const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
export const KIND_LABEL: Record<Kind, string> = {
  homework_key: "Homework answers (solved homework)",
  homework: "Homework",
  handout: "Student handout",
  exemplar: "Solved student handout (exemplar)",
  week_folder: "The week's folder",
  video: "Video",
};

// Each teaching day and the links it needs: the handout and its solved copy
// every day, and the homework and its answers on days with homework.
async function slots(ctx: QueryCtx, period: Doc<"planningPeriods">) {
  const plans = (await ctx.db.query("dayPlans").withIndex("by_period", (q) => q.eq("periodId", period._id)).collect())
    .filter((p) => p.status !== "rejected")
    .sort((a, b) => a.date.localeCompare(b.date));
  return plans.map((p) => ({
    date: p.date,
    label: `${weekday(p.date)} ${md(p.date)}`,
    kinds: (p.homework.length ? ["homework_key", "homework", "handout", "exemplar"] : ["handout", "exemplar"]) as Kind[],
  }));
}

export async function linkProblems(ctx: QueryCtx, periodId: Id<"planningPeriods">) {
  const period = await ctx.db.get(periodId);
  if (!period) return [];
  const links = await ctx.db.query("weekLinks").withIndex("by_period", (q) => q.eq("periodId", periodId)).collect();
  const out: string[] = [];
  for (const d of await slots(ctx, period)) {
    for (const k of d.kinds) {
      const l = links.find((x) => x.date === d.date && x.kind === k);
      if (!l) out.push(`${d.label} ${KIND_LABEL[k]}: no Google Drive link yet.`);
      else if (l.check === "checking") out.push(`${d.label} ${KIND_LABEL[k]}: still being checked.`);
      else if (l.check !== "public") out.push(`${d.label} ${KIND_LABEL[k]}: ${l.message ?? "families can't open this link."}`);
    }
  }
  return out;
}

export const page = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    await requireTeacher(ctx, token);
    const period = await latestPeriod(ctx);
    if (!period) return { period: null };
    const uploads = await ctx.db.query("uploads").withIndex("by_period", (q) => q.eq("periodId", period._id)).collect();
    const read = (kind: string) => uploads.some((u) => u.kind === kind && u.readStatus === "read");
    const links = await ctx.db.query("weekLinks").withIndex("by_period", (q) => q.eq("periodId", period._id)).collect();
    const days = (await slots(ctx, period)).map((d) => ({
      ...d,
      links: d.kinds.map((k) => {
        const l = links.find((x) => x.date === d.date && x.kind === k);
        return { kind: k, label: KIND_LABEL[k], url: l?.url ?? "", check: l?.check ?? "missing", message: l?.message ?? null };
      }),
    }));
    const folder = links.find((l) => l.kind === "week_folder");
    // Days off from the saved school calendar, from Monday to a week after the quiz
    const cal = await loadCalendar(ctx);
    const until = period.quizDate ?? period.endDate;
    const calendar = [...cal.off.values()]
      .filter((d) => d.date >= period.startDate && d.date <= until)
      .map((d) => ({ date: d.date, label: `${weekday(d.date)} ${md(d.date)}`, text: d.label }));
    const notes = (await ctx.db.query("weekNotes").withIndex("by_period", (q) => q.eq("periodId", period._id)).collect()).map((n) => ({
      _id: n._id,
      kind: n.kind,
      text: n.text,
      date: n.date ?? null,
      label: n.date ? `${weekday(n.date)} ${md(n.date)}` : null,
    }));
    const msgs = await ctx.db.query("mondayMessages").withIndex("by_period", (q) => q.eq("periodId", period._id)).collect();
    const message = msgs.filter((m) => m.status !== "declined").pop() ?? null;
    const job = await ctx.db.query("jobs").withIndex("by_target", (q) => q.eq("targetId", `${period._id}:monday`)).order("desc").first();
    const problems = await linkProblems(ctx, period._id);
    return {
      period: { _id: period._id, startDate: period.startDate, endDate: period.endDate, quizDate: period.quizDate ?? null, lessonTitle: period.lessonTitle ?? null, standardCode: period.standardCode ?? null },
      required: { lesson: read("iready_teacher"), quiz: read("quiz") },
      days,
      folder: folder ? { url: folder.url, check: folder.check, message: folder.message ?? null } : null,
      calendar,
      notes,
      message,
      linkProblems: problems,
      filesWaiting: await unapprovedFiles(ctx, period._id),
      job: job ? { status: job.status, message: job.message ?? null, startedAt: job._creationTime } : null,
    };
  },
});

export const setLink = mutation({
  args: { token: v.string(), periodId: v.id("planningPeriods"), date: v.string(), kind: KIND, url: v.string() },
  returns: v.null(),
  handler: async (ctx, { token, periodId, date, kind, url }) => {
    await requireTeacher(ctx, token);
    const clean = url.trim();
    const old = (await ctx.db.query("weekLinks").withIndex("by_period", (q) => q.eq("periodId", periodId)).collect()).find((l) => l.date === date && l.kind === kind);
    if (!clean) {
      if (old) await ctx.db.delete(old._id);
      return null;
    }
    if (!/^https:\/\/\S+$/.test(clean)) throw new ConvexError("Paste the whole link, starting with https://");
    const id = old ? old._id : await ctx.db.insert("weekLinks", { periodId, date, kind, url: clean, check: "checking" });
    if (old) await ctx.db.patch(old._id, { url: clean, check: "checking", message: undefined });
    await ctx.scheduler.runAfter(0, internal.monday.checkLink, { linkId: id });
    return null;
  },
});

export const recheckAll = mutation({
  args: { token: v.string(), periodId: v.id("planningPeriods") },
  returns: v.null(),
  handler: async (ctx, { token, periodId }) => {
    await requireTeacher(ctx, token);
    for (const l of await ctx.db.query("weekLinks").withIndex("by_period", (q) => q.eq("periodId", periodId)).collect()) {
      await ctx.db.patch(l._id, { check: "checking", message: undefined });
      await ctx.scheduler.runAfter(0, internal.monday.checkLink, { linkId: l._id });
    }
    return null;
  },
});

export const linkFor = internalQuery({
  args: { linkId: v.id("weekLinks") },
  handler: async (ctx, { linkId }) => await ctx.db.get(linkId),
});

export const saveCheck = internalMutation({
  args: { linkId: v.id("weekLinks"), url: v.string(), check: v.union(v.literal("public"), v.literal("private"), v.literal("broken")), message: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { linkId, url, check, message }) => {
    const l = await ctx.db.get(linkId);
    // Only if the link wasn't changed while it was being checked
    if (l && l.url === url) await ctx.db.patch(linkId, { check, message, checkedAt: Date.now() });
    return null;
  },
});

const NOT_PUBLIC = "Families can't open it: it asks them to sign in. In Google Drive: Share → General access → Anyone with the link → Viewer.";

// Opens the link the way a parent's phone would: no Google account, no cookies.
export async function classify(url: string): Promise<{ check: "public" | "private" | "broken"; message?: string }> {
  // YouTube: every page has a "Sign in" link, so ask YouTube's public lookup instead of reading the page.
  let host = "";
  try {
    host = new URL(url).hostname;
  } catch {
    return { check: "broken", message: "This link couldn't be opened. Check that it was copied whole." };
  }
  if (/(^|\.)(youtube\.com|youtu\.be)$/.test(host)) {
    try {
      const o = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url)}`);
      if (o.ok) return { check: "public" };
      if (o.status === 401 || o.status === 403) return { check: "private", message: "This video is private. In YouTube, set it to Public or Unlisted." };
      return { check: "broken", message: "YouTube can't find this video. Copy the link again." };
    } catch {
      return { check: "broken", message: "YouTube couldn't be reached. Try again later." };
    }
  }
  let res: Response;
  try {
    res = await fetch(url, { redirect: "follow", headers: { "User-Agent": "Mozilla/5.0 (link check)" } });
  } catch {
    return { check: "broken", message: "This link couldn't be opened. Check that it was copied whole." };
  }
  const final = new URL(res.url || url);
  const body = res.status < 400 ? (await res.text()).slice(0, 200000) : "";
  const google = /(^|\.)google\.com$/.test(final.hostname);
  if (final.hostname === "accounts.google.com" || (google && (/ServiceLogin|Sign in – Google accounts|Sign in - Google Accounts/i.test(body) || /You need access|Request access/i.test(body))))
    return { check: "private", message: NOT_PUBLIC };
  if (res.status === 404 || res.status === 410) return { check: "broken", message: "This file doesn't exist anymore (404). Copy the link again from Drive." };
  if (res.status === 401 || res.status === 403) return { check: "private", message: NOT_PUBLIC };
  if (res.status >= 400) return { check: "broken", message: `The link answered with an error (${res.status}). Try again later.` };
  const isDrive = /(^|\.)google\.com$/.test(final.hostname);
  return { check: "public", message: isDrive ? undefined : "Opens for everyone, but it isn't a Google Drive link." };
}

export const checkLink = internalAction({
  args: { linkId: v.id("weekLinks") },
  handler: async (ctx, { linkId }) => {
    const l = await ctx.runQuery(internal.monday.linkFor, { linkId });
    if (!l) return;
    const r = await classify(l.url);
    await ctx.runMutation(internal.monday.saveCheck, { linkId, url: l.url, ...r });
  },
});

export const addNote = mutation({
  args: { token: v.string(), periodId: v.id("planningPeriods"), kind: v.union(v.literal("event"), v.literal("incentive")), text: v.string(), date: v.optional(v.string()) },
  returns: v.id("weekNotes"),
  handler: async (ctx, { token, periodId, kind, text, date }) => {
    await requireTeacher(ctx, token);
    const clean = text.trim();
    if (clean.length < 3) throw new ConvexError("Write what's happening, like “Pizza party Friday for everyone who finishes their IXL”.");
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new ConvexError("Use a date like 2026-11-13, or leave it empty.");
    return await ctx.db.insert("weekNotes", { periodId, kind, text: clean.slice(0, 300), date: date || undefined });
  },
});

export const removeNote = mutation({
  args: { token: v.string(), noteId: v.id("weekNotes") },
  returns: v.null(),
  handler: async (ctx, { token, noteId }) => {
    await requireTeacher(ctx, token);
    await ctx.db.delete(noteId);
    return null;
  },
});

// For tests: classify a URL without saving anything.
export const tryLink = action({
  args: { token: v.string(), url: v.string() },
  handler: async (ctx, { token, url }) => {
    const me = await ctx.runQuery(internal.monday.isTeacher, { token });
    if (!me) throw new ConvexError("Please sign in as the teacher.");
    return await classify(url);
  },
});

export const isTeacher = internalQuery({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    try {
      await requireTeacher(ctx, token);
      return true;
    } catch {
      return false;
    }
  },
});
