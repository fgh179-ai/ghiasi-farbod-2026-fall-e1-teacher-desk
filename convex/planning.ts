import { v, ConvexError } from "convex/values";
import { mutation, query, internalMutation, internalQuery, QueryCtx, MutationCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import { Doc, Id } from "./_generated/dataModel";
import { requireTeacher } from "./auth";
import { startJob } from "./jobs";
import { calendarKind, instructionKind, planItem, reasonTag, stepRole, uploadKind } from "./schema";
import { linkProblems } from "./monday";
import { chantOf, chantProblems, DEFAULT_OPERATION_WORDS, operationWordsIn, OpWords, parseOperationWords, roleFromName, rolesOf, walkFor, workFor } from "./mathLayout";
import { filesFor, resetFiles, unapprovedFiles } from "./review";

// Planning a period, from one i-Ready standards quiz to the next (Milestone 2,
// Experiences 2 and 3). The AI reads the calendar, the solved i-Ready lesson
// and the quiz, and drafts each teaching day. Everything else here is plain
// code: the planning lock, which days are school days, the rule checks against
// the saved instructions, and quiz coverage. None of it asks the AI whether
// the AI was right.

// ---------- Dates ----------

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function toDate(d: string) {
  return new Date(`${d}T12:00:00Z`);
}
function iso(d: Date) {
  return d.toISOString().slice(0, 10);
}
export function addDays(d: string, n: number) {
  const x = toDate(d);
  x.setUTCDate(x.getUTCDate() + n);
  return iso(x);
}
export function weekday(d: string) {
  return WEEKDAYS[toDate(d).getUTCDay()];
}
export function todayIso() {
  // Eastern-ish is close enough for a reminder; the school is in California.
  return iso(new Date(Date.now() - 8 * 60 * 60 * 1000));
}

type CalendarInfo = {
  coversFrom?: string;
  coversUntil?: string;
  off: Map<string, Doc<"calendarDays">>; // confirmed days with no school
  unconfirmed: number;
};

export async function loadCalendar(ctx: QueryCtx): Promise<CalendarInfo & { upload: Doc<"uploads"> | null }> {
  const uploads = await ctx.db
    .query("uploads")
    .withIndex("by_kind", (q) => q.eq("kind", "school_calendar"))
    .order("desc")
    .collect();
  const upload = uploads.find((u) => u.readStatus === "read") ?? uploads[0] ?? null;
  const off = new Map<string, Doc<"calendarDays">>();
  let unconfirmed = 0;
  if (upload) {
    const days = await ctx.db
      .query("calendarDays")
      .withIndex("by_upload", (q) => q.eq("uploadId", upload._id))
      .collect();
    for (const d of days) {
      if (!d.confirmed) unconfirmed++;
      if (d.confirmed && (d.kind === "day_off" || d.kind === "pd_day")) off.set(d.date, d);
    }
  }
  return { upload, coversFrom: upload?.coversFrom, coversUntil: upload?.coversUntil, off, unconfirmed };
}

export function isSchoolDay(cal: CalendarInfo, date: string) {
  const wd = weekday(date);
  if (wd === "Sat" || wd === "Sun") return false;
  if (cal.coversFrom && date < cal.coversFrom) return false;
  if (cal.coversUntil && date > cal.coversUntil) return false;
  return !cal.off.has(date);
}

export function teachingDays(cal: CalendarInfo, start: string, end: string) {
  const days: string[] = [];
  for (let d = start; d <= end; d = addDays(d, 1)) if (isSchoolDay(cal, d)) days.push(d);
  return days;
}

// The school day before this one, and whether a day off sits between them.
function previousSchoolDay(cal: CalendarInfo, date: string) {
  let skippedOff = false;
  for (let i = 1; i < 30; i++) {
    const d = addDays(date, -i);
    if (isSchoolDay(cal, d)) return { date: d, skippedOff };
    if (cal.off.has(d)) skippedOff = true;
  }
  return { date: null, skippedOff };
}

// ---------- Setup checklist and the planning lock ----------

type Check = { label: string; done: boolean; detail?: string };

export async function setupState(ctx: QueryCtx, period: Doc<"planningPeriods">) {
  const cal = await loadCalendar(ctx);
  const uploads = await ctx.db
    .query("uploads")
    .withIndex("by_period", (q) => q.eq("periodId", period._id))
    .collect();
  const quizTypes = await ctx.db
    .query("quizItemTypes")
    .withIndex("by_period", (q) => q.eq("periodId", period._id))
    .collect();
  const vocab = await ctx.db
    .query("vocabularyTerms")
    .withIndex("by_period", (q) => q.eq("periodId", period._id))
    .collect();

  const hasLesson = uploads.some((u) => u.kind === "iready_teacher");
  const hasQuiz = uploads.some((u) => u.kind === "quiz");
  const calendarCovers =
    !!cal.coversFrom && !!cal.coversUntil && period.startDate >= cal.coversFrom && (period.quizDate ?? period.endDate) <= cal.coversUntil;
  const days = teachingDays(cal, period.startDate, period.endDate);

  const checks: Check[] = [
    {
      label: "School calendar uploaded and every day off confirmed",
      done: !!cal.upload && cal.upload.readStatus === "read" && cal.unconfirmed === 0,
      detail: !cal.upload
        ? "Upload this school year's calendar."
        : cal.upload.readStatus !== "read"
          ? "The calendar hasn't been read yet."
          : cal.unconfirmed
            ? `${cal.unconfirmed} day(s) off still to confirm.`
            : undefined,
    },
    {
      label: "Calendar covers the whole period",
      done: calendarCovers,
      detail: calendarCovers ? undefined : "The period falls outside the saved calendar. Upload the calendar for that school year.",
    },
    {
      label: "i-Ready teacher PDF for this unit uploaded and read",
      done: hasLesson && period.pacing.length > 0,
      detail: !hasLesson ? "Upload the i-Ready teacher version (solved) of this unit." : period.pacing.length ? undefined : "The AI is reading it, or couldn't read it. Upload it again.",
    },
    {
      label: "Quiz PDF uploaded and read",
      done: hasQuiz && quizTypes.length > 0,
      detail: !hasQuiz ? "Upload the quiz PDF." : quizTypes.length ? undefined : "The AI is reading it, or couldn't read it. Upload it again.",
    },
    {
      label: "Quiz date set on a school day after the period",
      done: !!period.quizDate && isSchoolDay(cal, period.quizDate) && period.quizDate > period.endDate,
      detail: !period.quizDate
        ? "Enter the quiz date."
        : !isSchoolDay(cal, period.quizDate)
          ? `${period.quizDate} isn't a school day.`
          : period.quizDate <= period.endDate
            ? "The quiz date must be after the last teaching day."
            : undefined,
    },
    {
      label: "Enough teaching days for the pacing",
      done: period.pacing.length > 0 && days.length >= period.pacing.length,
      detail:
        period.pacing.length === 0
          ? "Read the lesson first."
          : days.length < period.pacing.length
            ? `The lesson needs ${period.pacing.length} days and the period has ${days.length}.`
            : undefined,
    },
  ];
  return { checks, complete: checks.every((c) => c.done), cal, days, uploads, quizTypes, vocab };
}

async function reminders(ctx: QueryCtx) {
  const cal = await loadCalendar(ctx);
  const out: string[] = [];
  const today = todayIso();
  if (!cal.upload) out.push("Upload this school year's calendar so planning can skip days off.");
  else if (cal.coversUntil && today > cal.coversUntil)
    out.push(`The saved calendar ended on ${cal.coversUntil}. Upload next school year's calendar.`);
  else if (cal.coversUntil && today >= addDays(cal.coversUntil, -21))
    out.push(`The school year ends on ${cal.coversUntil}. Upload next year's calendar when the school posts it.`);
  return out;
}

// ---------- Rule checks (no AI) ----------

const ALL_SECTIONS = ["doNow", "iDo", "weDo", "youDo", "exitTicket", "earlyFinishers", "homework"] as const;
const HANDOUT_SECTIONS = ["iDo", "weDo", "youDo", "exitTicket"] as const;
const IREADY_MINUTES = /i-?ready[^.\n]{0,40}\b\d+\s*min|\b\d+\s*min[^.\n]{0,40}i-?ready/i;

function dayText(day: Doc<"dayPlans">) {
  const items = ALL_SECTIONS.flatMap((s) => day[s]);
  return [day.title, day.todaysFocus, day.turnAndTalk, ...items.map((i) => `${i.prompt} ${i.choices.join(" ")}`)].join("\n");
}

export function checkDay(
  day: Doc<"dayPlans">,
  cal: CalendarInfo,
  thinkingSteps: string[],
) {
  const fails: string[] = [];
  if (!isSchoolDay(cal, day.date)) fails.push(`${day.date} isn't a school day on the saved calendar.`);
  if (day.doNow.length === 0) fails.push("No Do Now. Rule 1: every day starts with the fluency Do Now.");
  for (const s of HANDOUT_SECTIONS) {
    day[s].forEach((item, i) => {
      if (item.workLines < 4) fails.push(`${s} ${i + 1}: not enough work space (${item.workLines} lines, needs 4 or more).`);
      if (item.quizItemOrder > 0 && item.steps.length < Math.min(thinkingSteps.length, 5))
        fails.push(`${s} ${i + 1}: the exemplar skips steps (${item.steps.length} of ${thinkingSteps.length} thinking steps).`);
      if (!item.answer.trim()) fails.push(`${s} ${i + 1}: no answer for the exemplar.`);
      // (The Do Now isn't checked: it's spiral review of older skills, with its own steps.)
      const off = item.steps.length ? chantProblems(item.steps, chantOf({ thinkingSteps })) : null;
      if (off) fails.push(`${s} ${i + 1}: ${off}. Refine it so every page shows the same steps.`);
      // Stacking is required: a problem with decimals must have a whole equation the pages can stack
      if (/\d\.\d/.test(item.prompt) && item.steps.length && !workFor(item.steps, item.prompt, chantOf({ thinkingSteps }), item.answer).length)
        fails.push(`${s} ${i + 1}: its steps have no whole equation to stack. Refine it so the solving step writes the equation with every number, like "54.5 × 3.4 = 185.3".`);
      // The worked animation is a general rule (Farbod, 2026-11-21): every problem with a computation has one, with its units
      else if (item.steps.length && walkFor(item.steps, item.prompt, chantOf({ thinkingSteps }), item.answer, item.units) && !item.units?.some((u) => u.unit))
        fails.push(`${s} ${i + 1}: no units for its worked animation. Refine it so the AI writes the unit of each number.`);
    });
  }
  if (day.youDo.length === 0) fails.push("No You Do. Rule 4: students do the math themselves after every example.");
  if (day.homework.length > 0 && day.ixlTonight.length === 0) fails.push("Homework has no IXL code yet. Enter tonight's code.");
  if (IREADY_MINUTES.test(dayText(day))) fails.push('Mentions i-Ready minutes. Homework never says "i-Ready: 15 minutes every day."');
  const prev = previousSchoolDay(cal, day.date);
  if (prev.skippedOff && /yesterday/i.test(dayText(day)))
    fails.push(`Says "yesterday", but the day before ${day.date} was a day off. Say "last class" instead.`);
  return fails;
}

export function coverage(days: Doc<"dayPlans">[], quizTypes: Doc<"quizItemTypes">[], quizDate?: string) {
  return quizTypes
    .sort((a, b) => a.order - b.order)
    .map((t) => {
      const count = days
        .filter((d) => d.status !== "rejected" && (!quizDate || d.date < quizDate))
        .flatMap((d) => ALL_SECTIONS.flatMap((s) => d[s]))
        .filter((i) => i.quizItemOrder === t.order).length;
      return { order: t.order, skill: t.skill, count, enough: count >= 2 };
    });
}

// ---------- Queries ----------

// The newest week planned.
export async function newestPeriod(ctx: QueryCtx) {
  return await ctx.db.query("planningPeriods").withIndex("by_start").order("desc").first();
}

// The week the teacher pages show: the newest, or an older week opened from Records.
export async function latestPeriod(ctx: QueryCtx) {
  const profile = await ctx.db.query("teacherProfile").first();
  if (profile?.openPeriodId) {
    const open = await ctx.db.get(profile.openPeriodId);
    if (open) return open;
  }
  return await newestPeriod(ctx);
}

// Bring an older week back on every page (or pass nothing to go back to the newest).
// Nothing is copied or changed: its questions, files, messages, versions, and frozen
// instructions are all still its own. Students and families see it too if it was shown to them.
export const openWeek = mutation({
  args: { token: v.string(), periodId: v.optional(v.id("planningPeriods")) },
  returns: v.null(),
  handler: async (ctx, { token, periodId }) => {
    await requireTeacher(ctx, token);
    const newest = await newestPeriod(ctx);
    const target = periodId && periodId !== newest?._id ? periodId : undefined;
    const profile = await ctx.db.query("teacherProfile").first();
    if (profile) await ctx.db.patch(profile._id, { openPeriodId: target });
    else if (target) await ctx.db.insert("teacherProfile", { displayName: "Mr. Farbod", school: "Richmond Charter Academy", gradeSubject: "Grade 6 math", openPeriodId: target });
    return null;
  },
});

export const weekShown = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    await requireTeacher(ctx, token);
    const newest = await newestPeriod(ctx);
    const shown = await latestPeriod(ctx);
    const shownWeek = shown ? (await ctx.db.query("weeks").collect()).find((w) => w.startDate === shown.startDate) : null;
    const familiesToo = !!shownWeek && shownWeek.status === "published";
    return { older: !!shown && !!newest && shown._id !== newest._id, familiesToo, familiesNote: familiesToo ? "Students and families see this week too, until you go back to the newest." : "Students and families keep seeing the week you last showed them: this week was never shown to them.", shown: shown && { _id: shown._id, startDate: shown.startDate, endDate: shown.endDate, title: shown.lessonTitle ?? shown.title }, newest: newest && { _id: newest._id, startDate: newest.startDate, title: newest.lessonTitle ?? newest.title } };
  },
});

export const overview = query({
  args: { token: v.string(), periodId: v.optional(v.id("planningPeriods")) },
  handler: async (ctx, { token, periodId }) => {
    await requireTeacher(ctx, token);
    const period = periodId ? await ctx.db.get(periodId) : await latestPeriod(ctx);
    const rem = await reminders(ctx);
    if (!period) return { period: null, reminders: rem };
    const s = await setupState(ctx, period);
    const plans = await ctx.db
      .query("dayPlans")
      .withIndex("by_period", (q) => q.eq("periodId", period._id))
      .collect();
    const offDays = [...s.cal.off.values()]
      .filter((d) => d.date >= period.startDate && d.date <= (period.quizDate ?? period.endDate))
      .map((d) => ({ date: d.date, weekday: weekday(d.date), label: d.label }));
    const days = s.days.map((date, i) => {
      const plan = plans.find((p) => p.date === date && p.status !== "rejected") ?? null;
      const pace = period.pacing[i];
      return {
        date,
        weekday: weekday(date),
        lessonDay: pace?.day ?? null,
        lessonTitle: pace?.title ?? "No lesson day left in the pacing",
        planId: plan?._id ?? null,
        status: plan?.status ?? "not_drafted",
        checks: plan ? checkDay(plan, s.cal, period.thinkingSteps) : [],
      };
    });
    const job = await ctx.db
      .query("jobs")
      .withIndex("by_target", (q) => q.eq("targetId", period._id))
      .order("desc")
      .first();
    const dayJobs = await Promise.all(
      s.days.map((d) => ctx.db.query("jobs").withIndex("by_target", (q) => q.eq("targetId", `${period._id}:${d}`)).order("desc").first()),
    );
    const draftingDays = s.days.filter((_, i) => dayJobs[i]?.status === "running");
    const failedDays = s.days
      .map((d, i) => ({ date: d, job: dayJobs[i] }))
      .filter((x) => x.job && (x.job.status === "failed" || x.job.status === "refused") && !plans.some((p) => p.date === x.date && p._creationTime > x.job!._creationTime))
      .map((x) => ({ date: x.date, message: x.job!.message ?? "The draft didn't finish." }));
    return {
      draftingDays,
      failedDays,
      period,
      reminders: rem,
      checklist: s.checks,
      planningUnlocked: s.complete,
      days,
      offDays,
      coverage: coverage(plans, s.quizTypes, period.quizDate),
      quizTypes: s.quizTypes.sort((a, b) => a.order - b.order),
      vocabulary: s.vocab,
      uploads: s.uploads.map((u) => ({ _id: u._id, kind: u.kind, fileName: u.fileName, readStatus: u.readStatus, readMessage: u.readMessage, exampleDate: u.exampleDate })),
      calendar: s.cal.upload
        ? { fileName: s.cal.upload.fileName, readStatus: s.cal.upload.readStatus, coversFrom: s.cal.coversFrom, coversUntil: s.cal.coversUntil, unconfirmed: s.cal.unconfirmed }
        : null,
      lastJob: job ? { kind: job.kind, status: job.status, message: job.message } : null,
    };
  },
});

export const calendarDays = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    await requireTeacher(ctx, token);
    const cal = await loadCalendar(ctx);
    if (!cal.upload) return [];
    const days = await ctx.db
      .query("calendarDays")
      .withIndex("by_upload", (q) => q.eq("uploadId", cal.upload!._id))
      .collect();
    return days.sort((a, b) => a.date.localeCompare(b.date)).map((d) => ({ ...d, weekday: weekday(d.date) }));
  },
});

export const dayPlan = query({
  args: { token: v.string(), planId: v.id("dayPlans") },
  handler: async (ctx, { token, planId }) => {
    await requireTeacher(ctx, token);
    const plan = await ctx.db.get(planId);
    if (!plan) return null;
    const period = await ctx.db.get(plan.periodId);
    if (!period) return null;
    const cal = await loadCalendar(ctx);
    const vocab = await ctx.db
      .query("vocabularyTerms")
      .withIndex("by_period", (q) => q.eq("periodId", period._id))
      .collect();
    return {
      plan,
      period,
      vocabulary: vocab.filter((t) => t.confirmed),
      checks: checkDay(plan, cal, period.thinkingSteps),
      weekday: weekday(plan.date),
      // The stacked work for each problem, as on the printed exemplar and the
      // This week cards (section → one list per problem).
      work: Object.fromEntries(ALL_SECTIONS.map((sec) => [sec, plan[sec].map((it) => workFor(it.steps, it.prompt, chantOf(period), it.answer))])),
      // The job of each step (from this week's thinking steps), which sets its color on every page
      roles: Object.fromEntries(ALL_SECTIONS.map((sec) => [sec, plan[sec].map((it) => rolesOf(it.steps, chantOf(period)))])),
      // The operation words in each problem (the saved ground rule), bolded on the card
      opWords: await (async () => {
        const words = await opWordList(ctx, period);
        return Object.fromEntries(ALL_SECTIONS.map((sec) => [sec, plan[sec].map((it) => operationWordsIn(it.prompt, workFor(it.steps, it.prompt, chantOf(period), it.answer), words))]));
      })(),
      // Mr. Farbod's review of each You Do, Exit Ticket, and homework problem
      review: await (async () => {
        const qs = (await ctx.db.query("questions").collect()).filter((q) => q.planId === plan._id);
        return Object.fromEntries(qs.map((q) => [q.sourcePage!.split(":").slice(2).join(":"), q.status]));
      })(),
    };
  },
});

export const instructions = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    await requireTeacher(ctx, token);
    const all = await ctx.db.query("planningInstructions").collect();
    return all.filter((i) => i.active).sort((a, b) => a.kind.localeCompare(b.kind));
  },
});

// ---------- Setup mutations ----------

export const createPeriod = mutation({
  args: { token: v.string(), title: v.optional(v.string()), startDate: v.string(), endDate: v.optional(v.string()), quizDate: v.optional(v.string()) },
  returns: v.id("planningPeriods"),
  handler: async (ctx, { token, ...given }) => {
    await requireTeacher(ctx, token);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(given.startDate) || (given.quizDate && !/^\d{4}-\d{2}-\d{2}$/.test(given.quizDate)))
      throw new ConvexError("Write dates like 2026-11-30.");
    if (!given.endDate && !given.quizDate) throw new ConvexError("Enter the quiz date.");
    let endDate = given.endDate;
    if (!endDate) {
      // The last school day before the quiz, from the saved calendar.
      const cal = await loadCalendar(ctx);
      const days = teachingDays(cal, given.startDate, addDays(given.quizDate!, -1));
      if (!days.length) throw new ConvexError("There are no school days between the first day and the quiz on the saved calendar.");
      endDate = days[days.length - 1];
    }
    const p = { title: given.title ?? `${given.startDate} to ${endDate}${given.quizDate ? ` (quiz ${given.quizDate.slice(5)})` : ""}`, startDate: given.startDate, endDate, quizDate: given.quizDate };
    const existing = await ctx.db
      .query("planningPeriods")
      .withIndex("by_start", (q) => q.eq("startDate", p.startDate))
      .first();
    if (existing) {
      await ctx.db.patch(existing._id, { title: p.title, endDate: p.endDate, quizDate: p.quizDate ?? existing.quizDate, datesLocked: true });
      return existing._id;
    }
    return await ctx.db.insert("planningPeriods", {
      ...p,
      datesLocked: true, // typed in by Mr. Farbod
      kidObjectives: [],
      pacing: [],
      thinkingSteps: [],
      ixlWeekCodes: [],
      lessonConfirmed: false,
      quizConfirmed: false,
      vocabConfirmed: false,
      targetProficiency: 80,
      status: "setup",
    });
  },
});

export const addUpload = mutation({
  args: {
    token: v.string(),
    kind: uploadKind,
    fileName: v.string(),
    storageId: v.optional(v.id("_storage")),
    pageImages: v.optional(v.array(v.id("_storage"))),
    text: v.optional(v.string()),
    periodId: v.optional(v.id("planningPeriods")),
    exampleDate: v.optional(v.string()),
  },
  returns: v.id("uploads"),
  handler: async (ctx, { token, ...u }) => {
    await requireTeacher(ctx, token);
    // Re-uploading the same file for the same period replaces it.
    const same = (await ctx.db.query("uploads").withIndex("by_kind", (q) => q.eq("kind", u.kind)).collect()).find(
      (x) => x.fileName === u.fileName && x.periodId === u.periodId,
    );
    let id: Id<"uploads">;
    if (same) {
      await ctx.db.patch(same._id, { ...u, readStatus: "not_read", readMessage: undefined });
      id = same._id;
    } else {
      const isExample = u.kind.startsWith("example_") || u.kind === "iready_student";
      id = await ctx.db.insert("uploads", { ...u, readStatus: isExample ? "read" : "not_read" });
    }
    // Both PDFs in a new week: it plans itself
    if ((u.kind === "iready_teacher" || u.kind === "quiz") && u.periodId) await autoGenerate(ctx, u.periodId);
    return id;
  },
});

// Asks the AI to read one upload: the calendar, the solved lesson, or the quiz.
export const readUpload = mutation({
  args: { token: v.string(), uploadId: v.id("uploads") },
  returns: v.id("jobs"),
  handler: async (ctx, { token, uploadId }) => {
    await requireTeacher(ctx, token);
    const upload = await ctx.db.get(uploadId);
    if (!upload) throw new ConvexError("That file isn't saved.");
    const kind =
      upload.kind === "school_calendar" ? "read_calendar" : upload.kind === "iready_teacher" ? "read_lesson" : upload.kind === "quiz" ? "read_quiz" : null;
    if (!kind) throw new ConvexError("Only the calendar, the solved lesson, and the quiz are read by the AI.");
    const jobId = await startJob(ctx, { kind, requesterId: "teacher", targetId: upload.periodId ?? uploadId });
    await ctx.db.patch(uploadId, { readStatus: "reading", readMessage: undefined });
    const fn = kind === "read_calendar" ? internal.aiPlan.readCalendar : kind === "read_lesson" ? internal.aiPlan.readLesson : internal.aiPlan.readQuiz;
    await ctx.scheduler.runAfter(0, fn, { jobId, uploadId });
    return jobId;
  },
});

export const confirmCalendarDay = mutation({
  args: {
    token: v.string(),
    dayId: v.id("calendarDays"),
    confirmed: v.boolean(),
    date: v.optional(v.string()),
    kind: v.optional(calendarKind),
    label: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { token, dayId, confirmed, ...edits }) => {
    await requireTeacher(ctx, token);
    const day = await ctx.db.get(dayId);
    if (!day) throw new ConvexError("That day isn't on the calendar.");
    for (const [field, value] of Object.entries(edits)) {
      if (value !== undefined && value !== (day as Record<string, unknown>)[field]) {
        await ctx.db.insert("corrections", {
          aiOutputId: day.aiOutputId,
          targetTable: "calendarDays",
          targetId: dayId,
          field,
          originalValue: String((day as Record<string, unknown>)[field]),
          correctedValue: String(value),
          reasonTag: "other",
          note: "Calendar date corrected by Farbod",
          correctedAt: Date.now(),
        });
      }
    }
    const clean = Object.fromEntries(Object.entries(edits).filter(([, x]) => x !== undefined));
    await ctx.db.patch(dayId, { ...clean, confirmed });
    return null;
  },
});

export const confirmAllCalendarDays = mutation({
  args: { token: v.string() },
  returns: v.number(),
  handler: async (ctx, { token }) => {
    await requireTeacher(ctx, token);
    const cal = await loadCalendar(ctx);
    if (!cal.upload) return 0;
    const days = await ctx.db
      .query("calendarDays")
      .withIndex("by_upload", (q) => q.eq("uploadId", cal.upload!._id))
      .collect();
    let n = 0;
    for (const d of days) if (!d.confirmed) { await ctx.db.patch(d._id, { confirmed: true }); n++; }
    await refitWeeks(ctx);
    return n;
  },
});

export const updatePeriod = mutation({
  args: {
    token: v.string(),
    periodId: v.id("planningPeriods"),
    quizDate: v.optional(v.string()),
    swbat: v.optional(v.string()),
    kidObjectives: v.optional(v.array(v.string())),
    fluencySkill: v.optional(v.string()),
    thinkingSteps: v.optional(v.array(v.string())),
    ixlWeekCodes: v.optional(v.array(v.string())),
    lessonConfirmed: v.optional(v.boolean()),
    quizConfirmed: v.optional(v.boolean()),
    vocabConfirmed: v.optional(v.boolean()),
    standardTextEs: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { token, periodId, ...rest }) => {
    await requireTeacher(ctx, token);
    const clean = Object.fromEntries(Object.entries(rest).filter(([, x]) => x !== undefined));
    if (clean.quizConfirmed) {
      const types = await ctx.db.query("quizItemTypes").withIndex("by_period", (q) => q.eq("periodId", periodId)).collect();
      for (const t of types) await ctx.db.patch(t._id, { confirmed: true });
    }
    if (clean.vocabConfirmed) {
      const words = await ctx.db.query("vocabularyTerms").withIndex("by_period", (q) => q.eq("periodId", periodId)).collect();
      for (const w of words) await ctx.db.patch(w._id, { confirmed: true });
    }
    await ctx.db.patch(periodId, clean);
    return null;
  },
});

export const editVocabulary = mutation({
  args: {
    token: v.string(),
    termId: v.id("vocabularyTerms"),
    term: v.string(),
    termEs: v.string(),
    meaning: v.string(),
    example: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, { token, termId, ...t }) => {
    await requireTeacher(ctx, token);
    await ctx.db.patch(termId, { ...t, source: "farbod" });
    return null;
  },
});

export const editInstruction = mutation({
  args: { token: v.string(), kind: instructionKind, text: v.string() },
  returns: v.null(),
  handler: async (ctx, { token, kind, text }) => {
    await requireTeacher(ctx, token);
    const all = await ctx.db.query("planningInstructions").withIndex("by_kind", (q) => q.eq("kind", kind)).collect();
    const current = all.find((i) => i.active);
    if (current) await ctx.db.patch(current._id, { active: false });
    await ctx.db.insert("planningInstructions", {
      kind,
      text,
      version: Math.max(0, ...all.map((i) => i.version)) + 1,
      source: current?.source ?? "farbod",
      active: true,
    });
    return null;
  },
});

// ---------- Planning ----------

export const draftDays = mutation({
  args: { token: v.string(), periodId: v.id("planningPeriods"), dates: v.optional(v.array(v.string())) },
  returns: v.array(v.id("jobs")),
  handler: async (ctx, { token, periodId, dates }) => {
    await requireTeacher(ctx, token);
    const period = await ctx.db.get(periodId);
    if (!period) throw new ConvexError("That period doesn't exist.");
    const sources = await missingSources(ctx, periodId);
    if (sources) throw new ConvexError(sources);
    const s = await setupState(ctx, period);
    if (!s.complete) {
      const missing = s.checks.filter((c) => !c.done).map((c) => c.detail ?? c.label);
      throw new ConvexError(`Planning is locked. Still needed: ${missing.join(" ")}`);
    }
    const running = await Promise.all(
      s.days.map((d) => ctx.db.query("jobs").withIndex("by_target", (q) => q.eq("targetId", `${periodId}:${d}`)).order("desc").first()),
    );
    if (running.some((j) => j?.status === "running")) throw new ConvexError("The days are already being drafted. Wait for them to finish.");
    const jobs: Id<"jobs">[] = [];
    for (let i = 0; i < s.days.length && i < period.pacing.length; i++) {
      const date = s.days[i];
      if (dates && !dates.includes(date)) continue;
      const jobId = await startJob(ctx, { kind: "draft_day", requesterId: "teacher", targetId: `${periodId}:${date}` });
      await ctx.scheduler.runAfter(0, internal.aiPlan.draftDay, { jobId, periodId, date, lessonDay: period.pacing[i].day });
      jobs.push(jobId);
    }
    await ctx.db.patch(periodId, { status: "planning" });
    return jobs;
  },
});

export const setIxlTonight = mutation({
  args: { token: v.string(), planId: v.id("dayPlans"), codes: v.array(v.string()) },
  returns: v.null(),
  handler: async (ctx, { token, planId, codes }) => {
    await requireTeacher(ctx, token);
    const clean = codes.map((c) => c.trim().toUpperCase()).filter(Boolean);
    await ctx.db.patch(planId, { ixlTonight: clean });
    const plan = await ctx.db.get(planId);
    if (plan) {
      const period = await ctx.db.get(plan.periodId);
      if (period) {
        const all = [...new Set([...period.ixlWeekCodes, ...clean])];
        await ctx.db.patch(period._id, { ixlWeekCodes: all });
      }
    }
    return null;
  },
});

const sectionName = v.union(
  v.literal("doNow"),
  v.literal("iDo"),
  v.literal("weDo"),
  v.literal("youDo"),
  v.literal("exitTicket"),
  v.literal("earlyFinishers"),
  v.literal("homework"),
);

// Farbod's edit to one problem. The AI's version stays in aiOutputs, and the
// change is saved as a correction.
export const editItem = mutation({
  args: {
    token: v.string(),
    planId: v.id("dayPlans"),
    section: sectionName,
    index: v.number(),
    item: planItem,
    reasonTag,
    note: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { token, planId, section, index, item, reasonTag: tag, note }) => {
    await requireTeacher(ctx, token);
    const plan = await ctx.db.get(planId);
    if (!plan) throw new ConvexError("That day plan doesn't exist.");
    const list = [...plan[section]];
    const before = list[index];
    if (!before) throw new ConvexError("That problem doesn't exist.");
    list[index] = item;
    await ctx.db.insert("corrections", {
      aiOutputId: plan.aiOutputId,
      targetTable: "dayPlans",
      targetId: planId,
      field: `${section}[${index}]`,
      originalValue: JSON.stringify(before),
      correctedValue: JSON.stringify(item),
      reasonTag: tag,
      note,
      correctedAt: Date.now(),
    });
    await ctx.db.patch(planId, { [section]: list, iepScaffolds: undefined });
    await resetFiles(ctx, planId, section === "homework" ? "homework" : "handout");
    return null;
  },
});

export const reviewDay = mutation({
  args: { token: v.string(), planId: v.id("dayPlans"), decision: v.union(v.literal("approved"), v.literal("rejected"), v.literal("needs_review")) },
  returns: v.null(),
  handler: async (ctx, { token, planId, decision }) => {
    await requireTeacher(ctx, token);
    const plan = await ctx.db.get(planId);
    if (!plan) throw new ConvexError("That day plan doesn't exist.");
    if (decision === "approved") {
      const period = await ctx.db.get(plan.periodId);
      const cal = await loadCalendar(ctx);
      const fails = period ? checkDay(plan, cal, period.thinkingSteps) : [];
      if (fails.length) throw new ConvexError(`Fix these before approving: ${fails.join(" ")}`);
    }
    await ctx.db.patch(planId, { status: decision });
    await syncWeek(ctx, plan.periodId);
    // Approving a day approves its questions still waiting; rejected ones stay out.
    if (decision === "approved") {
      const existing = await ctx.db.query("artifactReviews").withIndex("by_plan", (q) => q.eq("planId", planId)).collect();
      for (const f of await filesFor(ctx, plan)) {
        const r = existing.find((x) => x.kind === f.kind && (x.profile ?? "") === (f.profile ?? ""));
        if (r) await ctx.db.patch(r._id, { status: "approved", reviewedAt: Date.now() });
        else await ctx.db.insert("artifactReviews", { planId, kind: f.kind, profile: f.profile, status: "approved", reviewedAt: Date.now() });
      }
      const qs = (await ctx.db.query("questions").collect()).filter((q) => q.planId === planId && q.status === "needs_review");
      for (const q of qs) await ctx.db.patch(q._id, { status: "approved", reviewedAt: Date.now() });
    }
    return null;
  },
});

// ---------- Internal: used by the AI actions in aiPlan.ts ----------

export const uploadFor = internalQuery({
  args: { uploadId: v.id("uploads") },
  handler: async (ctx, { uploadId }) => await ctx.db.get(uploadId),
});

export const setReadStatus = internalMutation({
  args: { uploadId: v.id("uploads"), readStatus: v.union(v.literal("read"), v.literal("couldnt_read")), readMessage: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { uploadId, ...rest }) => {
    await ctx.db.patch(uploadId, rest);
    return null;
  },
});

export const saveCalendar = internalMutation({
  args: {
    uploadId: v.id("uploads"),
    aiOutputId: v.id("aiOutputs"),
    firstDay: v.string(),
    lastDay: v.string(),
    events: v.array(v.object({ date: v.string(), endDate: v.string(), kind: calendarKind, label: v.string() })),
  },
  returns: v.number(),
  handler: async (ctx, { uploadId, aiOutputId, firstDay, lastDay, events }) => {
    const old = await ctx.db.query("calendarDays").withIndex("by_upload", (q) => q.eq("uploadId", uploadId)).collect();
    for (const d of old) await ctx.db.delete(d._id);
    // Days Mr. Farbod already confirmed on an earlier calendar stay confirmed on this one
    const before = (await ctx.db.query("calendarDays").collect()).filter((d) => d.confirmed && d.uploadId !== uploadId);
    const confirmedBefore = new Set(before.map((d) => `${d.date}|${d.kind}`));
    let n = 0;
    for (const e of events) {
      const end = e.endDate && e.endDate >= e.date ? e.endDate : e.date;
      for (let d = e.date; d <= end; d = addDays(d, 1)) {
        const wd = weekday(d);
        if (wd === "Sat" || wd === "Sun") continue;
        await ctx.db.insert("calendarDays", { date: d, kind: e.kind, label: e.label, source: "ai", confirmed: confirmedBefore.has(`${d}|${e.kind}`), uploadId, aiOutputId });
        n++;
      }
    }
    await ctx.db.patch(uploadId, { readStatus: "read", coversFrom: firstDay, coversUntil: lastDay, readMessage: `${n} special days found, ${firstDay} to ${lastDay}.` });
    await refitWeeks(ctx);
    return n;
  },
});

export const saveLesson = internalMutation({
  args: {
    uploadId: v.id("uploads"),
    aiOutputId: v.id("aiOutputs"),
    lessonTitle: v.string(),
    standardCode: v.string(),
    standardText: v.string(),
    swbat: v.string(),
    kidObjectives: v.array(v.string()),
    fluencySkill: v.string(),
    pacing: v.array(v.object({ day: v.number(), title: v.string(), minutes: v.string() })),
    vocabulary: v.array(v.object({ term: v.string(), termEs: v.string(), meaning: v.string(), example: v.string() })),
    thinkingSteps: v.optional(v.array(v.object({ step: v.string(), how: v.string(), example: v.string(), role: v.optional(stepRole) }))),
    standardKid: v.optional(v.string()),
    standardEs: v.optional(v.string()),
    standardTextEs: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { uploadId, aiOutputId, vocabulary, thinkingSteps: stepDetails, ...lesson }) => {
    const upload = await ctx.db.get(uploadId);
    if (!upload?.periodId) return null;
    const period = await ctx.db.get(upload.periodId);
    if (!period) return null;
    if (!lesson.pacing.length) {
      // The file has no pacing guide: one lesson day per school day before the quiz, at most 8
      const cal0 = await loadCalendar(ctx);
      const days = period.quizDate ? teachingDays(cal0, period.startDate, addDays(period.quizDate, -1)) : teachingDays(cal0, period.startDate, period.endDate);
      lesson.pacing = days.slice(0, 8).map((_, i) => ({ day: i + 1, title: `${lesson.lessonTitle ?? "Lesson"}, day ${i + 1}`, minutes: "" }));
    }
    const handout = (await ctx.db.query("planningInstructions").withIndex("by_kind", (q) => q.eq("kind", "handout")).collect()).find((i) => i.active);
    const steps = handout?.text.match(/GUESS it.*CHECK it!?/)?.[0];
    await ctx.db.patch(period._id, {
      ...lesson,
      thinkingSteps: stepDetails?.length ? stepDetails.map((t) => t.step) : period.thinkingSteps.length ? period.thinkingSteps : steps ? steps.replace(/!$/, "").split(/\s*→\s*/) : [],
      thinkingStepDetails: stepDetails?.length ? stepDetails : period.thinkingStepDetails,
      // The job of each step, saved once here; every page reads it through chantOf
      stepRoles: stepDetails?.length ? stepDetails.map((t) => t.role ?? roleFromName(t.step)) : period.stepRoles,
      lessonConfirmed: true, // Farbod: the reading is used as is; he reviews the plan and PDFs instead
      vocabConfirmed: true,
    });
    await proposeDates(ctx, period._id); // fit the week to the lesson's pacing
    const old = await ctx.db.query("vocabularyTerms").withIndex("by_period", (q) => q.eq("periodId", period._id)).collect();
    for (const w of old) if (w.source === "ai") await ctx.db.delete(w._id);
    for (const w of vocabulary) await ctx.db.insert("vocabularyTerms", { ...w, periodId: period._id, source: "ai", confirmed: true });
    await ctx.db.patch(uploadId, { readStatus: "read", readMessage: `${lesson.pacing.length} lesson days, ${vocabulary.length} vocabulary words.` });
    await syncWeek(ctx, period._id);
    return null;
  },
});

export const saveQuiz = internalMutation({
  args: {
    uploadId: v.id("uploads"),
    aiOutputId: v.id("aiOutputs"),
    items: v.array(v.object({ skill: v.string(), format: v.string(), description: v.string(), vocabulary: v.array(v.string()) })),
    quizDate: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { uploadId, aiOutputId, items, quizDate }) => {
    const upload = await ctx.db.get(uploadId);
    if (!upload?.periodId) return null;
    const old = await ctx.db.query("quizItemTypes").withIndex("by_period", (q) => q.eq("periodId", upload.periodId!)).collect();
    for (const t of old) await ctx.db.delete(t._id);
    let order = 1;
    for (const it of items) await ctx.db.insert("quizItemTypes", { ...it, order: order++, periodId: upload.periodId, confirmed: true, aiOutputId });
    await ctx.db.patch(upload.periodId, { quizConfirmed: true, ...(quizDate && /^\d{4}-\d{2}-\d{2}$/.test(quizDate) ? { quizDatePrinted: quizDate } : {}) });
    await ctx.db.patch(uploadId, { readStatus: "read", readMessage: `${items.length} question types found.${quizDate ? ` Quiz date on the paper: ${quizDate}.` : ""}` });
    await proposeDates(ctx, upload.periodId);
    return null;
  },
});

export const lessonExtras = internalQuery({
  args: { periodId: v.id("planningPeriods") },
  handler: async (ctx, { periodId }) => {
    const uploads = await ctx.db.query("uploads").withIndex("by_period", (q) => q.eq("periodId", periodId)).collect();
    const student = uploads.find((u) => u.kind === "iready_student" && u.storageId);
    const handout = await ruleFor(ctx, await ctx.db.get(periodId), "handout");
    return { studentStorageId: student?.storageId ?? null, studentFileName: student?.fileName ?? null, handoutInstruction: handout?.text ?? "" };
  },
});

// Everything the AI is given to draft one day. Never student data.
export const dayContext = internalQuery({
  args: { periodId: v.id("planningPeriods"), date: v.string() },
  handler: async (ctx, { periodId, date }) => {
    const period = await ctx.db.get(periodId);
    if (!period) return null;
    const cal = await loadCalendar(ctx);
    const quizTypes = (await ctx.db.query("quizItemTypes").withIndex("by_period", (q) => q.eq("periodId", periodId)).collect()).sort((a, b) => a.order - b.order);
    const vocab = (await ctx.db.query("vocabularyTerms").withIndex("by_period", (q) => q.eq("periodId", periodId)).collect()).filter((t) => t.confirmed);
    const instructions = await rulesFor(ctx, period);
    const uploads = await ctx.db.query("uploads").withIndex("by_period", (q) => q.eq("periodId", periodId)).collect();
    // One example handout and homework from a different day, as a model of
    // structure and voice, so the AI writes new problems rather than copying.
    // A new period with no examples of its own borrows Farbod's latest ones.
    let examples = uploads.filter((u) => u.text && u.exampleDate && u.exampleDate !== date);
    if (!examples.length) {
      const anyHandout = await ctx.db.query("uploads").withIndex("by_kind", (q) => q.eq("kind", "example_handout")).order("desc").first();
      const anyHomework = await ctx.db.query("uploads").withIndex("by_kind", (q) => q.eq("kind", "example_homework")).order("desc").first();
      examples = [anyHandout, anyHomework].filter((u): u is Doc<"uploads"> => !!u?.text);
    }
    const exHandout = examples.find((u) => u.kind === "example_handout");
    const exHomework = examples.find((u) => u.kind === "example_homework");
    const prev = previousSchoolDay(cal, date);
    const next = teachingDays(cal, addDays(date, 1), addDays(date, 10))[0] ?? null;
    return {
      period,
      quizTypes,
      vocab,
      instructions,
      exampleHandout: exHandout?.text ?? null,
      exampleHomework: exHomework?.text ?? null,
      exampleRefs: [exHandout?._id, exHomework?._id].filter(Boolean) as string[],
      weekday: weekday(date),
      previousSchoolDay: prev.date,
      dayOffBefore: prev.skippedOff,
      nextSchoolDay: next,
      isLastDay: !teachingDays(cal, addDays(date, 1), period.endDate).length,
    };
  },
});

export const saveDay = internalMutation({
  args: {
    periodId: v.id("planningPeriods"),
    date: v.string(),
    lessonDay: v.number(),
    aiOutputId: v.id("aiOutputs"),
    instructionVersions: v.array(v.string()),
    title: v.string(),
    swbat: v.string(),
    kidObjectives: v.array(v.string()),
    todaysFocus: v.string(),
    doNow: v.array(planItem),
    iDo: v.array(planItem),
    weDo: v.array(planItem),
    turnAndTalk: v.string(),
    youDo: v.array(planItem),
    exitTicket: v.array(planItem),
    earlyFinishers: v.array(planItem),
    homework: v.array(planItem),
    homeworkDue: v.optional(v.string()),
  },
  returns: v.id("dayPlans"),
  handler: async (ctx, rawArgs) => {
    // Plain text only: the pages and PDFs mark the operation words themselves
    const args = stripMarkup(rawArgs);
    // A new draft replaces an older draft for that day. Approved days are kept.
    const old = await ctx.db
      .query("dayPlans")
      .withIndex("by_period_date", (q) => q.eq("periodId", args.periodId).eq("date", args.date))
      .collect();
    for (const o of old) if (o.status !== "approved") await ctx.db.patch(o._id, { status: "rejected" });
    // IXL codes are Farbod's, not the AI's, so a new draft keeps the latest ones.
    const codes = old.sort((a, b) => b._creationTime - a._creationTime).find((o) => o.ixlTonight.length)?.ixlTonight ?? [];
    const id = await ctx.db.insert("dayPlans", { ...args, ixlTonight: args.homework.length ? codes : [], status: "needs_review" });
    await syncWeek(ctx, args.periodId);
    await autoFixDay(ctx, id);
    await scheduleDocuments(ctx, args.periodId);
    return id;
  },
});

// ---------- Saved instructions ----------

export const DEFAULT_INSTRUCTIONS: Array<{ kind: "school_rules" | "homework" | "handout" | "exemplar" | "operation_words"; source: "school" | "farbod"; text: string }> = [
  { kind: "operation_words", source: "farbod", text: DEFAULT_OPERATION_WORDS },
  {
    kind: "school_rules",
    source: "school",
    text:
      "Richmond Charter Academy planning rules:\n" +
      "1. Do Nows are always fluency. Pick the fluency skill students need to access the standard and use it as the Do Now every day of the week. It doesn't need to change daily, and it can also go into homework.\n" +
      "2. Students never just copy. If students are writing, they are also solving, annotating, explaining, or trying a problem.\n" +
      "3. Model only a new skill. If students learned it before, start with a quick check and reteach only if their work shows they need it.\n" +
      "4. Increase student voice and student work. Every time the teacher shows how to do something, students do it themselves right after.\n" +
      "5. Give the i-Ready standards quiz for every standard.",
  },
  {
    kind: "handout",
    source: "farbod",
    text:
      "Student handout template, the same every day:\n" +
      "- Header: 6th Grade Math: Lesson <n> Day <d> – <title>. Name, Date, Section, Seat Number blanks.\n" +
      "- Objective: one SWBAT sentence, then 'In kid words' lines that start 'I can…', next to the standard written out.\n" +
      "- Thinking steps: this week's chant from the i-Ready lesson (each step with a tiny example), then 'Today's focus' and the operation words for today's operations, from the saved operation words.\n" +
      "- Vocabulary / Vocabulario table on page 1: English, Español, what it means, example.\n" +
      "- Do Now (fluency, silently and independently), I Do (teacher models only a new skill), We Do (as a group, on white boards), Turn & Talk (one sentence frame), You Do (silently and independently, voice level 0), Exit Ticket (test expectation, mirrors the quiz), Early Finishers (★ on grade level, ★★ above).\n" +
      "- Every problem leaves enough room on the left to show the whole calculation, with the thinking steps on the right.\n" +
      "- Practice mirrors the quiz closely: the same formats and wording, at easy, on-level and hard levels, so at least 80% of students are proficient.",
  },
  {
    kind: "exemplar",
    source: "farbod",
    text:
      "The exemplar is the handout with every answer filled in. Every problem writes out every one of this week's thinking steps in order, with none skipped, and solves the problem the way each step's \"how\" says (both come from this week's i-Ready lesson). Never solve a problem another way.",
  },
  {
    kind: "homework",
    source: "farbod",
    text:
      "Homework template:\n" +
      "- Header: Lesson <n> Day <d> Homework – <title>, and the due date (the next school day).\n" +
      "- 'For every problem: <this week's thinking steps, joined with →>. Then explain in a complete sentence.'\n" +
      "- IXL: tonight's code (aim for a SmartScore of 80), all of the week's codes, and how to log in: scan the QR code or open the Clever link, click IXL, type the code. 'Clever: clever.com login (Richmond Charter Academy)'. Farbod enters the codes.\n" +
      "- 4 problems that mirror the quiz's question types, each followed by 'I know this because ____'.\n" +
      "- Never mention i-Ready minutes.\n" +
      "- Rubric: 2 points per problem for the correct answer with clear steps, annotations and visual models. 1 point per problem for explaining the reasoning in a complete sentence using academic math language.\n" +
      "- No homework on the last day before the quiz week ends (Friday).",
  },
];

export const seedInstructions = internalMutation({
  args: {},
  returns: v.number(),
  handler: async (ctx) => {
    let n = 0;
    for (const d of DEFAULT_INSTRUCTIONS) {
      const existing = await ctx.db.query("planningInstructions").withIndex("by_kind", (q) => q.eq("kind", d.kind)).first();
      if (existing) continue;
      await ctx.db.insert("planningInstructions", { ...d, version: 1, active: true });
      n++;
    }
    return n;
  },
});

export const generateUploadUrl = mutation({
  args: { token: v.string() },
  returns: v.string(),
  handler: async (ctx, { token }) => {
    await requireTeacher(ctx, token);
    return await ctx.storage.generateUploadUrl();
  },
});

export type PlanCtx = MutationCtx;


// ---------- Calendar month view ----------

function monthsFor(cal: CalendarInfo, period: Doc<"planningPeriods">, teaching: string[]) {
  const end = period.quizDate && period.quizDate > period.endDate ? period.quizDate : period.endDate;
  const months: Array<{ title: string; weeks: Array<Array<{ date: string; day: number; kind: string; label: string } | null>> }> = [];
  let cursor = period.startDate.slice(0, 7);
  const last = end.slice(0, 7);
  const NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  while (cursor <= last) {
    const [y, m] = cursor.split("-").map(Number);
    const first = `${cursor}-01`;
    const days: Array<{ date: string; day: number; kind: string; label: string } | null> = [];
    const lead = toDate(first).getUTCDay();
    for (let i = 0; i < lead; i++) days.push(null);
    for (let d = first; d.slice(0, 7) === cursor; d = addDays(d, 1)) {
      const off = cal.off.get(d);
      const wd = weekday(d);
      let kind = "school";
      let label = "";
      if (wd === "Sat" || wd === "Sun") kind = "weekend";
      else if (off) { kind = "off"; label = off.label.split(" - ")[0].split(" / ")[0]; }
      else if (cal.coversFrom && (d < cal.coversFrom || (cal.coversUntil && d > cal.coversUntil))) kind = "off";
      if (d === period.quizDate) { kind = "quiz"; label = "Quiz"; }
      else if (teaching.includes(d)) { kind = "teaching"; label = `Day ${teaching.indexOf(d) + 1}`; }
      days.push({ date: d, day: Number(d.slice(8)), kind, label });
    }
    while (days.length % 7) days.push(null);
    const weeks = [];
    for (let i = 0; i < days.length; i += 7) weeks.push(days.slice(i, i + 7));
    months.push({ title: `${NAMES[m - 1]} ${y}`, weeks });
    cursor = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
  }
  return months;
}

export const calendarView = query({
  args: { token: v.string(), periodId: v.id("planningPeriods") },
  handler: async (ctx, { token, periodId }) => {
    await requireTeacher(ctx, token);
    const period = await ctx.db.get(periodId);
    if (!period) return null;
    const cal = await loadCalendar(ctx);
    const teaching = teachingDays(cal, period.startDate, period.endDate).slice(0, Math.max(period.pacing.length, 1) * 10);
    const yearOff = cal.upload
      ? (await ctx.db.query("calendarDays").withIndex("by_upload", (q) => q.eq("uploadId", cal.upload!._id)).collect())
          .filter((d) => d.kind === "day_off" || d.kind === "pd_day")
          .sort((a, b) => a.date.localeCompare(b.date))
      : [];
    // Group consecutive days with the same label, e.g. Fall Break 11/23–11/27.
    const groups: Array<{ from: string; to: string; label: string; kind: string; confirmed: boolean }> = [];
    for (const d of yearOff) {
      const label = d.label.split(" - ")[0].split(" / ")[0];
      const g = groups[groups.length - 1];
      if (g && g.label === label && addDays(g.to, 1) <= d.date && d.date <= addDays(g.to, 3)) { g.to = d.date; g.confirmed = g.confirmed && d.confirmed; }
      else groups.push({ from: d.date, to: d.date, label, kind: d.kind, confirmed: d.confirmed });
    }
    return {
      months: monthsFor(cal, period, teaching.slice(0, period.pacing.length || teaching.length)),
      yearOff: groups,
      coversFrom: cal.coversFrom ?? null,
      coversUntil: cal.coversUntil ?? null,
      fileName: cal.upload?.fileName ?? null,
    };
  },
});

// ---------- PDFs to download ----------

export const documentContext = internalQuery({
  args: { periodId: v.id("planningPeriods") },
  handler: async (ctx, { periodId }) => {
    const period = await ctx.db.get(periodId);
    if (!period) return null;
    const cal = await loadCalendar(ctx);
    const plans = (await ctx.db.query("dayPlans").withIndex("by_period", (q) => q.eq("periodId", periodId)).collect())
      .filter((p) => p.status !== "rejected")
      .sort((a, b) => a.date.localeCompare(b.date));
    const vocab = (await ctx.db.query("vocabularyTerms").withIndex("by_period", (q) => q.eq("periodId", periodId)).collect()).filter((t) => t.confirmed);
    const quizTypes = (await ctx.db.query("quizItemTypes").withIndex("by_period", (q) => q.eq("periodId", periodId)).collect()).sort((a, b) => a.order - b.order);
    const offDays = [...cal.off.values()]
      .filter((d) => d.date >= period.startDate && d.date <= (period.quizDate ?? period.endDate))
      .map((d) => ({ date: d.date, label: d.label }));
    // Farbod's review of single questions: a rejected one is left out of the
    // PDFs, and approved ones also go in "Approved questions.pdf".
    const week = (await ctx.db.query("weeks").collect()).find((w) => w.startDate === period.startDate);
    const qs = week ? await ctx.db.query("questions").withIndex("by_week", (q) => q.eq("weekId", week._id)).collect() : [];
    const review = new Map(qs.filter((q) => q.planId && q.sourcePage).map((q) => [`${q.planId}|${q.sourcePage}`, q.status]));
    const approvedItems: Array<{ date: string; section: string; number: number; item: Doc<"dayPlans">["youDo"][number] }> = [];
    const kept = plans.map((p) => {
      const out: any = { ...p };
      for (const key of ["youDo", "exitTicket", "homework"] as const) {
        const items = p[key].map((it, i) => ({ it, status: review.get(`${p._id}|plan:${p.date}:${key}:${i}`), i }));
        items.filter((x) => x.status === "approved").forEach((x) => approvedItems.push({ date: p.date, section: key, number: x.i + 1, item: x.it }));
        out[key] = items.filter((x) => x.status !== "rejected").map((x) => x.it);
      }
      return out as Doc<"dayPlans">;
    });
    return { period, plans: kept, vocab, quizTypes, offDays, coverage: coverage(kept, quizTypes, period.quizDate), approvedItems };
  },
});

export const saveDocuments = internalMutation({
  args: {
    periodId: v.id("planningPeriods"),
    docs: v.array(v.object({ date: v.optional(v.string()), folder: v.optional(v.string()), kind: v.union(v.literal("handout"), v.literal("exemplar"), v.literal("homework"), v.literal("homework_key"), v.literal("day_zip"), v.literal("week_zip"), v.literal("approved_questions"), v.literal("iep_handout")), fileName: v.string(), storageId: v.id("_storage"), approved: v.boolean(), profile: v.optional(v.string()) })),
  },
  returns: v.null(),
  handler: async (ctx, { periodId, docs }) => {
    const old = await ctx.db.query("documents").withIndex("by_period", (q) => q.eq("periodId", periodId)).collect();
    for (const d of old) {
      await ctx.storage.delete(d.storageId);
      await ctx.db.delete(d._id);
    }
    for (const d of docs) await ctx.db.insert("documents", { ...d, periodId });
    return null;
  },
});

export async function missingSources(ctx: QueryCtx, periodId: Id<"planningPeriods">) {
  const uploads = await ctx.db.query("uploads").withIndex("by_period", (q) => q.eq("periodId", periodId)).collect();
  const state = (kind: string) => {
    const u = uploads.filter((x) => x.kind === kind).pop();
    return !u ? "missing" : u.readStatus === "read" ? "read" : "unread";
  };
  const need = [
    state("iready_teacher") !== "read" && "the solved i-Ready teacher edition",
    state("quiz") !== "read" && "the quiz PDF",
  ].filter(Boolean);
  return need.length ? `Upload ${need.join(" and ")} first (on This week), and let the AI read ${need.length > 1 ? "them" : "it"}. The handouts, exemplars, homework, and homework answers are made from them.` : null;
}

export const requestDocuments = mutation({
  args: { token: v.string(), periodId: v.id("planningPeriods") },
  returns: v.id("jobs"),
  handler: async (ctx, { token, periodId }) => {
    await requireTeacher(ctx, token);
    // Hard requirement: nothing is made for students until the solved i-Ready
    // teacher edition and the quiz are uploaded and read.
    const missing = await missingSources(ctx, periodId);
    if (missing) throw new ConvexError(missing);
    const plans = await ctx.db.query("dayPlans").withIndex("by_period", (q) => q.eq("periodId", periodId)).collect();
    if (!plans.some((p) => p.status !== "rejected")) throw new ConvexError("Draft the days first, then make the PDFs.");
    const jobId = await startJob(ctx, { kind: "make_documents", requesterId: "teacher", targetId: `${periodId}:documents` });
    await ctx.scheduler.runAfter(0, internal.pdf.makeDocuments, { jobId, periodId });
    return jobId;
  },
});

export const documents = query({
  args: { token: v.string(), periodId: v.id("planningPeriods") },
  handler: async (ctx, { token, periodId }) => {
    await requireTeacher(ctx, token);
    const docs = await ctx.db.query("documents").withIndex("by_period", (q) => q.eq("periodId", periodId)).collect();
    const job = await ctx.db.query("jobs").withIndex("by_target", (q) => q.eq("targetId", `${periodId}:documents`)).order("desc").first();
    const ORDER = ["week_zip", "approved_questions", "day_zip", "handout", "exemplar", "homework", "homework_key", "iep_handout"];
    const list = await Promise.all(
      docs
        .sort((a, b) => (a.date ?? "").localeCompare(b.date ?? "") || ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind))
        .map(async (d) => ({ _id: d._id, date: d.date ?? null, folder: d.folder ?? null, kind: d.kind, profile: d.profile ?? null, fileName: d.fileName, approved: d.approved, madeAt: d._creationTime, url: await ctx.storage.getUrl(d.storageId) })),
    );
    return { docs: list, job: job ? { status: job.status, message: job.message ?? null } : null };
  },
});

// ---------- Monday message to all families ----------

export const requestMondayMessage = mutation({
  args: { token: v.string(), periodId: v.id("planningPeriods") },
  returns: v.id("jobs"),
  handler: async (ctx, { token, periodId }) => {
    await requireTeacher(ctx, token);
    const plans = await ctx.db.query("dayPlans").withIndex("by_period", (q) => q.eq("periodId", periodId)).collect();
    if (!plans.some((p) => p.status !== "rejected")) throw new ConvexError("Draft the days first. The Monday message is made from the week’s plan.");
    const jobId = await startJob(ctx, { kind: "monday_message", requesterId: "teacher", targetId: `${periodId}:monday` });
    await ctx.scheduler.runAfter(0, internal.aiPlan.draftMondayMessage, { jobId, periodId });
    return jobId;
  },
});

// Every number, IXL code, and date in the English must also be in each translation.
// This is plain code; it never asks the AI whether its translation is right.
export function translationChecks(en: string, others: Record<string, string>) {
  const tokens = [...new Set(en.match(/\b\d+(?:[.:/]\d+)*\b|\b[A-Z0-9]{3}\b(?=[^a-z]|$)/g) ?? [])].filter((t) => /\d/.test(t));
  const out: string[] = [];
  for (const [lang, text] of Object.entries(others)) {
    const missing = tokens.filter((t) => !text.includes(t));
    if (missing.length) out.push(`${lang} is missing ${missing.join(", ")} from the English.`);
  }
  return out;
}

async function requiredCodes(ctx: QueryCtx, periodId: Id<"planningPeriods">) {
  const plans = await ctx.db.query("dayPlans").withIndex("by_period", (q) => q.eq("periodId", periodId)).collect();
  return [...new Set(plans.filter((p) => p.status !== "rejected").flatMap((p) => p.ixlTonight))];
}

function messageChecks(en: string, es: string, zh: string, codes: string[]) {
  const out = translationChecks(en, { Spanish: es, Chinese: zh });
  for (const [lang, text] of [["English", en], ["Spanish", es], ["Chinese", zh]] as const) {
    const missing = codes.filter((c) => !text.includes(c));
    if (missing.length) out.push(`${lang} doesn't include the IXL code(s) ${missing.join(", ")}.`);
  }
  return out;
}

export const saveMondayMessage = internalMutation({
  args: { periodId: v.id("planningPeriods"), aiOutputId: v.id("aiOutputs"), en: v.string(), es: v.string(), zh: v.string() },
  returns: v.id("mondayMessages"),
  handler: async (ctx, { periodId, aiOutputId, en, es, zh }) => {
    const codes = await requiredCodes(ctx, periodId);
    const old = await ctx.db.query("mondayMessages").withIndex("by_period", (q) => q.eq("periodId", periodId)).collect();
    for (const m of old) if (m.status === "draft") await ctx.db.patch(m._id, { status: "declined" });
    return await ctx.db.insert("mondayMessages", { periodId, aiOutputId, draftEn: en, draftEs: es, draftZh: zh, checks: messageChecks(en, es, zh, codes), status: "draft" });
  },
});

export const documentUrl = internalQuery({
  args: { periodId: v.string(), date: v.string(), kind: v.string() },
  handler: async (ctx, { periodId, date, kind }) => {
    const id = ctx.db.normalizeId("planningPeriods", periodId);
    if (!id) return null;
    const doc = (await ctx.db.query("documents").withIndex("by_period", (q) => q.eq("periodId", id)).collect()).find((d) => d.date === date && d.kind === kind);
    return doc ? await ctx.storage.getUrl(doc.storageId) : null;
  },
});

const LINK_WORDS = {
  en: { head: "Links for this week", key: "Homework answers (solved homework)", hw: "Homework", cls: "What we do in class", packet: "Student handout", exemplar: "Solved student handout", folder: "Everything for the week" },
  es: { head: "Enlaces de esta semana", key: "Respuestas de la tarea (tarea resuelta)", hw: "Tarea", cls: "Lo que hacemos en clase", packet: "Hoja del estudiante", exemplar: "Hoja del estudiante resuelta", folder: "Todo lo de la semana" },
  zh: { head: "本周链接", key: "作业答案（已解答的作业）", hw: "作业", cls: "课堂内容", packet: "学生讲义", exemplar: "已解答的学生讲义", folder: "本周全部资料" },
} as const;
const DAY = {
  en: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"],
  es: ["dom", "lun", "mar", "mié", "jue", "vie", "sáb"],
  zh: ["周日", "周一", "周二", "周三", "周四", "周五", "周六"],
} as const;

// The links block added under the Monday message: the homework answers on top,
// then the homework, then each day's handout and its solved copy. Built by code
// from the Google Drive links Mr. Farbod pasted on the Monday message page, and
// only those that opened for everyone, so no link is ever invented or private.
async function linkBlocks(ctx: QueryCtx, periodId: Id<"planningPeriods">) {
  const links = (await ctx.db.query("weekLinks").withIndex("by_period", (q) => q.eq("periodId", periodId)).collect()).filter((l) => l.check === "public");
  const dates = [...new Set(links.filter((l) => l.date).map((l) => l.date))].sort();
  const url = (date: string, kind: string) => links.find((l) => l.date === date && l.kind === kind)?.url;
  const folder = links.find((l) => l.kind === "week_folder")?.url;
  const out: Record<"en" | "es" | "zh", string> = { en: "", es: "", zh: "" };
  if (!dates.length && !folder) return out;
  for (const lang of ["en", "es", "zh"] as const) {
    const w = LINK_WORDS[lang];
    const day = (d: string) => `${DAY[lang][toDate(d).getUTCDay()]} ${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
    const lines = [`${w.head}:`];
    const section = (title: string, kind: string) => {
      const rows = dates.filter((d) => url(d, kind)).map((d) => `• ${day(d)}: ${url(d, kind)}`);
      if (rows.length) lines.push("", `${title}:`, ...rows);
    };
    section(w.key, "homework_key");
    section(w.hw, "homework");
    const cls = dates.flatMap((d) => [url(d, "handout") ? `• ${day(d)} ${w.packet}: ${url(d, "handout")}` : null, url(d, "exemplar") ? `• ${day(d)} ${w.exemplar}: ${url(d, "exemplar")}` : null]).filter(Boolean) as string[];
    if (cls.length) lines.push("", `${w.cls}:`, ...cls);
    if (folder) lines.push("", `${w.folder}: ${folder}`);
    out[lang] = lines.join("\n");
  }
  return out;
}

export const mondayMessage = query({
  args: { token: v.string(), periodId: v.id("planningPeriods") },
  handler: async (ctx, { token, periodId }) => {
    await requireTeacher(ctx, token);
    const msgs = await ctx.db.query("mondayMessages").withIndex("by_period", (q) => q.eq("periodId", periodId)).collect();
    const current = msgs.filter((m) => m.status !== "declined").pop() ?? null;
    const job = await ctx.db.query("jobs").withIndex("by_target", (q) => q.eq("targetId", `${periodId}:monday`)).order("desc").first();
    return { message: current, links: await linkBlocks(ctx, periodId), job: job ? { status: job.status, message: job.message ?? null } : null };
  },
});

export const decideMondayMessage = mutation({
  args: {
    token: v.string(),
    messageId: v.id("mondayMessages"),
    decision: v.union(v.literal("approved"), v.literal("declined"), v.literal("copied")),
    en: v.optional(v.string()),
    es: v.optional(v.string()),
    zh: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { token, messageId, decision, en, es, zh }) => {
    await requireTeacher(ctx, token);
    const m = await ctx.db.get(messageId);
    if (!m) throw new ConvexError("That message doesn't exist.");
    if (decision === "copied" && m.status !== "approved" && m.status !== "copied") throw new ConvexError("Approve the message before copying it to ParentSquare.");
    const finals = { finalEn: en ?? m.finalEn ?? m.draftEn, finalEs: es ?? m.finalEs ?? m.draftEs, finalZh: zh ?? m.finalZh ?? m.draftZh };
    for (const [field, value, draft] of [["en", en, m.draftEn], ["es", es, m.draftEs], ["zh", zh, m.draftZh]] as const) {
      if (value !== undefined && value !== draft)
        await ctx.db.insert("corrections", { aiOutputId: m.aiOutputId, targetTable: "mondayMessages", targetId: messageId, field, originalValue: draft, correctedValue: value, reasonTag: "other", correctedAt: Date.now() });
    }
    const codes = await requiredCodes(ctx, m.periodId);
    const checks = messageChecks(finals.finalEn, finals.finalEs, finals.finalZh, codes);
    if (decision === "approved" && checks.length) throw new ConvexError(`Fix these before approving: ${checks.join(" ")}`);
    // Families must be able to open every link in the message.
    const linkIssues = await linkProblems(ctx, m.periodId);
    if (decision === "approved" && linkIssues.length) throw new ConvexError(`Fix the links first: ${linkIssues.join(" ")}`);
    const waiting = await unapprovedFiles(ctx, m.periodId);
    if (decision === "approved" && waiting.length) throw new ConvexError(`Approve these files first (on each Day plan), because the message links to them: ${waiting.join(", ")}.`);
    await ctx.db.patch(messageId, { ...finals, status: decision, checks });
    return null;
  },
});

// ---------- Exemplar margin notes ----------

export const notesJob = internalMutation({
  args: { planId: v.id("dayPlans") },
  returns: v.id("jobs"),
  handler: async (ctx, { planId }) => await startJob(ctx, { kind: "teacher_notes", requesterId: "teacher", targetId: `${planId}:notes` }),
});

export const notesContext = internalQuery({
  args: { planId: v.id("dayPlans") },
  handler: async (ctx, { planId }) => {
    const plan = await ctx.db.get(planId);
    if (!plan) return null;
    const period = await ctx.db.get(plan.periodId);
    const exemplar = await ruleFor(ctx, period, "exemplar");
    return { plan, period, exemplarInstruction: exemplar?.text ?? "" };
  },
});

export const saveTeacherNotes = internalMutation({
  args: {
    planId: v.id("dayPlans"),
    aiOutputId: v.id("aiOutputs"),
    sections: v.array(v.object({ section: v.string(), minutes: v.string(), notes: v.array(v.string()) })),
    misconception: v.string(),
    iepSupports: v.optional(v.array(v.object({ accommodation: v.string(), support: v.string() }))),
  },
  returns: v.null(),
  handler: async (ctx, { planId, aiOutputId, sections, misconception, iepSupports }) => {
    await ctx.db.patch(planId, { teacherNotes: { sections, misconception, aiOutputId }, ...(iepSupports ? { iepSupports } : {}) });
    return null;
  },
});

export const logoStorage = internalQuery({
  args: {},
  handler: async (ctx) => (await ctx.db.query("uploads").withIndex("by_kind", (q) => q.eq("kind", "school_logo")).order("desc").first())?.storageId ?? null,
});

// ---------- The planned week feeds This week, Week packet, and the family pages ----------

// Mirrors a period's day plans into the older week tables, so This week, Week
// packet, and the parent and student pages show the standard and problems
// being taught. Only approved days are approved there, so families see a day
// only after Farbod approves it.
export async function syncWeek(ctx: MutationCtx, periodId: Id<"planningPeriods">) {
  const period = await ctx.db.get(periodId);
  if (!period?.standardCode) return;
  const cal = await loadCalendar(ctx);
  const first = cal.coversFrom ?? period.startDate;
  const weekNumber = Math.floor((toDate(period.startDate).getTime() - toDate(first).getTime()) / (7 * 86400000)) + 1;
  const fields = {
    weekNumber,
    startDate: period.startDate,
    endDate: period.endDate,
    standardCode: period.standardCode,
    standardEn: period.standardKid ?? period.standardText ?? period.standardCode,
    standardEs: period.standardEs ?? period.standardKid ?? period.standardText ?? period.standardCode,
  };
  const existing = (await ctx.db.query("weeks").collect()).find((w) => w.startDate === period.startDate);
  const weekId = existing ? existing._id : await ctx.db.insert("weeks", { ...fields, status: "draft" });
  if (existing) await ctx.db.patch(existing._id, fields);
  const plans = (await ctx.db.query("dayPlans").withIndex("by_period", (q) => q.eq("periodId", periodId)).collect()).filter((p) => p.status !== "rejected");
  const SETTING = { youDo: "classwork", exitTicket: "exit_ticket", homework: "homework" } as const;
  const current = await ctx.db.query("questions").withIndex("by_week", (q) => q.eq("weekId", weekId)).collect();
  const byKey = new Map(current.filter((q) => q.sourcePage?.startsWith("plan:")).map((q) => [q.sourcePage!, q]));
  const wanted = new Map<string, any>();
  let order = 0;
  for (const p of plans.sort((a, b) => a.date.localeCompare(b.date))) {
    for (const key of Object.keys(SETTING) as Array<keyof typeof SETTING>) {
      p[key].forEach((it, i) => {
        wanted.set(`plan:${p.date}:${key}:${i}`, {
          weekId,
          setting: SETTING[key],
          order: order++,
          prompt: it.prompt + (it.choices.length ? "\n" + it.choices.map((c) => "○ " + c).join("\n") : ""),
          answer: it.answer.split(/\s*I know this because/i)[0].trim(),
          reasoning: it.steps.join("\n"),
          difficulty: it.difficulty === "on_level" ? "similar" : it.difficulty,
          source: "ai_generated",
          sourcePage: `plan:${p.date}:${key}:${i}`,
          aiOutputId: p.aiOutputId,
          planId: p._id,
          date: p.date,
          choices: it.choices,
          steps: it.steps,
          units: it.units,
          quizItemOrder: it.quizItemOrder,
          // Each question keeps Farbod's own review while its day plan stays the
          // same. A new draft of the day starts its questions over.
          ...(() => {
            const prev = byKey.get(`plan:${p.date}:${key}:${i}`);
            return prev && prev.planId === p._id
              ? { status: prev.status, reviewedAt: prev.reviewedAt, refinedCount: prev.refinedCount }
              : { status: "needs_review", reviewedAt: undefined, refinedCount: undefined };
          })(),
        });
      });
    }
  }
  // Questions from an older standard (the ratio placeholders and anything made
  // from them) don't belong to this week anymore. Questions Farbod or the SPED
  // teacher added, and practice made from this week's problems, are kept.
  const planIds = new Set(current.filter((q) => q.sourcePage?.startsWith("plan:")).map((q) => q._id as string));
  for (const q of current) {
    if (q.sourcePage?.startsWith("plan:")) continue;
    if (q.source === "farbod" || q.source === "sped_teacher") continue;
    if (q.createdFor) continue; // what a student was shown stays, for Farbod to check
    if (q.basedOnQuestionId && planIds.has(q.basedOnQuestionId)) continue;
    for (const a of await ctx.db.query("attempts").withIndex("by_question", (x) => x.eq("questionId", q._id)).collect()) await ctx.db.delete(a._id);
    for (const r of await ctx.db.query("resources").withIndex("by_question", (x) => x.eq("questionId", q._id)).collect()) await ctx.db.delete(r._id);
    await ctx.db.delete(q._id);
  }
  for (const q of current) {
    if (!q.sourcePage?.startsWith("plan:")) continue;
    const w = wanted.get(q.sourcePage);
    if (w) {
      await ctx.db.patch(q._id, stripMarkup(w));
      wanted.delete(q.sourcePage);
    } else await ctx.db.delete(q._id);
  }
  for (const w of wanted.values()) {
    const row = Object.fromEntries(Object.entries(w).filter(([, x]) => x !== undefined));
    await ctx.db.insert("questions", stripMarkup(row) as any);
  }
}

export const syncWeekNow = internalMutation({
  args: { periodId: v.id("planningPeriods") },
  returns: v.null(),
  handler: async (ctx, { periodId }) => {
    await syncWeek(ctx, periodId);
    return null;
  },
});

// ---------- Class needs (counts only) ----------

export const ACCOMMODATION_TYPES = [
  "extended time", "read aloud", "reduced answer choices", "chunked steps", "calculator or multiplication chart",
  "preferential seating", "small group or separate setting", "word bank or vocabulary support", "sentence frames", "breaks",
  "check for understanding and repeat directions", "visual supports or manipulatives", "language support (Spanish or other)", "modified or shortened work",
];
const sectionCount = v.array(v.object({ section: v.string(), count: v.number() }));

// Only counts by section and accommodation type are accepted, so a name or a
// phone number can't arrive here by mistake.
export const saveClassSummary = mutation({
  args: {
    token: v.string(),
    students: v.number(),
    studentsBySection: sectionCount,
    studentsWithIep: v.number(),
    accommodations: v.array(v.object({ type: v.string(), total: v.number(), bySection: sectionCount })),
    profiles: v.optional(v.array(v.object({ label: v.string(), accommodations: v.array(v.string()), students: v.number() }))),
    madeAt: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, { token, ...summary }) => {
    await requireTeacher(ctx, token);
    if ((summary.profiles ?? []).some((p) => !/^[A-Z]$/.test(p.label) || !p.accommodations.every((a) => ACCOMMODATION_TYPES.includes(a))))
      throw new ConvexError("Versions must be a single letter with known support types. Nothing was saved.");
    const okSection = (s: string) => /^(\d{1,2}|unknown)$/.test(s);
    if (!summary.studentsBySection.every((x) => okSection(x.section)) || !summary.accommodations.every((a) => ACCOMMODATION_TYPES.includes(a.type) && a.bySection.every((x) => okSection(x.section))))
      throw new ConvexError("Only section numbers and the known accommodation types are accepted. Nothing was saved.");
    for (const old of await ctx.db.query("classSummary").collect()) await ctx.db.delete(old._id);
    await ctx.db.insert("classSummary", summary);
    // Days that were planned without these needs get IEP supports at the next PDF build.
    for (const p of await ctx.db.query("dayPlans").collect()) if (p.iepSupports) await ctx.db.patch(p._id, { iepSupports: undefined });
    return null;
  },
});

export const classSummary = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    await requireTeacher(ctx, token);
    return await ctx.db.query("classSummary").first();
  },
});

export const classSummaryInternal = internalQuery({
  args: {},
  handler: async (ctx) => await ctx.db.query("classSummary").first(),
});

// ---------- This week: Generate questions ----------

// Splits the asked-for number across the days: You Do, Exit Ticket, and
// homework in the saved 5 : 4 : 4 proportion, at least one of each, and no
// homework on the last day before the quiz.
export function splitQuestions(total: number, dates: string[], lastDate: string) {
  const slots: Array<{ date: string; key: "youDo" | "exitTicket" | "homework"; weight: number }> = [];
  for (const date of dates) {
    slots.push({ date, key: "youDo", weight: 5 }, { date, key: "exitTicket", weight: 4 });
    if (date !== lastDate) slots.push({ date, key: "homework", weight: 4 });
  }
  if (total < slots.length) return null;
  const sum = slots.reduce((t, x) => t + x.weight, 0);
  const extra = total - slots.length; // one each first, then share the rest
  const raw = slots.map((x) => (extra * x.weight) / sum);
  const counts = raw.map((r) => 1 + Math.floor(r));
  let left = total - counts.reduce((a, b) => a + b, 0);
  raw.map((r, i) => ({ i, frac: r - Math.floor(r) }))
    .sort((a, b) => b.frac - a.frac)
    .forEach(({ i }) => {
      if (left > 0) {
        counts[i]++;
        left--;
      }
    });
  return dates.map((date) => {
    const of = (key: string) => slots.reduce((t, x, i) => (x.date === date && x.key === key ? t + counts[i] : t), 0);
    return { date, youDo: of("youDo"), exitTicket: of("exitTicket"), homework: of("homework") };
  });
}

async function latestUpload(ctx: QueryCtx, periodId: Id<"planningPeriods">, kind: "iready_teacher" | "quiz") {
  const all = await ctx.db.query("uploads").withIndex("by_period", (q) => q.eq("periodId", periodId)).collect();
  return all.filter((u) => u.kind === kind).sort((a, b) => a._creationTime - b._creationTime).pop() ?? null;
}

async function dayJobFor(ctx: QueryCtx, periodId: Id<"planningPeriods">, date: string) {
  return await ctx.db.query("jobs").withIndex("by_target", (q) => q.eq("targetId", `${periodId}:${date}`)).order("desc").first();
}

export async function runInProgress(ctx: QueryCtx, run: Doc<"generationRuns"> | null) {
  if (!run || run.stage === "failed") return false;
  if (run.stage === "reading") return Date.now() - run.startedAt < 15 * 60 * 1000;
  for (const d of run.perDay) {
    const j = await dayJobFor(ctx, run.periodId, d.date);
    if (j?.status === "running") return true;
  }
  return false;
}

export const startGeneration = mutation({
  args: { token: v.string(), periodId: v.id("planningPeriods"), count: v.number() },
  returns: v.id("generationRuns"),
  handler: async (ctx, { token, periodId, count }) => {
    await requireTeacher(ctx, token);
    const period = await ctx.db.get(periodId);
    if (!period) throw new ConvexError("That week doesn't exist.");
    if (!Number.isInteger(count) || count < 6 || count > 150) throw new ConvexError("Type a whole number of questions between 6 and 150.");
    const lesson = await latestUpload(ctx, periodId, "iready_teacher");
    const quiz = await latestUpload(ctx, periodId, "quiz");
    if (!lesson || !quiz) {
      const missing = [!quiz && "the quiz PDF", !lesson && "the i-Ready teacher PDF (solved)"].filter(Boolean).join(" and ");
      throw new ConvexError(`Drop ${missing} first.`);
    }
    const last = await ctx.db.query("generationRuns").withIndex("by_period", (q) => q.eq("periodId", periodId)).order("desc").first();
    if (await runInProgress(ctx, last)) throw new ConvexError("Questions are already being generated. Wait for this run to finish.");
    const runId = await ctx.db.insert("generationRuns", { periodId, requested: count, perDay: [], stage: "reading", startedAt: Date.now() });
    await ctx.scheduler.runAfter(0, internal.aiPlan.runGeneration, { runId });
    return runId;
  },
});

export const generationStartReads = internalMutation({
  args: { runId: v.id("generationRuns") },
  returns: v.array(v.object({ kind: v.union(v.literal("read_lesson"), v.literal("read_quiz")), jobId: v.id("jobs"), uploadId: v.id("uploads") })),
  handler: async (ctx, { runId }) => {
    const run = await ctx.db.get(runId);
    if (!run) return [];
    const out: Array<{ kind: "read_lesson" | "read_quiz"; jobId: Id<"jobs">; uploadId: Id<"uploads"> }> = [];
    for (const [uploadKind, kind] of [["iready_teacher", "read_lesson"], ["quiz", "read_quiz"]] as const) {
      const u = await latestUpload(ctx, run.periodId, uploadKind);
      if (!u || u.readStatus === "read") continue;
      const jobId = await startJob(ctx, { kind, requesterId: "teacher", targetId: run.periodId });
      await ctx.db.patch(u._id, { readStatus: "reading", readMessage: undefined });
      out.push({ kind, jobId, uploadId: u._id });
    }
    return out;
  },
});

export const generationFail = internalMutation({
  args: { runId: v.id("generationRuns"), message: v.string() },
  returns: v.null(),
  handler: async (ctx, { runId, message }) => {
    await ctx.db.patch(runId, { stage: "failed", message });
    return null;
  },
});

export const generationBeginDrafting = internalMutation({
  args: { runId: v.id("generationRuns") },
  returns: v.null(),
  handler: async (ctx, { runId }) => {
    const run = await ctx.db.get(runId);
    if (!run) return null;
    const fail = async (message: string) => {
      await ctx.db.patch(runId, { stage: "failed", message });
      return null;
    };
    const period = await ctx.db.get(run.periodId);
    if (!period) return await fail("That week doesn't exist anymore.");
    for (const kind of ["quiz", "iready_teacher"] as const) {
      const u = await latestUpload(ctx, run.periodId, kind);
      if (u?.readStatus === "couldnt_read")
        return await fail(`The AI couldn't read ${u.fileName}${u.readMessage ? `: ${u.readMessage}` : "."} Drop it again or try another file.`);
    }
    const s = await setupState(ctx, period);
    if (!s.complete) {
      const missing = s.checks.filter((c) => !c.done).map((c) => c.detail ?? c.label);
      return await fail(`Planning is locked. Still needed: ${missing.join(" ")}`);
    }
    for (const d of s.days) if ((await dayJobFor(ctx, run.periodId, d))?.status === "running") return await fail("The days are already being drafted on the Planning page.");
    const plans = await ctx.db.query("dayPlans").withIndex("by_period", (q) => q.eq("periodId", run.periodId)).collect();
    const teach = s.days.slice(0, period.pacing.length);
    // Approved days are kept as they are.
    const dates = teach.filter((d) => !plans.some((p) => p.date === d && p.status === "approved"));
    if (!dates.length) return await fail("Every day is already approved. Move a day back to review on the Planning page to draft it again.");
    const perDay = splitQuestions(run.requested, dates, s.days[s.days.length - 1]);
    if (!perDay) return await fail(`Ask for at least ${dates.length * 3 - (dates.includes(s.days[s.days.length - 1]) ? 1 : 0)} questions: one You Do, one Exit Ticket, and one homework problem a day.`);
    // The days' older drafts step aside (kept as rejected, so they stay in the
    // history), and the count on This week starts again from zero.
    for (const p of plans) if (dates.includes(p.date) && p.status !== "approved") await ctx.db.patch(p._id, { status: "rejected" });
    await syncWeek(ctx, run.periodId);
    for (const d of perDay) {
      const i = s.days.indexOf(d.date);
      const jobId = await startJob(ctx, { kind: "draft_day", requesterId: "teacher", targetId: `${run.periodId}:${d.date}` });
      await ctx.scheduler.runAfter(0, internal.aiPlan.draftDay, {
        jobId,
        periodId: run.periodId,
        date: d.date,
        lessonDay: period.pacing[i].day,
        counts: { youDo: d.youDo, exitTicket: d.exitTicket, homework: d.homework },
      });
    }
    await ctx.db.patch(runId, { stage: "drafting", perDay });
    await ctx.db.patch(run.periodId, { status: "planning" });
    return null;
  },
});

// ---------- This week: Refine one question ----------

export function planKey(q: Doc<"questions">) {
  const m = q.sourcePage?.match(/^plan:(\d{4}-\d{2}-\d{2}):(youDo|exitTicket|homework):(\d+)$/);
  return m ? { date: m[1], section: m[2] as "youDo" | "exitTicket" | "homework", index: Number(m[3]) } : null;
}

const SECTION_LABEL = { youDo: "You Do", exitTicket: "Exit Ticket", homework: "Homework" } as const;

export function whereLabel(q: Doc<"questions">) {
  const k = planKey(q);
  if (!k) return null;
  return `${weekday(k.date)} ${Number(k.date.slice(5, 7))}/${Number(k.date.slice(8, 10))} · ${SECTION_LABEL[k.section]} ${k.index + 1}`;
}

export const refineContext = internalQuery({
  args: { questionId: v.id("questions") },
  handler: async (ctx, { questionId }) => {
    const q = await ctx.db.get(questionId);
    if (!q) return null;
    const k = planKey(q);
    const plan = q.planId ? await ctx.db.get(q.planId) : null;
    const item =
      plan && k
        ? plan[k.section][k.index]
        : { prompt: q.prompt, choices: q.choices ?? [], answer: q.answer, steps: q.steps ?? (q.reasoning ?? "").split("\n").filter(Boolean), quizItemOrder: q.quizItemOrder ?? 0, difficulty: q.difficulty === "similar" ? "on_level" : q.difficulty, workLines: 5, units: q.units };
    if (!item) return null;
    const period = plan ? await ctx.db.get(plan.periodId) : await latestPeriod(ctx);
    const exemplar = await ruleFor(ctx, period, "exemplar");
    const opRule = await ruleFor(ctx, period, "operation_words");
    return {
      item,
      where: whereLabel(q),
      standardCode: period?.standardCode ?? "",
      standardText: period?.standardText ?? "",
      thinkingSteps: period?.thinkingSteps ?? [],
      exemplarInstruction: [exemplar?.text, opRule?.text].filter(Boolean).join("\n\n") || null,
      instructionRefs: exemplar ? [`exemplar@v${exemplar.version}`] : [],
    };
  },
});

export const applyRefine = internalMutation({
  args: { questionId: v.id("questions"), aiOutputId: v.id("aiOutputs"), note: v.string(), item: planItem },
  returns: v.null(),
  handler: async (ctx, { questionId, aiOutputId, note, item: rawItem }) => {
    const item = stripMarkup(rawItem); // no **stars** from the AI, on any write
    const q = await ctx.db.get(questionId);
    if (!q) return null;
    const k = planKey(q);
    const plan = q.planId ? await ctx.db.get(q.planId) : null;
    const now = Date.now();
    if (plan && k && plan[k.section][k.index]) {
      const list = [...plan[k.section]];
      await ctx.db.insert("corrections", {
        aiOutputId,
        targetTable: "dayPlans",
        targetId: plan._id,
        field: `${k.section}[${k.index}]`,
        originalValue: JSON.stringify(list[k.index]),
        correctedValue: JSON.stringify(item),
        reasonTag: "other",
        note: `Refined by the AI from Mr. Farbod's note: ${note}`,
        correctedAt: now,
      });
      list[k.index] = item;
      await ctx.db.patch(plan._id, { [k.section]: list, iepScaffolds: undefined });
      await resetFiles(ctx, plan._id, k.section === "homework" ? "homework" : "handout");
      await ctx.db.patch(questionId, { status: "needs_review", reviewedAt: undefined, refinedCount: (q.refinedCount ?? 0) + 1 });
      await syncWeek(ctx, plan.periodId);
      await scheduleDocuments(ctx, plan.periodId);
      return null;
    }
    // A question outside the day plans, such as a student's practice question.
    const next = { prompt: item.prompt, answer: item.answer, reasoning: item.steps.join("\n") };
    for (const field of ["prompt", "answer", "reasoning"] as const) {
      if ((q[field] ?? "") === next[field]) continue;
      await ctx.db.insert("corrections", {
        aiOutputId,
        targetTable: "questions",
        targetId: q._id,
        field,
        originalValue: String(q[field] ?? ""),
        correctedValue: next[field],
        reasonTag: "other",
        note: `Refined by the AI from Mr. Farbod's note: ${note}`,
        correctedAt: now,
      });
    }
    await ctx.db.patch(questionId, { ...next, choices: item.choices, steps: item.steps, units: item.units, status: "needs_review", reviewedAt: undefined, refinedCount: (q.refinedCount ?? 0) + 1 });
    return null;
  },
});

export const mondayNotes = internalQuery({
  args: { periodId: v.id("planningPeriods") },
  handler: async (ctx, { periodId }) =>
    (await ctx.db.query("weekNotes").withIndex("by_period", (q) => q.eq("periodId", periodId)).collect()).map((n) => ({ kind: n.kind, text: n.text, date: n.date ?? null })),
});

export const mondayMessageFor = internalQuery({
  args: { messageId: v.id("mondayMessages") },
  handler: async (ctx, { messageId }) => await ctx.db.get(messageId),
});

export const saveRefinedMonday = internalMutation({
  args: { messageId: v.id("mondayMessages"), aiOutputId: v.id("aiOutputs"), en: v.string(), es: v.string(), zh: v.string(), note: v.string() },
  returns: v.null(),
  handler: async (ctx, { messageId, aiOutputId, en, es, zh, note }) => {
    const m = await ctx.db.get(messageId);
    if (!m) return null;
    await ctx.db.insert("corrections", { aiOutputId: m.aiOutputId, targetTable: "mondayMessages", targetId: messageId, field: "message", originalValue: JSON.stringify({ en: m.finalEn ?? m.draftEn, es: m.finalEs ?? m.draftEs, zh: m.finalZh ?? m.draftZh }), correctedValue: JSON.stringify({ en, es, zh }), reasonTag: "other", note: `Refined by the AI from Mr. Farbod's note: ${note}`, correctedAt: Date.now() });
    const codes = await requiredCodes(ctx, m.periodId);
    await ctx.db.patch(messageId, { aiOutputId, draftEn: en, draftEs: es, draftZh: zh, finalEn: undefined, finalEs: undefined, finalZh: undefined, checks: messageChecks(en, es, zh, codes), status: "draft" });
    return null;
  },
});

export const requestMondayRefine = mutation({
  args: { token: v.string(), messageId: v.id("mondayMessages"), note: v.string() },
  returns: v.id("jobs"),
  handler: async (ctx, { token, messageId, note }) => {
    await requireTeacher(ctx, token);
    const m = await ctx.db.get(messageId);
    if (!m) throw new ConvexError("That message doesn't exist.");
    if (note.trim().length < 3) throw new ConvexError("Say what to change, like “shorter” or “mention the pizza party first”.");
    const jobId = await startJob(ctx, { kind: "refine_message", requesterId: "teacher", targetId: `${m.periodId}:monday` });
    await ctx.scheduler.runAfter(0, internal.aiPlan.refineMondayMessage, { jobId, messageId, note: note.trim().slice(0, 1000) });
    return jobId;
  },
});


// One-time: save the job of each thinking step on periods read before roles existed.
export const backfillStepRoles = internalMutation({
  args: {},
  returns: v.number(),
  handler: async (ctx) => {
    let n = 0;
    for (const p of await ctx.db.query("planningPeriods").collect()) {
      if (p.stepRoles?.length === p.thinkingSteps.length) continue;
      await ctx.db.patch(p._id, { stepRoles: p.thinkingSteps.map((t) => roleFromName(t)) });
      n++;
    }
    return n;
  },
});

// This week's thinking steps for a question's week (see mathLayout.ts chantOf).
export async function chantForWeek(ctx: QueryCtx, weekId: Id<"weeks"> | undefined) {
  return chantOf(await periodOfWeek(ctx, weekId));
}

// The saved instructions a week uses: the ones frozen in its snapshot once a newer
// week started, else the current ones. Every AI context and page reads through this.
export async function rulesFor(ctx: QueryCtx, period: Doc<"planningPeriods"> | null | undefined): Promise<Doc<"planningInstructions">[]> {
  if (period?.rulesSnapshot) {
    const docs = await Promise.all(period.rulesSnapshot.instructionIds.map((id) => ctx.db.get(id)));
    return docs.filter((d): d is Doc<"planningInstructions"> => !!d);
  }
  return (await ctx.db.query("planningInstructions").collect()).filter((i) => i.active);
}
export async function ruleFor(ctx: QueryCtx, period: Doc<"planningPeriods"> | null | undefined, kind: Doc<"planningInstructions">["kind"]) {
  return (await rulesFor(ctx, period)).find((i) => i.kind === kind) ?? null;
}
export async function periodOfWeek(ctx: QueryCtx, weekId: Id<"weeks"> | undefined) {
  const week = weekId ? await ctx.db.get(weekId) : null;
  return week ? await ctx.db.query("planningPeriods").withIndex("by_start", (q) => q.eq("startDate", week.startDate)).first() : null;
}

// Freeze a week's saved instructions (once). Done when a newer week starts.
export async function freezeRules(ctx: MutationCtx, period: Doc<"planningPeriods">, before?: number) {
  if (period.rulesSnapshot) return;
  const all = await ctx.db.query("planningInstructions").collect();
  const kinds = [...new Set(all.map((i) => i.kind))];
  const ids = kinds
    .map((k) => {
      const ofKind = all.filter((i) => i.kind === k);
      // Now: the active version. For an older week: the newest version saved before the next week began.
      if (before === undefined) return ofKind.find((i) => i.active);
      return ofKind.filter((i) => i._creationTime < before).sort((a, b) => b.version - a.version)[0];
    })
    .filter((i): i is Doc<"planningInstructions"> => !!i)
    .map((i) => i._id);
  await ctx.db.patch(period._id, { rulesSnapshot: { savedAt: Date.now(), instructionIds: ids } });
}

// The saved operation words (the "operation_words" instruction) for a week, read by every page.
export async function opWordList(ctx: QueryCtx, period?: Doc<"planningPeriods"> | null): Promise<OpWords> {
  return parseOperationWords((await ruleFor(ctx, period, "operation_words"))?.text);
}
export async function opWordsForWeek(ctx: QueryCtx, weekId: Id<"weeks"> | undefined): Promise<OpWords> {
  return opWordList(ctx, await periodOfWeek(ctx, weekId));
}

// The order problems are taught in: by day, then You Do, Exit Ticket, Homework,
// then problem number. Every list (This week, Family preview, the student and
// parent pages, Records) sorts with this, so they all show the same order.
const SECTION_RANK: Record<string, number> = { youDo: 1, exitTicket: 2, homework: 3 };
export function lessonOrder(q: Doc<"questions">): string {
  const k = planKey(q);
  if (k) return `${k.date}|${SECTION_RANK[k.section] ?? 9}|${String(k.index).padStart(3, "0")}`;
  return `${q.date ?? "9999-99-99"}|9|${String(q.order).padStart(3, "0")}`;
}
export const byLesson = (a: Doc<"questions">, b: Doc<"questions">) => lessonOrder(a).localeCompare(lessonOrder(b)) || a._creationTime - b._creationTime;

// ---------- Planning a new week from the PDFs (Farbod, 2026-11-14) ----------
// "Plan a new week" makes the week right away with first-guess dates, then asks
// for the i-Ready teacher PDF and the quiz. When the AI has read them, the dates
// move to fit: as many school days as the lesson's pacing, and the quiz on the
// date printed on it, or else on the next school day after the lesson. Mr.
// Farbod can click any day on the calendar to set the first day or the quiz
// himself, and then the PDFs no longer move the dates.

export function nextSchoolDay(cal: CalendarInfo, date: string, includeSame = false) {
  for (let i = includeSame ? 0 : 1; i < 60; i++) {
    const d = addDays(date, i);
    if (isSchoolDay(cal, d)) return d;
  }
  return addDays(date, 1);
}

const todayEastern = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });

export const startNewWeek = mutation({
  args: { token: v.string() },
  returns: v.id("planningPeriods"),
  handler: async (ctx, { token }) => {
    await requireTeacher(ctx, token);
    const cal = await loadCalendar(ctx);
    const latest = await newestPeriod(ctx);
    const after = latest ? (latest.quizDate && latest.quizDate > latest.endDate ? latest.quizDate : latest.endDate) : todayEastern();
    const start = nextSchoolDay(cal, after, !latest);
    const taken = await ctx.db.query("planningPeriods").withIndex("by_start", (q) => q.eq("startDate", start)).first();
    if (taken) return taken._id;
    const days = teachingDays(cal, start, addDays(start, 40)).slice(0, 4);
    const endDate = days[days.length - 1] ?? start;
    const quizDate = nextSchoolDay(cal, endDate);
    const prof = await ctx.db.query("teacherProfile").first();
    if (prof?.openPeriodId) await ctx.db.patch(prof._id, { openPeriodId: undefined });
    // Last week becomes a snapshot: its saved instructions are frozen as they were
    if (latest && (await ctx.db.query("dayPlans").withIndex("by_period", (q) => q.eq("periodId", latest._id)).first())) await freezeRules(ctx, latest);
    return await ctx.db.insert("planningPeriods", {
      title: `${start} to ${endDate} (quiz ${quizDate.slice(5)})`,
      startDate: start,
      endDate,
      quizDate,
      datesNote: "First guess: the next school days after last week. Upload the i-Ready teacher PDF and the quiz, and the dates will fit the lesson.",
      kidObjectives: [],
      pacing: [],
      thinkingSteps: [],
      ixlWeekCodes: [],
      lessonConfirmed: false,
      quizConfirmed: false,
      vocabConfirmed: false,
      targetProficiency: 80,
      status: "setup",
    });
  },
});

// Fit the week's dates to the lesson's pacing and the quiz, unless Mr. Farbod set them himself.
export async function proposeDates(ctx: MutationCtx, periodId: Id<"planningPeriods">) {
  const p = await ctx.db.get(periodId);
  if (!p || p.datesLocked) return;
  const cal = await loadCalendar(ctx);
  const lessonDays = p.pacing.length || 4;
  let days = teachingDays(cal, p.startDate, addDays(p.startDate, 60)).slice(0, lessonDays);
  let quizDate = p.quizDatePrinted && p.quizDatePrinted > p.startDate ? p.quizDatePrinted : undefined;
  let note: string;
  if (quizDate) {
    // The quiz date wins: teach on the school days before it
    days = days.filter((d) => d < quizDate!);
    note = `Quiz on the date printed on the quiz. ${days.length} lesson day${days.length === 1 ? "" : "s"} before it${p.pacing.length ? ` (the lesson plans ${p.pacing.length})` : ""}.`;
  } else {
    quizDate = nextSchoolDay(cal, days[days.length - 1] ?? p.startDate);
    note = p.pacing.length
      ? `${p.pacing.length} lesson days from the i-Ready pacing, then the quiz on the next school day. No date is printed on the quiz.`
      : "Lesson days are a first guess until the i-Ready teacher PDF is read.";
  }
  const endDate = days[days.length - 1] ?? p.startDate;
  await ctx.db.patch(periodId, { endDate, quizDate, datesNote: note, title: `${p.startDate} to ${endDate} (quiz ${quizDate.slice(5)})` });
}

// Click a day on the calendar: make it the first day of the week, or the quiz day.
export const setWeekDates = mutation({
  args: { token: v.string(), periodId: v.id("planningPeriods"), startDate: v.optional(v.string()), quizDate: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { token, periodId, startDate, quizDate }) => {
    await requireTeacher(ctx, token);
    const p = await ctx.db.get(periodId);
    if (!p) throw new ConvexError("That week no longer exists.");
    const cal = await loadCalendar(ctx);
    const start = startDate ?? p.startDate;
    const quiz = quizDate ?? p.quizDate;
    if (startDate && startDate !== p.startDate) {
      if (!isSchoolDay(cal, startDate)) throw new ConvexError("That day isn't a school day on the calendar.");
      const plans = await ctx.db.query("dayPlans").withIndex("by_period", (q) => q.eq("periodId", periodId)).collect();
      if (plans.length) throw new ConvexError("This week already has day plans, so its first day can't move. Change the quiz day instead.");
      const other = await ctx.db.query("planningPeriods").withIndex("by_start", (q) => q.eq("startDate", startDate)).first();
      if (other && other._id !== periodId) throw new ConvexError("Another week already starts that day.");
    }
    if (quiz && quiz <= start) throw new ConvexError("The quiz has to come after the first day.");
    if (quizDate && !isSchoolDay(cal, quizDate)) throw new ConvexError("That day isn't a school day on the calendar.");
    const days = quiz ? teachingDays(cal, start, addDays(quiz, -1)) : teachingDays(cal, start, addDays(start, 60)).slice(0, p.pacing.length || 4);
    if (!days.length) throw new ConvexError("There are no school days between the first day and the quiz.");
    const endDate = days[days.length - 1];
    await ctx.db.patch(periodId, {
      startDate: start,
      endDate,
      quizDate: quiz ?? nextSchoolDay(cal, endDate),
      datesLocked: true,
      datesNote: `Set by you: ${days.length} lesson day${days.length === 1 ? "" : "s"}${p.pacing.length && p.pacing.length !== days.length ? `, while the i-Ready pacing plans ${p.pacing.length}` : ""}.`,
      title: `${start} to ${endDate} (quiz ${(quiz ?? "").slice(5)})`,
    });
    return null;
  },
});

// One month of the calendar, for moving around freely: school days, days off,
// and every planned week's lesson days and quiz.
export const calendarMonth = query({
  args: { token: v.string(), month: v.optional(v.string()), periodId: v.optional(v.id("planningPeriods")) },
  handler: async (ctx, { token, month, periodId }) => {
    await requireTeacher(ctx, token);
    const cal = await loadCalendar(ctx);
    const current = periodId ? await ctx.db.get(periodId) : await latestPeriod(ctx);
    const ym = month && /^\d{4}-\d{2}$/.test(month) ? month : (current?.startDate ?? todayEastern()).slice(0, 7);
    const [y, m] = ym.split("-").map(Number);
    const first = `${ym}-01`;
    const nextFirst = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
    const periods = (await ctx.db.query("planningPeriods").collect()).filter((p) => p.startDate < nextFirst && (p.quizDate ?? p.endDate) >= first);
    const marks = new Map<string, { kind: string; label: string; periodId: string }>();
    for (const p of periods) {
      const t = teachingDays(cal, p.startDate, p.endDate).slice(0, p.pacing.length || 99);
      t.forEach((d, i) => marks.set(d, { kind: "teaching", label: `Day ${i + 1}${p._id === current?._id ? "" : ` · ${p.lessonTitle ?? "other week"}`}`, periodId: p._id }));
      if (p.quizDate) marks.set(p.quizDate, { kind: "quiz", label: "Quiz", periodId: p._id });
    }
    const days: Array<{ date: string; day: number; kind: string; label: string; periodId: string | null; today: boolean } | null> = [];
    for (let i = 0; i < toDate(first).getUTCDay(); i++) days.push(null);
    const today = todayEastern();
    for (let d = first; d < nextFirst; d = addDays(d, 1)) {
      const off = cal.off.get(d);
      const wd = weekday(d);
      let kind = "school";
      let label = "";
      if (wd === "Sat" || wd === "Sun") kind = "weekend";
      else if (off) { kind = "off"; label = off.label.split(" - ")[0].split(" / ")[0]; }
      else if (cal.coversFrom && (d < cal.coversFrom || (cal.coversUntil && d > cal.coversUntil))) kind = "off";
      const mk = marks.get(d);
      if (mk && kind !== "weekend") { kind = mk.kind; label = mk.label; }
      days.push({ date: d, day: Number(d.slice(8)), kind, label: d === today && !label ? "Today" : label, periodId: mk?.periodId ?? null, today: d === today });
    }
    while (days.length % 7) days.push(null);
    const NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    return {
      month: ym,
      title: `${NAMES[m - 1]} ${y}`,
      prev: m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`,
      next: m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`,
      today: today.slice(0, 7),
      days,
      weeks: periods.map((p) => ({ _id: p._id, title: p.lessonTitle ?? p.title, startDate: p.startDate, endDate: p.endDate, quizDate: p.quizDate ?? null, current: p._id === current?._id })),
    };
  },
});

// One-time: weeks made before the PDFs could set dates keep the dates they have.
export const lockExistingDates = internalMutation({
  args: {},
  returns: v.number(),
  handler: async (ctx) => {
    let n = 0;
    for (const p of await ctx.db.query("planningPeriods").collect()) if (p.datesLocked === undefined) { await ctx.db.patch(p._id, { datesLocked: true }); n++; }
    return n;
  },
});

// One-time repair, 2026-11-14: Lesson 10 and its quiz were dropped on This week while it
// still showed the Nov 9 week. Put the Nov 9 week back (Mon 11/9 to Fri 11/13, quiz Mon 11/16,
// its own quiz read again), and give Lesson 10 its own week from Tue 11/17 with the quiz on
// Mon 11/30, the quiz day Mr. Farbod picked. Then read the Lesson 10 PDF there.
export const repairLesson10 = internalMutation({
  args: { oldPeriodId: v.id("planningPeriods"), lessonUploadId: v.id("uploads"), quizUploadId: v.id("uploads"), oldQuizUploadId: v.id("uploads") },
  returns: v.id("planningPeriods"),
  handler: async (ctx, { oldPeriodId, lessonUploadId, quizUploadId, oldQuizUploadId }) => {
    const cal = await loadCalendar(ctx);
    await ctx.db.patch(oldPeriodId, { endDate: "2026-11-13", quizDate: "2026-11-16", datesLocked: true, datesNote: "Restored: Mon 11/9 to Fri 11/13, quiz Mon 11/16.", title: "2026-11-09 to 2026-11-13 (quiz 11-16)" });
    const start = nextSchoolDay(cal, "2026-11-16");
    const quizDate = "2026-11-30";
    const days = teachingDays(cal, start, addDays(quizDate, -1));
    const newId = await ctx.db.insert("planningPeriods", {
      title: `${start} to ${days[days.length - 1]} (quiz 11-30)`,
      startDate: start,
      endDate: days[days.length - 1] ?? start,
      quizDate,
      datesLocked: true,
      datesNote: `Quiz day set by you (Mon 11/30). ${days.length} lesson days before it on the school calendar.`,
      kidObjectives: [], pacing: [], thinkingSteps: [], ixlWeekCodes: [],
      lessonConfirmed: false, quizConfirmed: true, vocabConfirmed: false, targetProficiency: 80, status: "setup",
    });
    await ctx.db.patch(lessonUploadId, { periodId: newId, readStatus: "not_read", readMessage: undefined });
    await ctx.db.patch(quizUploadId, { periodId: newId });
    // The quiz types read from the new quiz belong to the new week
    for (const t of (await ctx.db.query("quizItemTypes").withIndex("by_period", (q) => q.eq("periodId", oldPeriodId)).collect())) await ctx.db.patch(t._id, { periodId: newId });
    // Read the Nov 9 week's own quiz again, and the Lesson 10 PDF in its new week
    for (const [uploadId, kind] of [[oldQuizUploadId, "read_quiz"], [lessonUploadId, "read_lesson"]] as const) {
      const u = await ctx.db.get(uploadId);
      if (!u) continue;
      await ctx.db.patch(uploadId, { readStatus: "reading" });
      const jobId = await ctx.db.insert("jobs", { kind, requesterId: "teacher", targetId: u.periodId!, status: "running" });
      await ctx.scheduler.runAfter(0, kind === "read_quiz" ? internal.aiPlan.readQuiz : internal.aiPlan.readLesson, { jobId, uploadId });
    }
    const prof = await ctx.db.query("teacherProfile").first();
    if (prof?.openPeriodId) await ctx.db.patch(prof._id, { openPeriodId: undefined });
    return newId;
  },
});

// When the calendar changes, every week that hasn't started drafting fits its lesson days
// again: the school days from its first day to the day before its quiz.
export async function refitWeeks(ctx: MutationCtx) {
  const cal = await loadCalendar(ctx);
  for (const p of await ctx.db.query("planningPeriods").collect()) {
    if (!p.quizDate) continue;
    const plans = await ctx.db.query("dayPlans").withIndex("by_period", (q) => q.eq("periodId", p._id)).first();
    if (plans) continue; // a week with day plans keeps its days
    const days = teachingDays(cal, p.startDate, addDays(p.quizDate, -1));
    if (!days.length) continue;
    const endDate = days[days.length - 1];
    const note = p.datesLocked ? `Quiz day set by you (${weekday(p.quizDate)} ${p.quizDate.slice(5).replace("-", "/")}). ${days.length} lesson day${days.length === 1 ? "" : "s"} before it on the school calendar.` : p.datesNote;
    if (endDate !== p.endDate || note !== p.datesNote) await ctx.db.patch(p._id, { endDate, datesNote: note, title: `${p.startDate} to ${endDate} (quiz ${p.quizDate.slice(5)})` });
  }
}

// One-time, 2026-11-14: confirm on the new calendar the days off already confirmed on the old one, then refit.
export const carryConfirmedDays = internalMutation({
  args: {},
  returns: v.number(),
  handler: async (ctx) => {
    const all = await ctx.db.query("calendarDays").collect();
    const confirmed = new Set(all.filter((d) => d.confirmed).map((d) => `${d.date}|${d.kind}`));
    let n = 0;
    for (const d of all) if (!d.confirmed && confirmed.has(`${d.date}|${d.kind}`)) { await ctx.db.patch(d._id, { confirmed: true }); n++; }
    await refitWeeks(ctx);
    return n;
  },
});

// Read one uploaded lesson or quiz again (used to redo a reading the AI got wrong).
export const rereadUpload = internalMutation({
  args: { uploadId: v.id("uploads") },
  returns: v.id("jobs"),
  handler: async (ctx, { uploadId }) => {
    const u = await ctx.db.get(uploadId);
    if (!u) throw new ConvexError("That file isn't saved.");
    const kind = u.kind === "iready_teacher" ? "read_lesson" : "read_quiz";
    await ctx.db.patch(uploadId, { readStatus: "reading", readMessage: undefined });
    const jobId = await ctx.db.insert("jobs", { kind, requesterId: "teacher", targetId: u.periodId ?? uploadId, status: "running" });
    await ctx.scheduler.runAfter(0, kind === "read_lesson" ? internal.aiPlan.readLesson : internal.aiPlan.readQuiz, { jobId, uploadId });
    return jobId;
  },
});

// Save a new version of a saved instruction (the old version is kept, not active).
export const newInstructionVersion = internalMutation({
  args: { kind: instructionKind, text: v.string() },
  returns: v.number(),
  handler: async (ctx, { kind, text }) => {
    const all = await ctx.db.query("planningInstructions").withIndex("by_kind", (q) => q.eq("kind", kind)).collect();
    const current = all.find((i) => i.active);
    if (current) await ctx.db.patch(current._id, { active: false });
    const version = Math.max(0, ...all.map((i) => i.version)) + 1;
    await ctx.db.insert("planningInstructions", { kind, text, version, source: current?.source ?? "farbod", active: true });
    return version;
  },
});

// A new week plans itself (Farbod, 2026-11-14): as soon as it has both the solved
// i-Ready teacher PDF and the quiz, generating starts on its own. The AI reads both PDFs
// (dates, thinking steps, goal, vocabulary), then drafts every day and its questions,
// with as many questions as he asked for last time. Nothing reaches families until he
// approves it and shows the week.
export async function autoGenerate(ctx: MutationCtx, periodId: Id<"planningPeriods">) {
  const lesson = await latestUpload(ctx, periodId, "iready_teacher");
  const quiz = await latestUpload(ctx, periodId, "quiz");
  if (!lesson || !quiz) return false;
  if (await ctx.db.query("dayPlans").withIndex("by_period", (q) => q.eq("periodId", periodId)).first()) return false;
  if (await ctx.db.query("generationRuns").withIndex("by_period", (q) => q.eq("periodId", periodId)).first()) return false;
  const lastRun = (await ctx.db.query("generationRuns").collect()).sort((a, b) => b.startedAt - a.startedAt)[0];
  const count = Math.min(Math.max(lastRun?.requested ?? 48, 6), 150);
  const runId = await ctx.db.insert("generationRuns", { periodId, requested: count, perDay: [], stage: "reading", startedAt: Date.now() });
  await ctx.scheduler.runAfter(0, internal.aiPlan.runGeneration, { runId });
  return true;
}

// Markdown the AI sometimes adds (**each**) would print as stars; the pages mark the words themselves.
const plain = (t: string) => t.replace(/\*\*(.+?)\*\*/g, "$1").replace(/__(.+?)__/g, "$1");
export function stripMarkup<T>(v: T): T {
  if (typeof v === "string") return plain(v) as any;
  if (Array.isArray(v)) return v.map(stripMarkup) as any;
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as any).map(([k, x]) => [k, stripMarkup(x)])) as any;
  return v;
}

// One-time: take the stars out of day plans and questions already saved.
export const stripSavedMarkup = internalMutation({
  args: {},
  returns: v.number(),
  handler: async (ctx) => {
    let n = 0;
    for (const p of await ctx.db.query("dayPlans").collect()) {
      const fields: any = {};
      for (const sec of ["doNow", "iDo", "weDo", "youDo", "exitTicket", "earlyFinishers", "homework"] as const) {
        const clean = stripMarkup(p[sec]);
        if (JSON.stringify(clean) !== JSON.stringify(p[sec])) fields[sec] = clean;
      }
      if (Object.keys(fields).length) { await ctx.db.patch(p._id, fields); n++; }
    }
    for (const q of await ctx.db.query("questions").collect()) {
      const fields: any = {};
      for (const k of ["prompt", "answer", "reasoning"] as const) if (q[k] && plain(q[k]!) !== q[k]) fields[k] = plain(q[k]!);
      if (q.steps && JSON.stringify(stripMarkup(q.steps)) !== JSON.stringify(q.steps)) fields.steps = stripMarkup(q.steps);
      if (Object.keys(fields).length) { await ctx.db.patch(q._id, fields); n++; }
    }
    return n;
  },
});

// The PDFs make themselves (Farbod, 2026-11-14): after a day is drafted, a problem is
// refined, or a file is rewritten, the week's PDFs are made again, about a minute
// later, so several changes in a row make the PDFs once.
export async function scheduleDocuments(ctx: MutationCtx, periodId: Id<"planningPeriods">) {
  if (await missingSources(ctx, periodId)) return;
  const target = `${periodId}:documents`;
  const recent = await ctx.db.query("jobs").withIndex("by_target", (q) => q.eq("targetId", target)).order("desc").first();
  // One already waiting to start covers this change too
  if (recent && recent.status === "running" && recent.message === "queued") return;
  const jobId = await ctx.db.insert("jobs", { kind: "make_documents", requesterId: "teacher", targetId: target, status: "running", message: "queued" });
  await ctx.scheduler.runAfter(60_000, internal.planning.startQueuedDocuments, { jobId, periodId });
}

export const startQueuedDocuments = internalMutation({
  args: { jobId: v.id("jobs"), periodId: v.id("planningPeriods") },
  returns: v.null(),
  handler: async (ctx, { jobId, periodId }) => {
    // Still drafting? Wait for it, so the PDFs are made once with every day in them
    const run = await ctx.db.query("generationRuns").withIndex("by_period", (q) => q.eq("periodId", periodId)).order("desc").first();
    if (run && (await runInProgress(ctx, run))) {
      await ctx.scheduler.runAfter(60_000, internal.planning.startQueuedDocuments, { jobId, periodId });
      return null;
    }
    await ctx.db.patch(jobId, { message: undefined });
    await ctx.scheduler.runAfter(0, internal.pdf.makeDocuments, { jobId, periodId });
    return null;
  },
});

// Problems the pages can't stack (no whole equation) or that broke the week's steps are
// refined automatically, once, with a note saying exactly what to fix. Up to 2 tries each.
export async function autoFixDay(ctx: MutationCtx, planId: Id<"dayPlans">) {
  const plan = await ctx.db.get(planId);
  if (!plan) return 0;
  const period = await ctx.db.get(plan.periodId);
  if (!period) return 0;
  const chant = chantOf(period);
  const qs = (await ctx.db.query("questions").collect()).filter((q) => q.planId === planId && q.status !== "rejected");
  let n = 0;
  for (const q of qs) {
    const k = planKey(q);
    const item = k ? plan[k.section][k.index] : null;
    if (!item || (q.refinedCount ?? 0) >= 2) continue;
    const notes: string[] = [];
    const off = item.steps.length ? chantProblems(item.steps, chant) : null;
    if (off) notes.push(`Use exactly this week's thinking steps, one line each, in order: ${chant.map((c) => c.name).join(" → ")}.`);
    if (/\d\.\d/.test(item.prompt) && !workFor(item.steps, item.prompt, chant, item.answer).length)
      notes.push(`Write the solving step as one whole equation with every number in full, using the problem's own numbers, like "${chant.find((c) => c.role === "compute")?.name ?? "SOLVE it"}: 54.5 × 3.4 = 185.3", so it can be stacked.`);
    if (!notes.length) continue;
    const running = await ctx.db.query("jobs").withIndex("by_target", (x) => x.eq("targetId", q._id)).order("desc").first();
    if (running?.status === "running") continue;
    const jobId = await ctx.db.insert("jobs", { kind: "refine_question", requesterId: "teacher", targetId: q._id, status: "running" });
    await ctx.scheduler.runAfter(0, internal.aiPlan.refineQuestion, { jobId, questionId: q._id, note: `Automatic fix: ${notes.join(" ")} Keep everything else.` });
    n++;
  }
  return n;
}

// Run the automatic fixes on every day of a week (used once for the Dec 1 week)
export const autoFixWeek = internalMutation({
  args: { periodId: v.id("planningPeriods") },
  returns: v.number(),
  handler: async (ctx, { periodId }) => {
    let n = 0;
    for (const p of await ctx.db.query("dayPlans").withIndex("by_period", (q) => q.eq("periodId", periodId)).collect()) if (p.status !== "rejected") n += await autoFixDay(ctx, p._id);
    await scheduleDocuments(ctx, periodId);
    return n;
  },
});

// One time (2026-11-14): freeze the saved instructions of past weeks that were drafted,
// as they stood when the next week began.
export const snapshotPastWeeks = internalMutation({
  args: {},
  returns: v.array(v.string()),
  handler: async (ctx) => {
    const all = await ctx.db.query("planningPeriods").withIndex("by_start").collect();
    const out: string[] = [];
    for (let i = 0; i < all.length - 1; i++) {
      const p = all[i];
      if (p.rulesSnapshot) continue;
      if (!(await ctx.db.query("dayPlans").withIndex("by_period", (q) => q.eq("periodId", p._id)).first())) continue;
      const next = all.slice(i + 1).reduce((t, x) => Math.min(t, x._creationTime), Infinity);
      await freezeRules(ctx, p, next);
      const fresh = (await ctx.db.get(p._id))!;
      const docs = await Promise.all(fresh.rulesSnapshot!.instructionIds.map((id) => ctx.db.get(id)));
      out.push(`${p.startDate}: ${docs.map((d) => `${d?.kind} v${d?.version}`).join(", ")}`);
    }
    return out;
  },
});

// Make a week's PDFs again (used after a one-time cleanup of saved text).
export const queueDocuments = internalMutation({
  args: { periodId: v.id("planningPeriods") },
  returns: v.null(),
  handler: async (ctx, { periodId }) => {
    await scheduleDocuments(ctx, periodId);
    return null;
  },
});
