import { v, ConvexError } from "convex/values";
import { mutation, query, QueryCtx } from "./_generated/server";
import { Id } from "./_generated/dataModel";

// Prototype sign-in. The teacher uses a code stored in the Convex environment
// variable TEACHER_CODE. Parents and students use 6-digit PINs on synthetic
// accounts. A PIN is not real security, and no real student data is stored.

// A session lasts until the person signs out. 30 days is only a safety limit
// for a device that's never signed out (Farbod, 2026-11-11).
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const FAIL_WINDOW_MS = 10 * 60 * 1000;
const MAX_FAILS_IN_WINDOW = 30; // across everyone, so PINs can't be guessed in bulk

function newToken() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function getSession(ctx: QueryCtx, token: string) {
  if (!token) return null;
  const session = await ctx.db
    .query("sessions")
    .withIndex("by_token", (q) => q.eq("token", token))
    .unique();
  if (!session || session.expiresAt < Date.now()) return null;
  return session;
}

export async function requireTeacher(ctx: QueryCtx, token: string) {
  const session = await getSession(ctx, token);
  if (!session || session.role !== "teacher") throw new ConvexError("Please sign in as the teacher.");
  return session;
}

export async function requireParent(ctx: QueryCtx, token: string) {
  const session = await getSession(ctx, token);
  if (!session || session.role !== "parent") throw new ConvexError("Please sign in again.");
  const family = await ctx.db.get(session.accountId as Id<"families">);
  if (!family) throw new ConvexError("Please sign in again.");
  return { session, family };
}

export async function requireStudent(ctx: QueryCtx, token: string) {
  const session = await getSession(ctx, token);
  if (!session || session.role !== "student") throw new ConvexError("Please sign in again.");
  const student = await ctx.db.get(session.accountId as Id<"students">);
  if (!student) throw new ConvexError("Please sign in again.");
  return { session, student };
}

const signInResult = v.union(
  v.object({ ok: v.literal(true), token: v.string() }),
  v.object({ ok: v.literal(false), message: v.string() }),
);

// Sign-in returns failures instead of throwing, because a thrown error would
// also roll back the record of the failed attempt.
export const signIn = mutation({
  args: {
    as: v.union(v.literal("teacher"), v.literal("parent"), v.literal("student")),
    code: v.string(),
  },
  returns: signInResult,
  handler: async (ctx, { as, code }) => {
    const since = Date.now() - FAIL_WINDOW_MS;
    const recentFails = await ctx.db
      .query("failedSignIns")
      .withIndex("by_creation_time", (q) => q.gt("_creationTime", since))
      .take(MAX_FAILS_IN_WINDOW + 1);
    if (recentFails.length > MAX_FAILS_IN_WINDOW) {
      return { ok: false as const, message: "Too many tries. Wait 10 minutes and try again." };
    }

    const clean = code.trim();
    let accountId: string | null = null;
    if (as === "teacher") {
      const expected = process.env.TEACHER_CODE;
      if (!expected) return { ok: false as const, message: "The teacher code isn't set up yet." };
      if (clean === expected) accountId = "teacher";
    } else if (as === "parent") {
      const family = await ctx.db
        .query("families")
        .withIndex("by_pin", (q) => q.eq("demoPin", clean))
        .first();
      accountId = family?._id ?? null;
    } else {
      const student = await ctx.db
        .query("students")
        .withIndex("by_pin", (q) => q.eq("demoPin", clean))
        .first();
      accountId = student?._id ?? null;
    }

    // Temporary open sign-in for course review (Farbod, 2026-11-23): with the
    // Convex env variable OPEN_SIGN_IN set to "1", any code signs in, so the TA
    // can open all three personas. A real PIN still opens that account; any
    // other code opens the first synthetic family or student. Remove the env
    // variable to turn codes back on. No page changes are needed either way.
    if (!accountId && process.env.OPEN_SIGN_IN === "1") {
      if (as === "teacher") accountId = "teacher";
      else if (as === "parent") accountId = (await ctx.db.query("families").first())?._id ?? null;
      else accountId = (await ctx.db.query("students").first())?._id ?? null;
    }

    if (!accountId) {
      await ctx.db.insert("failedSignIns", { as });
      return {
        ok: false as const,
        message: as === "teacher" ? "That code isn't right." : "That PIN isn't right. Check it and try again.",
      };
    }
    const token = newToken();
    await ctx.db.insert("sessions", { token, role: as, accountId, expiresAt: Date.now() + SESSION_MS });
    return { ok: true as const, token };
  },
});

export const signOut = mutation({
  args: { token: v.string() },
  returns: v.null(),
  handler: async (ctx, { token }) => {
    const session = await getSession(ctx, token);
    if (session) await ctx.db.delete(session._id);
    return null;
  },
});

export const whoAmI = query({
  args: { token: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      role: v.union(v.literal("teacher"), v.literal("parent"), v.literal("student")),
      name: v.string(),
    }),
  ),
  handler: async (ctx, { token }) => {
    const session = await getSession(ctx, token);
    if (!session) return null;
    if (session.role === "teacher") return { role: "teacher" as const, name: (await ctx.db.query("teacherProfile").first())?.displayName ?? "Mr. Farbod" };
    if (session.role === "parent") {
      const family = await ctx.db.get(session.accountId as Id<"families">);
      return family ? { role: "parent" as const, name: family.displayName } : null;
    }
    const student = await ctx.db.get(session.accountId as Id<"students">);
    return student ? { role: "student" as const, name: student.displayName } : null;
  },
});
