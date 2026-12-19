import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

// Every student and family row is synthetic. The real roster never goes here.

export const role = v.union(v.literal("teacher"), v.literal("parent"), v.literal("student"));

export const questionSource = v.union(
  v.literal("farbod"),
  v.literal("sped_teacher"),
  v.literal("ai_extracted"),
  v.literal("ai_generated"),
  v.literal("sample"), // placeholder questions until Farbod's worksheets are imported
);

export const reviewStatus = v.union(
  v.literal("needs_review"),
  v.literal("approved"),
  v.literal("rejected"),
);

export const aiKind = v.union(
  v.literal("extract"),
  v.literal("reasoning"),
  v.literal("find_videos"),
  v.literal("practice_questions"),
  v.literal("explain"),
  v.literal("check_answer"),
  v.literal("family_message"),
  v.literal("read_calendar"),
  v.literal("read_lesson"),
  v.literal("read_quiz"),
  v.literal("draft_day"),
  v.literal("monday_message"),
  v.literal("make_documents"), // not an AI call: building the PDFs
  v.literal("teacher_notes"),
  v.literal("refine_question"),
  v.literal("iep_scaffolds"),
  v.literal("refine_artifact"),
  v.literal("refine_message"),
  v.literal("progress_text"),
);

// The files the AI makes for each day. Each needs Mr. Farbod's approval.
export const artifactKind = v.union(
  v.literal("handout"),
  v.literal("exemplar"),
  v.literal("homework"),
  v.literal("homework_key"),
  v.literal("iep_version"),
);

// ---------- Planning (Milestone 2 Experiences 2 and 3) ----------

export const uploadKind = v.union(
  v.literal("school_calendar"),
  v.literal("iready_teacher"),
  v.literal("iready_student"),
  v.literal("quiz"),
  v.literal("example_handout"),
  v.literal("example_exemplar"),
  v.literal("example_homework"),
  v.literal("example_homework_answers"),
  v.literal("school_logo"),
);

export const calendarKind = v.union(
  v.literal("day_off"),
  v.literal("pd_day"),
  v.literal("half_day"),
  v.literal("first_day"),
  v.literal("last_day"),
  v.literal("end_of_quarter"),
);

export const difficulty3 = v.union(v.literal("easy"), v.literal("on_level"), v.literal("hard"));

// The unit of each number in a problem ("dollars per yard", "yards"), and of the
// answer (of: "answer"). Written by the AI with the problem, shown on the card,
// and approved with it; the worked animation's units line comes from these.
export const unitTag = v.object({ of: v.string(), unit: v.string() });

// One problem on a handout or homework. The answer and steps make the exemplar.
export const planItem = v.object({
  prompt: v.string(),
  choices: v.array(v.string()), // empty unless multiple choice
  answer: v.string(),
  steps: v.array(v.string()), // the worked steps, one per thinking step
  quizItemOrder: v.number(), // which quiz question type it practices, 0 if none
  difficulty: difficulty3,
  workLines: v.number(), // blank lines of work space on the printed handout
  units: v.optional(v.array(unitTag)),
});

export const instructionKind = v.union(
  v.literal("school_rules"),
  v.literal("homework"),
  v.literal("handout"),
  v.literal("exemplar"),
  v.literal("operation_words"),
);

export const stepRole = v.union(v.literal("estimate"), v.literal("line_up"), v.literal("fill_zeros"), v.literal("compute"), v.literal("check"), v.literal("other"));

export const reasonTag = v.union(
  v.literal("wrong_answer"),
  v.literal("wrong_method"),
  v.literal("wrong_topic"),
  v.literal("ignored_family_note"),
  v.literal("translation_error"),
  v.literal("unreadable"),
  v.literal("other"),
);

export default defineSchema({
  sessions: defineTable({
    token: v.string(),
    role,
    accountId: v.string(), // "teacher", or a families/students _id
    expiresAt: v.number(),
  }).index("by_token", ["token"]),

  failedSignIns: defineTable({ as: role }),

  jobs: defineTable({
    kind: aiKind,
    requesterId: v.string(),
    targetId: v.string(),
    status: v.union(v.literal("running"), v.literal("done"), v.literal("failed"), v.literal("refused")),
    message: v.optional(v.string()),
    aiOutputId: v.optional(v.id("aiOutputs")),
    resultId: v.optional(v.string()),
    // While the AI writes: problems written so far, out of how many asked for
    progress: v.optional(v.number()),
    progressOf: v.optional(v.number()),
  }).index("by_target", ["targetId"]),

  // One press of "Generate questions" on This week: read the quiz and the
  // i-Ready lesson if they're new, then draft every day with the asked-for
  // number of questions. Progress is read from the day jobs.
  generationRuns: defineTable({
    periodId: v.id("planningPeriods"),
    requested: v.number(),
    perDay: v.array(v.object({ date: v.string(), youDo: v.number(), exitTicket: v.number(), homework: v.number() })),
    stage: v.union(v.literal("reading"), v.literal("drafting"), v.literal("failed")),
    message: v.optional(v.string()),
    startedAt: v.number(),
  }).index("by_period", ["periodId"]),

  weeks: defineTable({
    weekNumber: v.number(),
    startDate: v.string(),
    endDate: v.string(),
    standardCode: v.string(),
    standardEn: v.string(),
    standardEs: v.string(),
    status: v.union(v.literal("draft"), v.literal("published")),
    publishedAt: v.optional(v.number()),
  }).index("by_weekNumber", ["weekNumber"]),

  importRuns: defineTable({
    weekId: v.id("weeks"),
    files: v.array(v.string()),
    startedAt: v.number(),
    finishedAt: v.optional(v.number()),
    questionsFound: v.number(),
    questionsFlagged: v.number(),
    errors: v.array(v.string()),
  }).index("by_week", ["weekId"]),

  questions: defineTable({
    weekId: v.id("weeks"),
    setting: v.union(
      v.literal("classwork"),
      v.literal("homework"),
      v.literal("exit_ticket"),
      v.literal("practice"),
    ),
    order: v.number(),
    prompt: v.string(),
    answer: v.string(),
    reasoning: v.optional(v.string()),
    // An AI reasoning draft waits here until Farbod uses, edits, or discards it,
    // so families never see unreviewed reasoning.
    reasoningDraft: v.optional(v.string()),
    reasoningDraftOutputId: v.optional(v.id("aiOutputs")),
    difficulty: v.union(v.literal("easy"), v.literal("similar"), v.literal("hard")),
    source: questionSource,
    sourcePage: v.optional(v.string()),
    unreadable: v.optional(v.boolean()), // the AI couldn't read part of the page
    basedOnQuestionId: v.optional(v.id("questions")),
    aiOutputId: v.optional(v.id("aiOutputs")),
    createdFor: v.optional(v.id("students")), // practice question a student asked for
    // For problems from a day plan: which plan, day, and quiz question type.
    // Farbod reviews each one; a rejected one is left out of the PDFs.
    planId: v.optional(v.id("dayPlans")),
    date: v.optional(v.string()),
    choices: v.optional(v.array(v.string())),
    steps: v.optional(v.array(v.string())),
    units: v.optional(v.array(unitTag)),
    quizItemOrder: v.optional(v.number()),
    refinedCount: v.optional(v.number()), // times the AI rewrote it from his note
    status: reviewStatus,
    reviewedAt: v.optional(v.number()),
  })
    .index("by_week", ["weekId"])
    .index("by_week_status", ["weekId", "status"])
    .index("by_basedOn", ["basedOnQuestionId"]),

  resources: defineTable({
    questionId: v.id("questions"),
    url: v.string(),
    title: v.string(),
    foundBy: v.union(v.literal("ai"), v.literal("farbod")),
    linkCheck: v.union(v.literal("works"), v.literal("broken"), v.literal("unchecked")),
    checkedAt: v.optional(v.number()),
    aiOutputId: v.optional(v.id("aiOutputs")),
    status: reviewStatus,
    rejectReason: v.optional(v.string()),
  }).index("by_question", ["questionId"]),

  aiOutputs: defineTable({
    kind: aiKind,
    requestedBy: role,
    requesterId: v.string(),
    inputRefs: v.array(v.string()),
    promptVersion: v.string(),
    model: v.string(),
    output: v.string(), // exactly what came back, never overwritten
    outcome: v.union(v.literal("shown"), v.literal("refused"), v.literal("failed")),
    error: v.optional(v.string()),
    latencyMs: v.number(),
    inputTokens: v.number(),
    outputTokens: v.number(),
    estimatedCostUsd: v.number(),
  })
    .index("by_kind", ["kind"])
    .index("by_requester", ["requesterId"]),

  corrections: defineTable({
    aiOutputId: v.optional(v.id("aiOutputs")),
    targetTable: v.string(),
    targetId: v.string(),
    field: v.string(),
    originalValue: v.string(),
    correctedValue: v.string(),
    reasonTag,
    note: v.optional(v.string()),
    correctedAt: v.number(),
  }).index("by_target", ["targetId"]),

  families: defineTable({
    displayName: v.string(),
    preferredLanguage: v.union(v.literal("es"), v.literal("en")),
    device: v.union(v.literal("phone_only"), v.literal("phone_and_computer")),
    demoPin: v.string(), // synthetic account, so the PIN is shown on the teacher page
    notes: v.string(),
  }).index("by_pin", ["demoPin"]),

  students: defineTable({
    displayName: v.string(),
    section: v.string(),
    familyId: v.id("families"),
    demoPin: v.string(),
  })
    .index("by_family", ["familyId"])
    .index("by_pin", ["demoPin"]),

  familyMessages: defineTable({
    familyId: v.id("families"),
    studentId: v.id("students"),
    weekId: v.id("weeks"),
    teacherNote: v.string(),
    aiOutputId: v.optional(v.id("aiOutputs")),
    draftEn: v.optional(v.string()),
    draftEs: v.optional(v.string()),
    finalText: v.optional(v.string()),
    language: v.union(v.literal("es"), v.literal("en")),
    status: v.union(
      v.literal("drafting"),
      v.literal("draft"),
      v.literal("approved"),
      v.literal("declined"),
      v.literal("copied"),
      v.literal("failed"),
    ),
    decidedAt: v.optional(v.number()),
  })
    .index("by_week", ["weekId"])
    .index("by_student_week", ["studentId", "weekId"]),

  attempts: defineTable({
    studentId: v.id("students"),
    questionId: v.id("questions"),
    answerGiven: v.string(),
    checkedBy: v.union(v.literal("rule"), v.literal("ai")),
    result: v.union(v.literal("correct"), v.literal("incorrect"), v.literal("unsure")),
    aiOutputId: v.optional(v.id("aiOutputs")),
  })
    .index("by_student_question", ["studentId", "questionId"])
    .index("by_question", ["questionId"]),

  uploads: defineTable({
    kind: uploadKind,
    fileName: v.string(),
    storageId: v.optional(v.id("_storage")),
    pageImages: v.optional(v.array(v.id("_storage"))), // a quiz saved as images
    text: v.optional(v.string()), // text of a .docx, extracted on Farbod's computer
    periodId: v.optional(v.id("planningPeriods")),
    exampleDate: v.optional(v.string()), // for example files: the day they were for
    readStatus: v.union(v.literal("not_read"), v.literal("reading"), v.literal("read"), v.literal("couldnt_read")),
    readMessage: v.optional(v.string()),
    coversFrom: v.optional(v.string()), // calendar: first day of school
    coversUntil: v.optional(v.string()), // calendar: last day of school
  })
    .index("by_kind", ["kind"])
    .index("by_period", ["periodId"]),

  calendarDays: defineTable({
    date: v.string(), // YYYY-MM-DD
    kind: calendarKind,
    label: v.string(),
    source: v.union(v.literal("ai"), v.literal("farbod")),
    confirmed: v.boolean(),
    uploadId: v.id("uploads"),
    aiOutputId: v.optional(v.id("aiOutputs")),
  })
    .index("by_date", ["date"])
    .index("by_upload", ["uploadId"]),

  planningPeriods: defineTable({
    title: v.string(),
    startDate: v.string(),
    endDate: v.string(),
    quizDate: v.optional(v.string()),
    // New-week dates (Farbod, 2026-11-14): proposed from the PDFs, or set by clicking the calendar
    quizDatePrinted: v.optional(v.string()), // the date printed on the quiz, if any
    datesNote: v.optional(v.string()), // where the dates came from, shown on Planning
    datesLocked: v.optional(v.boolean()), // Mr. Farbod set them himself; the PDFs no longer move them
    // The snapshot (Farbod, 2026-11-14): when a newer week starts, the saved instructions this
    // week was made with (handout, homework, exemplar, operation words…) are frozen here, so
    // bringing the week back shows and refines it exactly as it was.
    rulesSnapshot: v.optional(v.object({ savedAt: v.number(), instructionIds: v.array(v.id("planningInstructions")) })),
    lessonTitle: v.optional(v.string()),
    standardCode: v.optional(v.string()),
    standardText: v.optional(v.string()),
    standardKid: v.optional(v.string()), // the standard in student-friendly words
    standardEs: v.optional(v.string()), // the same, in Spanish (the student version)
    // The official standard as written is what Mr. Farbod and families see;
    // students see standardKid. The Spanish is a translation, not an official text.
    standardTextEs: v.optional(v.string()),
    swbat: v.optional(v.string()),
    kidObjectives: v.array(v.string()),
    fluencySkill: v.optional(v.string()),
    pacing: v.array(v.object({ day: v.number(), title: v.string(), minutes: v.string() })),
    thinkingSteps: v.array(v.string()),
    // Each step with how to do it and a tiny example, for the handout box
    thinkingStepDetails: v.optional(v.array(v.object({ step: v.string(), how: v.string(), example: v.string(), role: v.optional(stepRole) }))),
    // The job each thinking step does, in the same order (mathLayout.ts chantOf): the one place every page looks
    stepRoles: v.optional(v.array(stepRole)),
    ixlWeekCodes: v.array(v.string()), // entered by Farbod
    lessonConfirmed: v.boolean(),
    quizConfirmed: v.boolean(),
    vocabConfirmed: v.boolean(),
    targetProficiency: v.number(),
    status: v.union(v.literal("setup"), v.literal("planning"), v.literal("published")),
  }).index("by_start", ["startDate"]),

  quizItemTypes: defineTable({
    periodId: v.id("planningPeriods"),
    order: v.number(),
    skill: v.string(),
    format: v.string(),
    description: v.string(),
    vocabulary: v.array(v.string()),
    confirmed: v.boolean(),
    aiOutputId: v.optional(v.id("aiOutputs")),
  }).index("by_period", ["periodId"]),

  vocabularyTerms: defineTable({
    periodId: v.id("planningPeriods"),
    term: v.string(),
    termEs: v.string(),
    meaning: v.string(),
    example: v.string(),
    source: v.union(v.literal("ai"), v.literal("farbod")),
    confirmed: v.boolean(),
  }).index("by_period", ["periodId"]),

  planningInstructions: defineTable({
    kind: instructionKind,
    text: v.string(),
    version: v.number(),
    source: v.union(v.literal("school"), v.literal("farbod")),
    active: v.boolean(),
  }).index("by_kind", ["kind"]),

  dayPlans: defineTable({
    periodId: v.id("planningPeriods"),
    date: v.string(),
    lessonDay: v.number(),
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
    ixlTonight: v.array(v.string()), // entered by Farbod, never by AI
    // The IEP part of the lesson: one support per accommodation type the class needs
    iepSupports: v.optional(v.array(v.object({ accommodation: v.string(), support: v.string() }))),
    // For the student versions (IEP): a hint, a started first step, and a
    // sentence frame for each problem, plus a word bank. Written by the AI
    // from the problems only; it never sees any student.
    iepScaffolds: v.optional(v.object({
      wordBank: v.array(v.object({ term: v.string(), termEs: v.string() })),
      items: v.array(v.object({ section: v.string(), index: v.number(), problemStart: v.optional(v.string()), hint: v.string(), started: v.string(), frame: v.string() })),
      aiOutputId: v.optional(v.id("aiOutputs")),
    })),
    // Margin notes for the exemplar, like Farbod's: timing, HOT questions, checks
    teacherNotes: v.optional(v.object({
      sections: v.array(v.object({ section: v.string(), minutes: v.string(), notes: v.array(v.string()) })),
      misconception: v.string(),
      aiOutputId: v.optional(v.id("aiOutputs")),
    })),
    instructionVersions: v.array(v.string()),
    aiOutputId: v.optional(v.id("aiOutputs")),
    status: reviewStatus,
  })
    .index("by_period", ["periodId"])
    .index("by_period_date", ["periodId", "date"]),

  // Counts from Farbod's local roster and IEP files (scripts/local). No names,
  // phone numbers, or IEP text ever reach the platform.
  classSummary: defineTable({
    students: v.number(),
    studentsBySection: v.array(v.object({ section: v.string(), count: v.number() })),
    studentsWithIep: v.number(),
    accommodations: v.array(v.object({ type: v.string(), total: v.number(), bySection: v.array(v.object({ section: v.string(), count: v.number() })) })),
    // Student versions of the handout: a letter, the supports printed on it,
    // and how many students get it. Who gets which stays on Farbod's Mac.
    profiles: v.optional(v.array(v.object({ label: v.string(), accommodations: v.array(v.string()), students: v.number() }))),
    madeAt: v.string(),
  }),

  // PDFs made from the plan for Farbod to download and put in Google Drive.
  documents: defineTable({
    periodId: v.id("planningPeriods"),
    date: v.optional(v.string()), // empty for the week overview
    kind: v.union(v.literal("handout"), v.literal("exemplar"), v.literal("homework"), v.literal("homework_key"), v.literal("day_zip"), v.literal("week_zip"), v.literal("approved_questions"), v.literal("iep_handout"), v.literal("week_overview")), // week_overview: older builds only
    profile: v.optional(v.string()), // iep_handout: the version letter
    folder: v.optional(v.string()), // the day's folder name, e.g. "11-09 Mon"
    fileName: v.string(),
    storageId: v.id("_storage"),
    approved: v.boolean(), // false: the day wasn't approved yet, so the PDF says DRAFT
  }).index("by_period", ["periodId"]),

  // The Monday message to all families about the week, drafted from the plan.
  // A short personalized progress text for one student's family, for Trello
  // (Farbod, 2026-11-14). Synthetic students only until the school approves in writing.
  progressTexts: defineTable({
    studentId: v.id("students"),
    periodId: v.id("planningPeriods"),
    language: v.union(v.literal("en"), v.literal("es"), v.literal("zh")),
    facts: v.string(), // JSON of the counts the text was written from, kept with it
    text: v.optional(v.string()),
    textEn: v.optional(v.string()),
    status: v.union(v.literal("drafting"), v.literal("draft"), v.literal("approved"), v.literal("declined"), v.literal("on_trello"), v.literal("failed")),
    aiOutputId: v.optional(v.id("aiOutputs")),
    trelloUrl: v.optional(v.string()),
    message: v.optional(v.string()),
  })
    .index("by_period", ["periodId"])
    .index("by_student", ["studentId"]),

  mondayMessages: defineTable({
    periodId: v.id("planningPeriods"),
    aiOutputId: v.optional(v.id("aiOutputs")),
    draftEn: v.string(),
    draftEs: v.string(),
    draftZh: v.string(),
    finalEn: v.optional(v.string()),
    finalEs: v.optional(v.string()),
    finalZh: v.optional(v.string()),
    checks: v.array(v.string()), // numbers, codes, or dates missing from a translation
    status: v.union(v.literal("draft"), v.literal("approved"), v.literal("declined"), v.literal("copied")),
  }).index("by_period", ["periodId"]),

  // Mr. Farbod's review of each AI-made file for a day. No row means waiting.
  artifactReviews: defineTable({
    planId: v.id("dayPlans"),
    kind: artifactKind,
    profile: v.optional(v.string()),
    status: v.union(v.literal("approved"), v.literal("needs_review")),
    reviewedAt: v.number(),
  }).index("by_plan", ["planId"]),

  // Google Drive links for the Monday message, one per day and file, pasted by
  // Mr. Farbod. Each is opened without signing in to check families can see it.
  weekLinks: defineTable({
    periodId: v.id("planningPeriods"),
    date: v.string(), // "" for the week's folder
    kind: v.union(v.literal("handout"), v.literal("exemplar"), v.literal("homework"), v.literal("homework_key"), v.literal("week_folder"), v.literal("video")),
    title: v.optional(v.string()), // videos: what families and students see
    url: v.string(),
    check: v.union(v.literal("checking"), v.literal("public"), v.literal("private"), v.literal("broken")),
    message: v.optional(v.string()),
    checkedAt: v.optional(v.number()),
  }).index("by_period", ["periodId"]),

  // Events and incentives for the Monday message, written by Mr. Farbod.
  weekNotes: defineTable({
    periodId: v.id("planningPeriods"),
    date: v.optional(v.string()),
    kind: v.union(v.literal("event"), v.literal("incentive")),
    text: v.string(),
  }).index("by_period", ["periodId"]),

  // The teacher's own account page. Nothing about students.
  teacherProfile: defineTable({
    displayName: v.string(),
    fullName: v.optional(v.string()),
    school: v.string(),
    gradeSubject: v.string(),
    room: v.optional(v.string()),
    contactNote: v.optional(v.string()),
    // An older week brought back from Records: every page (teacher, and students and families
    // if it was shown to them) shows it until he goes back to the newest
    openPeriodId: v.optional(v.id("planningPeriods")),
  }),

  pageViews: defineTable({
    viewerId: v.string(),
    role,
    weekId: v.id("weeks"),
    page: v.string(),
  }).index("by_week", ["weekId"]),
});
