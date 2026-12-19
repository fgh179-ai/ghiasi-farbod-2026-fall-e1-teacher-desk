import { v, ConvexError } from "convex/values";
import { action, internalAction, internalMutation, internalQuery, mutation, query, QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import { Doc, Id } from "./_generated/dataModel";
import { requireTeacher } from "./auth";
import { startJob } from "./jobs";
import { latestPeriod } from "./planning";
import { callClaude, run, parseJson, Declined } from "./ai";

// Progress texts (Farbod, 2026-11-14): one short, personal text per student
// for the family, about the student's math this week and their work habits,
// in the family's language. Everything in it comes from counts made here from
// the student's online practice. The AI only turns those counts into a few
// warm sentences and translates them. The AI can't see classroom behavior, so a
// text speaks only of the online practice. Mr. Farbod approves, refines, or
// declines every text. An approved text becomes a card on his Trello board, and
// it is sent from there. Synthetic students only until the school approves in
// writing.

const LANG = v.union(v.literal("en"), v.literal("es"), v.literal("zh"));
const LANG_NAME = { en: "English", es: "Spanish", zh: "Simplified Chinese" } as const;

type Facts = {
  questionsThisWeek: number;
  tried: number;
  rightFirstTry: number;
  rightInTheEnd: number;
  stillWorkingOn: number;
  keptGoingAfterAMistake: number; // wrong first, right later
  totalTries: number;
  askedForExplanations: number;
  askedForMorePractice: number;
  daysActive: number;
  stillWorkingOnExamples: string[]; // the start of up to 2 problems not right yet
};

async function weekOf(ctx: QueryCtx, period: Doc<"planningPeriods">) {
  return (await ctx.db.query("weeks").collect()).find((w) => w.startDate === period.startDate) ?? null;
}

export async function factsFor(ctx: QueryCtx, student: Doc<"students">, period: Doc<"planningPeriods">): Promise<Facts> {
  const week = await weekOf(ctx, period);
  const qs = week ? await ctx.db.query("questions").withIndex("by_week", (q) => q.eq("weekId", week._id)).collect() : [];
  const packet = qs.filter((q) => !q.createdFor && q.status === "approved");
  const mine = qs.filter((q) => q.createdFor === student._id);
  const byQ = new Map<string, Doc<"attempts">[]>();
  for (const q of [...packet, ...mine]) {
    const a = await ctx.db.query("attempts").withIndex("by_student_question", (x) => x.eq("studentId", student._id).eq("questionId", q._id)).collect();
    if (a.length) byQ.set(q._id, a.sort((x, y) => x._creationTime - y._creationTime));
  }
  const lists = [...byQ.values()];
  const since = new Date(period.startDate + "T00:00:00").getTime();
  const explains = (await ctx.db.query("jobs").withIndex("by_creation_time", (q) => q.gt("_creationTime", since)).collect()).filter(
    (j) => j.kind === "explain" && j.requesterId === student._id,
  ).length;
  const notYet = [...byQ.entries()].filter(([, a]) => !a.some((x) => x.result === "correct") && a.some((x) => x.result === "incorrect"));
  const prompt = (id: string) => (qs.find((q) => q._id === id)?.prompt ?? "").split(/\n○ /)[0].slice(0, 70);
  return {
    questionsThisWeek: packet.length,
    tried: lists.length,
    rightFirstTry: lists.filter((a) => a[0].result === "correct").length,
    rightInTheEnd: lists.filter((a) => a.some((x) => x.result === "correct")).length,
    stillWorkingOn: notYet.length,
    keptGoingAfterAMistake: lists.filter((a) => a[0].result === "incorrect" && a.some((x) => x.result === "correct")).length,
    totalTries: lists.reduce((t, a) => t + a.length, 0),
    askedForExplanations: explains,
    askedForMorePractice: mine.length,
    daysActive: new Set(lists.flat().map((x) => new Date(x._creationTime).toISOString().slice(0, 10))).size,
    stillWorkingOnExamples: notYet.slice(0, 2).map(([id]) => prompt(id)),
  };
}

export const list = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    await requireTeacher(ctx, token);
    const period = await latestPeriod(ctx);
    if (!period) return { period: null, trello: false, students: [] };
    const students = await ctx.db.query("students").collect();
    const rows = await Promise.all(
      students.map(async (s) => {
        const family = await ctx.db.get(s.familyId);
        const texts = (await ctx.db.query("progressTexts").withIndex("by_student", (q) => q.eq("studentId", s._id)).collect()).filter((t) => t.periodId === period._id);
        const t = texts.sort((a, b) => b._creationTime - a._creationTime)[0] ?? null;
        const job = t ? await ctx.db.query("jobs").withIndex("by_target", (q) => q.eq("targetId", t._id)).order("desc").first() : null;
        return {
          studentId: s._id,
          name: s.displayName,
          section: s.section,
          family: family?.displayName ?? "",
          familyLanguage: family?.preferredLanguage ?? "en",
          facts: await factsFor(ctx, s, period),
          text: t && { _id: t._id, status: t.status, language: t.language, text: t.text ?? null, textEn: t.textEn ?? null, trelloUrl: t.trelloUrl ?? null, message: t.message ?? null },
          job: job ? { status: job.status, message: job.message ?? null, startedAt: job._creationTime } : null,
        };
      }),
    );
    rows.sort((a, b) => a.section.localeCompare(b.section) || a.name.localeCompare(b.name));
    return {
      period: { _id: period._id, startDate: period.startDate, endDate: period.endDate, lessonTitle: period.lessonTitle ?? null },
      trello: !!(process.env.TRELLO_KEY && process.env.TRELLO_TOKEN && process.env.TRELLO_LIST_ID),
      students: rows,
    };
  },
});

// Write (or rewrite) the text for some students, or all of them.
export const draft = mutation({
  args: { token: v.string(), studentIds: v.optional(v.array(v.id("students"))), language: v.optional(LANG) },
  returns: v.number(),
  handler: async (ctx, { token, studentIds, language }) => {
    await requireTeacher(ctx, token);
    const period = await latestPeriod(ctx);
    if (!period) throw new ConvexError("Start a planning period first.");
    const students = studentIds ? (await Promise.all(studentIds.map((id) => ctx.db.get(id)))).filter((s): s is Doc<"students"> => !!s) : await ctx.db.query("students").collect();
    for (const s of students) {
      const family = await ctx.db.get(s.familyId);
      const facts = await factsFor(ctx, s, period);
      const id = await ctx.db.insert("progressTexts", { studentId: s._id, periodId: period._id, language: language ?? family?.preferredLanguage ?? "en", facts: JSON.stringify(facts), status: "drafting" });
      const jobId = await startJob(ctx, { kind: "progress_text", requesterId: "teacher", targetId: id });
      await ctx.scheduler.runAfter(0, internal.progress.write, { jobId, textId: id });
    }
    return students.length;
  },
});

export const requestRefine = mutation({
  args: { token: v.string(), textId: v.id("progressTexts"), note: v.string(), language: v.optional(LANG) },
  returns: v.null(),
  handler: async (ctx, { token, textId, note, language }) => {
    await requireTeacher(ctx, token);
    const t = await ctx.db.get(textId);
    if (!t) throw new ConvexError("That text no longer exists.");
    if (t.status === "on_trello") throw new ConvexError("This text is already on Trello. Write a new one instead.");
    if (note.trim().length < 3 && !language) throw new ConvexError("Say what to change, like “mention the hard problem” or “shorter”.");
    if (language) await ctx.db.patch(textId, { language });
    await ctx.db.patch(textId, { status: "drafting" });
    const jobId = await startJob(ctx, { kind: "progress_text", requesterId: "teacher", targetId: textId });
    await ctx.scheduler.runAfter(0, internal.progress.write, { jobId, textId, note: note.trim().slice(0, 500) || undefined });
    return null;
  },
});

export const decide = mutation({
  args: { token: v.string(), textId: v.id("progressTexts"), status: v.union(v.literal("approved"), v.literal("declined"), v.literal("draft")) },
  returns: v.null(),
  handler: async (ctx, { token, textId, status }) => {
    await requireTeacher(ctx, token);
    const t = await ctx.db.get(textId);
    if (!t) throw new ConvexError("That text no longer exists.");
    if (t.status === "on_trello") throw new ConvexError("This text is already on Trello.");
    if (status === "approved" && !t.text) throw new ConvexError("There's no text to approve yet.");
    await ctx.db.patch(textId, { status });
    return null;
  },
});

export const context = internalQuery({
  args: { textId: v.id("progressTexts") },
  handler: async (ctx, { textId }) => {
    const t = await ctx.db.get(textId);
    if (!t) return null;
    const s = await ctx.db.get(t.studentId);
    const family = s ? await ctx.db.get(s.familyId) : null;
    const period = await ctx.db.get(t.periodId);
    return { t, student: s, family, period };
  },
});

export const save = internalMutation({
  args: { textId: v.id("progressTexts"), aiOutputId: v.id("aiOutputs"), text: v.string(), textEn: v.string(), note: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { textId, aiOutputId, text, textEn, note }) => {
    const t = await ctx.db.get(textId);
    if (!t) return null;
    if (t.text && note)
      await ctx.db.insert("corrections", { aiOutputId, targetTable: "progressTexts", targetId: textId, field: "text", originalValue: t.text, correctedValue: text, reasonTag: "other", note: `Refined by the AI from Mr. Farbod's note: ${note}`, correctedAt: Date.now() });
    await ctx.db.patch(textId, { text, textEn, aiOutputId, status: "draft", message: undefined });
    return null;
  },
});

export const failed = internalMutation({
  args: { textId: v.id("progressTexts"), message: v.string() },
  returns: v.null(),
  handler: async (ctx, { textId, message }) => {
    const t = await ctx.db.get(textId);
    if (t) await ctx.db.patch(textId, { status: t.text ? "draft" : "failed", message });
    return null;
  },
});

const TEXT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["text", "textEn", "cannot", "why"],
  properties: { text: { type: "string" }, textEn: { type: "string" }, cannot: { type: "boolean" }, why: { type: "string" } },
};

export const write = internalAction({
  args: { jobId: v.id("jobs"), textId: v.id("progressTexts"), note: v.optional(v.string()) },
  handler: async (ctx, { jobId, textId, note }) => {
    const c = await ctx.runQuery(internal.progress.context, { textId });
    if (!c || !c.student || !c.period) {
      await ctx.runMutation(internal.jobs.finish, { jobId, status: "failed", message: "That student or week no longer exists." });
      return;
    }
    const { student, period, family } = c;
    const lang = LANG_NAME[c.t.language];
    await run(
      ctx,
      jobId,
      { kind: "progress_text", requestedBy: "teacher", requesterId: "teacher", inputRefs: [textId], promptVersion: "progress-text-v1" },
      () =>
        callClaude({
          system: "You write short, warm text messages from a sixth-grade math teacher, Mr. Farbod, to a student's family.",
          effort: "low",
          maxTokens: 2000,
          schema: TEXT_SCHEMA,
          content: [
            {
              type: "text",
              text:
                `Write one text message to ${family?.displayName ?? "the family"} about ${student.displayName}'s math this week.\n` +
                `This week's skill: ${period.standardKid ?? period.lessonTitle ?? ""}\n` +
                `What ${student.displayName} did in the online practice this week (counted by the app):\n${c.t.facts}\n\n` +
                (c.t.text && note ? `The text now:\n${c.t.text}\n\nMr. Farbod's note on what to change:\n<note>\n${note}\n</note>\n\n` : "") +
                `Rules:\n` +
                `- text: in ${lang}, at most 300 characters, so it fits a phone text. textEn: the same message in English, for Mr. Farbod to read.\n` +
                `- One sentence on the math (what went well, or what to practice, naming the skill in plain words), and one sentence on work habits as seen in the online practice (for example kept trying after a mistake, asked for an explanation, practiced on several days). Say "in the online practice".\n` +
                `- Use only the counts above. Never invent a grade, percent, score, or anything about behavior in class; the app can't see the classroom.\n` +
                `- If the student did nothing yet this week, say so kindly and invite the family to help them start.\n` +
                `- Plain words a parent understands, no jargon. End with "– Mr. Farbod".\n` +
                `- If you can't write it from these counts, set cannot to true and say why.`,
            },
          ],
        }),
      async (r, aiOutputId) => {
        const d = parseJson<any>(r.text);
        if (d.cannot) throw new Declined(d.why || "The AI couldn't write this text from the counts.");
        const text = String(d.text ?? "").trim();
        if (!text) throw new Declined("The AI returned an empty text.");
        await ctx.runMutation(internal.progress.save, { textId, aiOutputId, text, textEn: String(d.textEn ?? text).trim(), note });
        return { message: `Written (${text.length} characters). Read it, then approve, refine, or decline.` };
      },
    );
    const job = await ctx.runQuery(internal.progress.jobFor, { jobId });
    if (job && job.status !== "done") await ctx.runMutation(internal.progress.failed, { textId, message: job.message ?? "The AI couldn't write this text." });
  },
});

export const jobFor = internalQuery({ args: { jobId: v.id("jobs") }, handler: async (ctx, { jobId }) => await ctx.db.get(jobId) });

export const forTrello = internalQuery({
  args: { token: v.string(), textId: v.id("progressTexts") },
  handler: async (ctx, { token, textId }) => {
    await requireTeacher(ctx, token);
    const t = await ctx.db.get(textId);
    if (!t) return null;
    const s = await ctx.db.get(t.studentId);
    return { t, name: s?.displayName ?? "A student" };
  },
});

export const markOnTrello = internalMutation({
  args: { textId: v.id("progressTexts"), url: v.string() },
  returns: v.null(),
  handler: async (ctx, { textId, url }) => {
    await ctx.db.patch(textId, { status: "on_trello", trelloUrl: url });
    return null;
  },
});

// An approved text becomes a card on Mr. Farbod's Trello list. Trello keeps it
// for him to send; Trello itself doesn't text anyone.
export const sendToTrello = action({
  args: { token: v.string(), textId: v.id("progressTexts") },
  handler: async (ctx, { token, textId }) => {
    const c = await ctx.runQuery(internal.progress.forTrello, { token, textId });
    if (!c) throw new ConvexError("That text no longer exists.");
    if (c.t.status !== "approved") throw new ConvexError("Approve the text first. Only approved texts go to Trello.");
    const key = process.env.TRELLO_KEY, tok = process.env.TRELLO_TOKEN, list = process.env.TRELLO_LIST_ID;
    if (!key || !tok || !list) throw new ConvexError("Trello isn't connected yet. Add TRELLO_KEY, TRELLO_TOKEN, and TRELLO_LIST_ID to the Convex settings.");
    const lang = LANG_NAME[c.t.language];
    const params = new URLSearchParams({
      key, token: tok, idList: list, pos: "bottom",
      name: `${c.name} · progress text (${lang})`,
      desc: `${c.t.text}\n\n---\nIn English: ${c.t.textEn ?? c.t.text}\n\nApproved by Mr. Farbod in Teacher Desk. Sample student data.`,
    });
    let res: Response;
    try {
      res = await fetch(`https://api.trello.com/1/cards?${params}`, { method: "POST", headers: { Accept: "application/json" } });
    } catch {
      throw new ConvexError("Trello couldn't be reached. Try again in a minute.");
    }
    if (res.status === 401) throw new ConvexError("Trello turned down the key or token. Make a new token and save it again.");
    if (res.status === 404 || res.status === 400) throw new ConvexError("Trello couldn't find that list. Check TRELLO_LIST_ID.");
    if (!res.ok) throw new ConvexError(`Trello answered with an error (${res.status}). Try again later.`);
    const card = (await res.json()) as { shortUrl?: string; url?: string };
    const url = card.shortUrl ?? card.url ?? "";
    await ctx.runMutation(internal.progress.markOnTrello, { textId, url });
    return url;
  },
});
