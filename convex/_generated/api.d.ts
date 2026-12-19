/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as account from "../account.js";
import type * as ai from "../ai.js";
import type * as aiData from "../aiData.js";
import type * as aiPlan from "../aiPlan.js";
import type * as auth from "../auth.js";
import type * as check from "../check.js";
import type * as family from "../family.js";
import type * as http from "../http.js";
import type * as jobs from "../jobs.js";
import type * as mathLayout from "../mathLayout.js";
import type * as monday from "../monday.js";
import type * as pdf from "../pdf.js";
import type * as planning from "../planning.js";
import type * as progress from "../progress.js";
import type * as records from "../records.js";
import type * as review from "../review.js";
import type * as seed from "../seed.js";
import type * as teacher from "../teacher.js";
import type * as week from "../week.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  account: typeof account;
  ai: typeof ai;
  aiData: typeof aiData;
  aiPlan: typeof aiPlan;
  auth: typeof auth;
  check: typeof check;
  family: typeof family;
  http: typeof http;
  jobs: typeof jobs;
  mathLayout: typeof mathLayout;
  monday: typeof monday;
  pdf: typeof pdf;
  planning: typeof planning;
  progress: typeof progress;
  records: typeof records;
  review: typeof review;
  seed: typeof seed;
  teacher: typeof teacher;
  week: typeof week;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};
