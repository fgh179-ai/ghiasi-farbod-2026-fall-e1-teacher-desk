# Farbodi Teacher Desk

Author: Farbod H Ghiasi · DGMD E-1, Harvard Extension School, Fall 2026

Live site: https://prosperous-heron-510591.framer.app

## What it is

Teacher Desk is a weekly planning and family-communication platform for one sixth-grade math classroom. The teacher uploads the week's i-Ready lesson PDF and quiz. The AI reads them, drafts each teaching day (handout, exemplar, homework, answer key, IEP versions), and writes a Monday message to families in English, Spanish and Chinese. The teacher approves, refines or rejects every AI-made item. Parents see only approved questions, with the teacher's solved steps. Students practice one question at a time in step-by-step digit boxes, and they can ask for an explanation or another question.

There are three roles: teacher, parent and student. All student and family data is **synthetic**.

## Stack

- **Framer:** the site. It uses layer components for everything visual, plus code components where a list has unknown length or a page needs Convex data.
- **Convex:** database, server functions, file storage and scheduled jobs. The code is in this folder, under `convex/`.
- **Claude (`claude-opus-5-5`)** through the Anthropic SDK: every AI call runs in a Convex action (`convex/ai.ts`, `convex/aiPlan.ts`, `convex/progress.ts`).
- **pdf-lib + fontkit** build the printable PDFs (`convex/pdf.ts`).

## How to run

```
npm install
npm run dev      # runs `convex dev`, deploys functions to your dev deployment
npm test         # runs `vitest run` (convex-test)
```

To load synthetic data, run the internal mutation `seed:run` from the Convex dashboard.

### Environment variables (Convex dashboard → Settings → Environment variables)

| Name | What it does |
|---|---|
| `ANTHROPIC_API_KEY` | Key for every AI call. Without it, AI requests fail and are recorded as failed. |
| `TEACHER_CODE` | The teacher's sign-in code. |
| `AI_DAILY_LIMIT` | Optional. Site-wide cap on AI calls per day (default 300). |
| `OPEN_SIGN_IN` | Optional, demo only. When `"1"`, any code signs in (teacher, first synthetic family, or first synthetic student). Anyone with the link can then run AI calls as the teacher. Delete it to turn it off. |
| `TRELLO_KEY`, `TRELLO_TOKEN`, `TRELLO_LIST_ID` | Optional. Send approved progress texts to a Trello list. |

Never commit `.env.local`. It is in `.gitignore`.

## Data privacy

- Every student, family and phone number in the database is synthetic.
- The real roster and IEPs are never sent to Convex or to a model. Scripts in `scripts/local/` stamp real names onto printed support sheets on the teacher's own computer only.
- The app refuses uploads whose file name looks like a roster or grades.
- Nothing goes to families, students or Trello until the teacher approves it. The app sends no messages itself.

---

## Part A. Handoff specification

### Data model (`convex/schema.ts`)

| Table | Holds |
|---|---|
| `sessions`, `failedSignIns` | Sign-in tokens per role, and a site-wide throttle on failed sign-ins |
| `planningPeriods`, `calendarDays`, `uploads` | A teaching week (lesson, dates, quiz date), the school calendar's special days, and uploaded PDFs |
| `dayPlans`, `quizItemTypes`, `vocabularyTerms`, `planningInstructions` | One teaching day's problems by section, the quiz's question types, vocabulary with Spanish, and the teacher's saved instructions (versioned) |
| `weeks`, `questions` | Questions families and students see. `status` is `needs_review`, `approved` or `rejected`. `source` is `farbod`, `sped_teacher`, `ai_extracted`, `ai_generated` or `sample` |
| `resources` | Video links per question. `linkCheck` is `works`, `broken` or `unchecked` |
| `documents`, `artifactReviews` | Generated PDFs (handout, exemplar, homework, homework_key, iep_version), and the teacher's decision on each |
| `mondayMessages`, `weekLinks`, `weekNotes`, `familyMessages`, `progressTexts` | Family communication, all waiting for approval |
| `families`, `students`, `attempts`, `pageViews`, `classSummary` | Synthetic families and students, student answers, and views |
| `jobs`, `generationRuns` | Running AI work. `status` is `running`, `done`, `failed` or `refused`, with progress (`progress` of `progressOf`) |
| `aiOutputs` | Every AI call: kind, prompt version, model, the exact output (never overwritten), outcome (`shown`, `refused` or `failed`), latency, tokens and estimated cost |
| `corrections` | Every teacher edit. The original is kept |

### Server functions, by group

**Authenticating users:** `auth.signIn`, `auth.signOut`, `auth.whoAmI`, `account.me`, `account.update`. Every public query and mutation checks the session role. Parents see only their own children, and only approved questions.

**Capturing user interactions:**
- Teacher, planning: the `planning.*` mutations (`startNewWeek`, `addUpload`, `confirmCalendarDay`, `editItem`, `reviewDay`, `setIxlTonight`, `decideMondayMessage`).
- Teacher, review: `review.decide`, `teacher.reviewQuestion`, `teacher.editQuestion`, `teacher.setRejectReason`, `week.restoreVersion`.
- Teacher, messages: `teacher.decideMessage`, `progress.decide`, `monday.setLink`, `monday.addNote`.
- Family and student: `family.submitAnswer`, `family.recordView`, `family.requestExplanation`, `family.requestAnotherQuestion`.

**Calling AI models:** public "request" mutations create a `jobs` row and schedule an internal action. Those mutations are `planning.startGeneration`, `planning.draftDays`, `planning.requestMondayMessage`, `week.requestRefine`, `review.requestRefine`, `teacher.requestVideos`, `teacher.requestPractice`, `teacher.requestFamilyMessage`, `progress.draft` and the family requests. The actions are in `ai.ts`, `aiPlan.ts` and `progress.ts`. Each one records an `aiOutputs` row whatever happens. The page subscribes to `jobs.get` and shows working (with step and seconds), done, failed, refused, or limit reached.

### Components (Framer)

All layer components are listed with links on the Milestone 3 page. The ones a developer most needs to understand:

| Component | What it is | States / variants | Data it expects |
|---|---|---|---|
| **QuestionSheetTop** | The question card header and text | Waiting, Practice ("Extra practice for you, made by AI"), Refining (full variant list not confirmed here) | `questionText`, `setting`, `meta` |
| **QuestionSheetFoot** | Where the question came from and its history | — | Source and change list |
| **StepLine** | One thinking step (for example GUESS, STACK, ZERO, SOLVE, CHECK) | — | Step name and text. Width is fixed at 600px, so captions must be drawn to wrap |
| **DigitBox / DigitInput** | Stacked work, one digit per box | Empty, filled, zero (dashed) | Digits per place value |
| **ReviewButton** | Approve (green), Refine with AI (teal), Reject (red), Undo | Busy while saving or while the AI works | Action |
| **IconButton + NoteField** | Pencil after each part of a question, with an unlabeled note box | — | Part id |
| **VersionRow** | One earlier version of a question | — | What changed it, and when |
| **AiStatus** | State of AI work | Working (seconds and step), Done, Failed, Refused (with the AI's reason), Limit | A `jobs` row |
| **MessageCard** | A family message or progress text | Drafting while the AI writes; approve, refine, decline, language switch (full variant list not confirmed here) | Text and the counts it was written from |
| **Notice** | Every message, warning, error and confirmation | Info, warning, error, success | Text |
| **Badge, StatCard** | Status and counts (including AI cost) | Per status | Label and number |
| **SampleDataBar** | "Everything here is synthetic", inside SiteNav on every page | — | — |
| **AiHistoryRow** | One AI call | Shown, Refused, Failed | An `aiOutputs` row |
| **VideoTile** | A video for a student, with why it was picked | — | URL, title, reason |

Code components (Framer): `Store.tsx` holds all Convex calls and the shared `fill()` helper. The page components are `TeacherWeek`, `QuestionReview`, `PlanningSetup`, `DayPlan`, `MondayMessage`, `WeekPacket`, `FamilyMessages`, `ProgressTexts`, `RecordsDashboard`, `AiHistory`, `AccountPage`, `SignInForm`, `ChildPicker`, `ParentWeek`, `StudentWeek`, `StudentWork`, `QuestionHelp` and `Walkthrough` (the worked animation). Code reaches a layer component through a `ControlType.ComponentInstance` slot, and `fill()` sets its properties and variant.

### Edge cases you would not guess

**Framer**
- **Imports between code files need the extension** (`./Store.tsx`). Without it the file type-checks, but Framer detects none of its exports.
- **`fill()` must clear `layoutId` on every copy.** Framer shows only one element per layoutId, so repeated buttons or steps vanish except the last one. The canvas doesn't run that animation, so it looks fine there. Check in the preview.
- **`fill()` wraps each copy in its own fragment.** Copies sharing the React key ".0" leave stale copies on screen when data updates.
- **Never name a layer-component property `prompt`.** Framer does not deliver it. The card property is `questionText`, though the database field is still `questions.prompt`.
- **No browser pop-ups** (`confirm`, `alert`). Framer's preview blocks them and returns "no" silently. Confirm inside the page.
- **Routing:** go through the router helper in `Store.tsx`. Hard-coded paths like `/teacher` break in the editor preview. Back reads Framer's `currentRouteId`, not the address bar.
- **Regular expressions in generated code:** written inside a template string, `\d` becomes `d`. Use `String.raw` and read the saved source back.
- **Diagnostics:** filter only the exact known harmless message. Broad filters have hidden real load errors.
- Input fields are Framer form fields, never raw `<input>`.

**AI and data**
- **Khan Academy answers every URL with HTTP 200** and a "Client Challenge" page, made-up URLs included. A link is kept only if a web search returned it. Otherwise it is `unchecked` ("couldn't be checked"), never `works`.
- **Never send the teacher's solved steps to students.** They contain every answer digit. Student steps are stripped, and a test checks this.
- **A refined question goes back to `needs_review`.** A refine can quietly lower difficulty, for example money dropping the thousandths, and the rule checks don't catch it.
- **The AI can put a support on the wrong problem.** Scaffolds are matched by the problem's first words (`problemStart`), not by number. An unmatched support is left off.
- **Every AI path must get the week's thinking steps** (the "chant"). The practice prompt once missed them and broke the stacked work. A question whose steps don't follow the chant isn't saved.
- **The answer is the number after the last "="**, not the first number. Stacked work skips any equation containing the answer (check-back equations).
- **Markdown stars are stripped on every write**, not only when a day is drafted.
- **A deliberate decline is `refused`, not `failed`.** It is the right behavior, for example refusing to mix two chants.
- **The translation check compares numbers and IXL codes only.** A sentence added or dropped in Spanish or Chinese passes. A person must read the translations.
- **Output limits:** day drafts stream with up to 48,000 output tokens. A cut-off answer is reported as "cut off".
- **Structured output:** one flat problem list tagged by section. Eight separate lists made the API reject the schema ("compiled grammar is too large").
- **Double clicks on Draft:** drafting is locked while it runs, and redrafting asks first. Without this, one test cost about $5 in duplicate drafts.
- **Calendar:** confirmed days off carry to a new calendar. Otherwise Fall Break counts as school days.
- **AI readings are checked for completeness in code** (for example, at least 4 thinking steps), not only by the prompt.
- **Not confirmed:** the live signed-in pages for the worked animation and the notice fix were not clicked through after the last changes.

---

## Part B. What I asked AI to build, what came back wrong, and which edge cases surfaced

I used Claude Code to build the Convex backend and the Framer site. The model (`claude-opus-5-5`) does the in-product AI work. The full record, with how each problem was checked, is in my Design Log [FINAL].

**What I asked AI to build**
- A Convex backend with sign-in for three roles, question review, family messages, student answer checks, and AI actions.
- A Framer site with the teacher, parent and student pages, built from layer components.
- AI that reads my real calendar, i-Ready lesson and quiz, drafts each teaching day, writes the Monday message in three languages, refines questions from my notes, writes IEP supports, and makes practice questions and explanations for students.
- PDFs that match my own templates.
- Bakhtiar's worked decimal animation, as a rule for every question.

**What came back wrong**
- **The model added things I never wrote.** A family message added "she only needs her paper and a pencil" and guessed a pronoun from a student's name. The Spanish added a line the English didn't have.
- **The model dropped things it was given:** every IXL code in the first Monday message.
- **The model lowered rigor silently:** a "use money" refine dropped the thousandths.
- **The model misplaced content:** a hint and sentence frame on the wrong problem.
- **The model broke the method:** a practice question merged the thinking steps, so the student's correct answer was marked wrong.
- **Claude's code had bugs I found in use:** redirects to "page not found", Back always going home, every card showing "Question", only the last button showing, a blank Planning page, a silent "Plan a new week", repeated notices, and a wrong decimal shift in the first animation solver.
- **Claude claimed things it hadn't verified:** that the Approve buttons were visible, from a canvas render, and that a branch lacked edits, from a wrong-branch read.
- **Checks that proved nothing:** a link check every URL passes, and a translation check that compared only numbers.
- **First PDFs** ignored my templates, lost letters and ligatures, and cut off headings.

**Edge cases that surfaced** are listed in Part A. The main lessons:
1. A canvas render is not proof of what the preview shows.
2. Check AI output with something independent of the AI: recompute the math, render the PDF, read the translation.
3. Every AI-made item waits for my approval, and a correction never erases the original.

**What I didn't delegate:** the real roster, approval of anything families or students see, reading translations, and opening video links before approving them.
