// The stacked work for one problem, computed from its steps: which digits go
// in which column, the carries or regrouped digits written above, and, for
// division, every multiply-subtract-bring-down row. The PDFs (pdf.ts) and the
// question cards on This week (Framer MathWork.tsx) both draw from this, so the
// screen and the printed exemplar always show the same work. The result is
// computed here, never copied from the AI.

export type Eq = { op: "+" | "-" | "÷" | "×"; nums: string[] };

// ---------- The week's thinking steps: the one place every part looks ----------
// The chant (like GUESS it → STACK it → ZERO it → SOLVE it → CHECK it) is read
// once from the i-Ready teacher PDF and saved on the planning period, with the
// job each step does. Every problem's steps, the cards, the PDFs, refine, the
// family pages, and the student animation find a step's job here, by matching
// the step's name to the chant, so renaming the chant changes everything at once.

export type StepRole = "estimate" | "line_up" | "fill_zeros" | "compute" | "check" | "other";
export const STEP_ROLES: StepRole[] = ["estimate", "line_up", "fill_zeros", "compute", "check", "other"];
export type Chant = Array<{ name: string; role: StepRole }>;

// Only for a chant saved before roles existed, or a step whose name isn't in the chant.
export function roleFromName(name: string): StepRole {
  return /GUESS|ESTIMATE|ROUND/i.test(name) ? "estimate"
    : /STACK|LINE|ALIGN/i.test(name) ? "line_up"
    : /ZERO|FILL/i.test(name) ? "fill_zeros"
    : /SOLVE|ADD|SUBTRACT|DIVIDE|MULTIPLY|COMPUTE/i.test(name) ? "compute"
    : /CHECK|PROVE/i.test(name) ? "check"
    : "other";
}

export const stepName = (line: string) => line.match(/^\s*([^:]{1,30}):/)?.[1].trim() ?? "";
const norm = (s: string) => s.toUpperCase().replace(/[^A-Z]/g, "").replace(/IT$/, "");

export function chantOf(period: { thinkingSteps?: string[]; stepRoles?: StepRole[] } | null | undefined): Chant {
  return (period?.thinkingSteps ?? []).map((n, i) => ({ name: n.replace(/[!.]+$/, "").trim(), role: period?.stepRoles?.[i] ?? roleFromName(n) }));
}

export function rolesOf(lines: string[], chant: Chant | null | undefined): StepRole[] {
  return lines.map((line) => {
    const name = stepName(line);
    const hit = chant?.find((c) => norm(c.name) === norm(name));
    return hit ? hit.role : roleFromName(name || line);
  });
}

// Problems whose steps don't follow the chant: a missing, extra, renamed, or out-of-order step.
export function chantProblems(lines: string[], chant: Chant): string | null {
  if (!chant.length) return null;
  const names = lines.map(stepName);
  const want = chant.map((c) => c.name);
  if (names.length === want.length && names.every((n, i) => norm(n) === norm(want[i]))) return null;
  return `its steps are ${names.map((n) => n || "(unnamed)").join(" → ")}, but this week's thinking steps are ${want.join(" → ")}`;
}

export type StackLayout = {
  kind: "stack";
  op: "+" | "-";
  intLen: number; // digit columns left of the dot
  dec: number; // digit columns right of the dot
  rows: string[][]; // each addend, then the result; " " is an empty column
  marks: Record<number, string>; // column → carry or regrouped digit, written above
  crossed: number[]; // top-row columns crossed out when regrouping
  groups?: string[][]; // number links: each operand as written (one color each, on every page)
};

export type DivisionLayout = {
  kind: "division";
  label: string; // "Move the dot 1 place: 7.65 ÷ 0.5 → 76.5 ÷ 5", or ""
  divisor: number;
  digits: number[]; // the dividend's digits, with zeros brought down if needed
  intLen: number; // digits before the dot
  hasDot: boolean;
  quotient: Array<{ col: number; digit: number }>;
  steps: Array<{ col: number; current: number; q: number; product: number; rem: number }>;
  groups?: string[][]; // number links: [dividend as written, moved], [divisor as written, moved]
};

// Multiplying decimals, the way it's taught: multiply like whole numbers (each
// partial product on its own row), then count the decimal places in both
// factors and put the dot that many places from the right.
export type MultiplyLayout = {
  kind: "multiply";
  top: string; // the factors as written in the problem, like "54.5"
  bottom: string; // "3.4"
  topWhole: string; // "545"
  bottomWhole: string; // "34"
  partials: string[]; // "2180", "16350" (with its placeholder zero), one per digit of the bottom factor
  product: string; // "18530"
  places: number; // 2
  placesNote: string; // "DOT it: 1 + 1 = 2 decimal places"
  result: string; // "185.30"
  groups?: string[][]; // number links: [top factor, as a whole number], [bottom factor, whole]
};

export type WorkLayout = StackLayout | DivisionLayout | MultiplyLayout;

// Finds the computations to stack, as whole decimal numbers, from the SOLVE
// step, then the other steps, then the problem itself ("Quick add: 0.7 + 0.6").
// Column-by-column lines like "tenths 7 + 6 = 13" are skipped.
export function equationsIn(steps: string[], prompt = "", roles: StepRole[] = rolesOf(steps, null), answer?: string): Eq[] {
  // A check-back like "3.75 − 1.35 = 2.40" starts from the answer; stacking it would show the answer as a number to start from
  const ans = answerValue(answer);
  const num = String.raw`\d+(?:\.\d+)?`;
  const expr = new RegExp(String.raw`(${num})((?:\s*[+\-−÷×*]\s*${num})+)`, "g");
  const solve = steps.filter((_, i) => roles[i] === "compute");
  const others = steps.filter((_, i) => !["compute", "estimate", "check"].includes(roles[i]));
  const sources = [...solve, ...others, prompt].map((x) => x.replace(/,(?=\d{3})/g, "").replace(/−/g, "-").replace(/\*\*/g, "").replace(/(\d)\s*\*\s*(\d)/g, "$1 × $2"));
  // The problem's own numbers, to put the dots back into a whole-number multiplication ("545 × 34" is 54.5 × 3.4)
  const promptNums = (prompt.replace(/,(?=\d{3})/g, "").match(/\d+(?:\.\d+)?/g) ?? []);
  const digitsOnly = (n: string) => n.replace(".", "").replace(/^0+(?=\d)/, "");
  const withDots = (n: string) => promptNums.find((x) => x.includes(".") && digitsOnly(x) === digitsOnly(n)) ?? promptNums.find((x) => digitsOnly(x) === digitsOnly(n)) ?? n;
  const out: Eq[] = [];
  const seen = new Set<string>();
  for (const line of sources) {
    if (/[≈~]/.test(line) && !solve.includes(line)) continue;
    let m: RegExpExecArray | null;
    expr.lastIndex = 0;
    while ((m = expr.exec(line))) {
      const before = line.slice(Math.max(0, m.index - 2), m.index);
      if (/[≈~]/.test(before)) continue;
      const parts = (m[1] + m[2]).match(new RegExp(String.raw`[+\-÷×]|${num}`, "g")) ?? [];
      const ops = parts.filter((x) => /^[+\-÷×]$/.test(x));
      let nums = parts.filter((x) => !/^[+\-÷×]$/.test(x));
      if (!ops.length || new Set(ops).size > 1) continue;
      const op = ops[0] as Eq["op"];
      if (op === "×") {
        if (nums.length !== 2) continue;
        nums = nums.map(withDots); // multiply the problem's own numbers
        if (!nums.some((n) => n.includes("."))) continue; // whole numbers only: not this lesson's skill
      } else if (!nums.some((n) => n.includes("."))) continue; // a column step, not the whole numbers
      if ((op === "÷" || op === "-") && nums.length !== 2) continue;
      if (op === "-" && Number(nums[0]) < Number(nums[1])) continue;
      if (!Number.isNaN(ans) && nums.some((n) => Math.abs(Number(n) - ans) < 1e-9)) continue;
      const key = op + nums.map(Number).join(",");
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ op, nums });
      if (out.length >= 2) return out;
    }
    if (out.length) return out;
  }
  // No whole equation anywhere (the SOLVE step works column by column): take the
  // numbers from the ZERO step, or else the STACK step, written "1.380 / 0.906 / 2.700".
  for (const role of ["fill_zeros", "line_up"] as StepRole[]) {
    const line = steps.find((_, i) => roles[i] === role);
    if (!line) continue;
    const list = line.replace(/,(?=\d{3})/g, "").match(new RegExp(String.raw`${num}(?:\s*/\s*${num})+`));
    if (!list) continue;
    const nums = list[0].split("/").map((x) => x.trim());
    if (!nums.some((n) => n.includes("."))) continue;
    const text = [...steps, prompt].join(" ");
    const op: Eq["op"] = /subtract|difference|left|less|−|(?<=\d\s*)-(?=\s*\d)/i.test(text) && !/total|in all|altogether|sum/i.test(text) ? "-" : "+";
    if (op === "-" && (nums.length !== 2 || Number(nums[0]) < Number(nums[1]))) continue;
    return [{ op, nums }];
  }
  return out;
}

// The answer's number: after the last "=" when the answer is written as an equation
// ("3.5 × 2.49 = $8.72" is 8.72), else the first number ("185.3 miles").
export function answerValue(answer?: string): number {
  if (!answer) return NaN;
  const a = answer.replace(/,(?=\d{3})/g, "");
  const tail = a.includes("=") ? a.slice(a.lastIndexOf("=") + 1) : a;
  const m = tail.match(/\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : NaN;
}

export const places = (x: string) => (x.split(".")[1] ?? "").length;

// Column addition or subtraction with the decimal points lined up.
export function stackLayout(eq: Eq): StackLayout | null {
  if (eq.op === "÷" || eq.op === "×") return null;
  const dec = Math.max(...eq.nums.map(places));
  const scale = 10 ** dec;
  const ints = eq.nums.map((n) => Math.round(Number(n) * scale));
  const result = eq.op === "+" ? ints.reduce((a, b) => a + b, 0) : ints[0] - ints[1];
  if (result < 0) return null;
  const fmt = (v: number) => (v / scale).toFixed(dec);
  const rowStrings = [...eq.nums.map((n) => Number(n).toFixed(dec)), fmt(result)];
  const intLen = Math.max(...rowStrings.map((r) => r.split(".")[0].length));
  const cols = intLen + dec;
  const digitsOf = (r: string) => (r.split(".")[0].padStart(intLen, " ") + (r.split(".")[1] ?? "")).split("");
  const marks: Record<number, string> = {};
  const crossed: number[] = [];
  if (eq.op === "+") {
    let carry = 0;
    for (let c = cols - 1; c >= 0; c--) {
      const sum = eq.nums.reduce((t, n) => t + Number(digitsOf(Number(n).toFixed(dec))[c].trim() || 0), 0) + carry;
      carry = Math.floor(sum / 10);
      if (carry && c > 0) marks[c - 1] = String(carry);
    }
  } else {
    const top = digitsOf(Number(eq.nums[0]).toFixed(dec)).map((x) => Number(x.trim() || 0));
    const bot = digitsOf(Number(eq.nums[1]).toFixed(dec)).map((x) => Number(x.trim() || 0));
    const cur = [...top];
    for (let c = cols - 1; c >= 0; c--) {
      if (cur[c] < bot[c]) {
        let k = c - 1;
        while (k >= 0 && cur[k] === 0) k--;
        if (k < 0) break;
        cur[k] -= 1;
        for (let j = k + 1; j < c; j++) cur[j] = 9;
        cur[c] += 10;
      }
    }
    cur.forEach((v, c) => {
      if (v !== top[c]) {
        marks[c] = String(v);
        crossed.push(c);
      }
    });
  }
  return { kind: "stack", op: eq.op as "+" | "-", intLen, dec, rows: rowStrings.map(digitsOf), marks, crossed, groups: eq.nums.map((n) => [n]) };
}

// Long division, the way it's taught: move the dot so the divisor is whole,
// then divide, multiply, subtract, bring down.
export function divisionLayout(eq: Eq): DivisionLayout | null {
  if (eq.op !== "÷") return null;
  const [a, b] = eq.nums;
  const shift = places(b);
  const sa = Number(a) * 10 ** shift;
  const divisor = Math.round(Number(b) * 10 ** shift);
  if (!divisor) return null;
  const extra = 3; // decimal places allowed in the quotient
  const aDec = Math.max(places(String(+sa.toFixed(6))), 0);
  const dividendStr = sa.toFixed(Math.min(aDec, 6));
  const [ip, fp0 = ""] = dividendStr.split(".");
  let fp = fp0;
  const digits = (ip + fp).split("").map(Number);
  const intLen = ip.length;
  const steps: DivisionLayout["steps"] = [];
  let rem = 0;
  let started = false;
  const qDigits: number[] = [];
  for (let c = 0; c < digits.length + extra; c++) {
    if (c >= digits.length && rem === 0) break;
    const digit = c < digits.length ? digits[c] : 0;
    if (c >= digits.length) {
      digits.push(0);
      fp += "0";
    }
    const current = rem * 10 + digit;
    const q = Math.floor(current / divisor);
    qDigits.push(q);
    if (q > 0) started = true;
    if (started) steps.push({ col: c, current, q, product: q * divisor, rem: current - q * divisor });
    rem = current - q * divisor;
  }
  const qStart = qDigits.findIndex((q, i) => q > 0 || i === intLen - 1);
  return {
    kind: "division",
    label: shift ? `Move the dot ${shift} place${shift > 1 ? "s" : ""}: ${a} ÷ ${b} → ${dividendStr} ÷ ${divisor}` : "",
    divisor,
    digits,
    intLen,
    hasDot: fp.length > 0,
    quotient: qDigits.map((digit, col) => ({ col, digit })).filter((x) => x.col >= qStart),
    steps, // the drawings show the first 7
    groups: [[a, dividendStr], [b, String(divisor)]],
  };
}

export function multiplyLayout(eq: Eq): MultiplyLayout | null {
  if (eq.op !== "×" || eq.nums.length !== 2) return null;
  // The factor with more digits goes on top, as it's written by hand
  let [a, b] = eq.nums;
  const whole = (n: string) => n.replace(".", "").replace(/^0+(?=\d)/, "");
  if (whole(b).length > whole(a).length) [a, b] = [b, a];
  const A = whole(a), B = whole(b);
  if (B.length > 3 || A.length > 6) return null; // too long to stack by hand
  const partials = B.length > 1 ? B.split("").reverse().map((digit, k) => (BigInt(A) * BigInt(digit)).toString() + "0".repeat(k)) : [];
  const product = (BigInt(A) * BigInt(B)).toString();
  const places = places_(a) + places_(b);
  const padded = product.padStart(places + 1, "0");
  const result = places ? padded.slice(0, padded.length - places) + "." + padded.slice(padded.length - places) : padded;
  return {
    kind: "multiply",
    top: a,
    bottom: b,
    topWhole: A,
    bottomWhole: B,
    partials,
    product,
    places,
    placesNote: `${places_(a)} + ${places_(b)} = ${places} decimal place${places === 1 ? "" : "s"}`,
    result,
    groups: [[a, A], [b, B]],
  };
}
const places_ = (x: string) => (x.split(".")[1] ?? "").length;

export function workFor(steps: string[], prompt: string, chant?: Chant | null, answer?: string): WorkLayout[] {
  const all = equationsIn(steps, prompt, rolesOf(steps, chant ?? null), answer)
    .map((e) => (e.op === "÷" ? divisionLayout(e) : e.op === "×" ? multiplyLayout(e) : stackLayout(e)))
    .filter((x): x is WorkLayout => !!x);
  // The same long division reached two ways (98 ÷ 12.25 and 980 ÷ 122.5 both become 9800 ÷ 1225)
  // is drawn once; the other way's numbers join its number links, so they get the same colors.
  const out: WorkLayout[] = [];
  for (const w of all) {
    const same = w.kind === "division" ? (out.find((o) => o.kind === "division" && o.divisor === w.divisor && o.digits.join("") === w.digits.join("")) as DivisionLayout | undefined) : undefined;
    if (same && w.kind === "division") {
      same.groups = (same.groups ?? []).map((g, i) => [...new Set([...g, ...(w.groups?.[i] ?? [])])]);
      continue;
    }
    out.push(w);
  }
  return out;
}

// ---------- The student's version (Bakhtiar meeting, 2026-11-14) ----------
// The same thinking steps Mr. Farbod approved, in the same order, with the
// answer taken out, plus the stacked boxes without the result digits. The
// student fills the result boxes, and the answer is checked on the server, so
// it never reaches the student's browser.

export type StudentStep = { name: string; text: string; role: StepRole; kind: "guess" | "stack" | "zero" | "solve" | "check" | "other" };
const KIND: Record<StepRole, StudentStep["kind"]> = { estimate: "guess", line_up: "stack", fill_zeros: "zero", compute: "solve", check: "check", other: "other" };
// "WHOLE it", "SHIFT it" and the like: steps that prepare the numbers, so the numbers move into their rows there
const prepares = (name: string) => /WHOLE|SHIFT|MOVE|LINE|STACK|SET|WRITE/i.test(name);
export type StudentStack = {
  kind: "stack";
  op: "+" | "-";
  intLen: number;
  dec: number;
  operands: Array<{ asWritten: string; digits: string[]; padded: number[] }>; // padded: columns that are placeholder zeros
  resultCols: number;
  groups?: string[][];
};
export type StudentDivision = { kind: "division"; label: string; divisor: number; digits: number[]; intLen: number; hasDot: boolean; quotientCols: number[]; groups?: string[][] };
// The student sees both factors and fills the product, with the dot placed by DOT it
export type StudentMultiply = { kind: "multiply"; top: string; bottom: string; operands: Array<{ asWritten: string }>; resultLen: number; places: number; placesNote: string; groups?: string[][] };
export type StudentScaffold = { steps: StudentStep[]; work: Array<StudentStack | StudentDivision | StudentMultiply> };

// Hides the answer wherever it appears in a step: after the last "=", and any copy of the answer's number.
export function hideAnswer(text: string, answer: string, alsoHide: string[] = []) {
  let out = text.includes("=") ? text.slice(0, text.lastIndexOf("=") + 1) + " ?" : text;
  const v = answerValue(answer);
  const n = Number.isNaN(v) ? undefined : String(v);
  const hidden = [n, ...alsoHide].filter((x): x is string => !!x).map(Number);
  // Any number equal to the answer (185.3, 185.30) or to a worked result, however it's written
  out = out.replace(/(?<![\d.])\d[\d,]*(?:\.\d+)?(?![\d])/g, (tok) => (hidden.some((h) => Math.abs(Number(tok.replace(/,/g, "")) - h) < 1e-9) ? "?" : tok));
  return out;
}

export function studentScaffold(steps: string[], prompt: string, answer: string, chant?: Chant | null): StudentScaffold {
  const roles = rolesOf(steps, chant ?? null);
  const view = steps.map((line, i) => {
    const m = line.match(/^\s*([^:]{1,30}):\s*(.*)$/);
    const name = m ? m[1].trim() : "Step";
    const role = roles[i];
    const kind = role === "other" && prepares(name) && roles.slice(i + 1).includes("compute") ? "stack" : KIND[role];
    const text = kind === "check" ? "Compare your answer to your guess. Then add back (or subtract back) to check it." : hideAnswer(m ? m[2] : line, answer);
    return { name, text, role, kind };
  });
  const layouts = workFor(steps, prompt, chant, answer);
  const worked = layouts.flatMap((w) => (w.kind === "multiply" ? [w.product, w.result] : []));
  for (const st of view) if (st.kind !== "check") st.text = hideAnswer(st.text, answer, worked);
  // The worked SOLVE step gives every digit away, so the student gets the equation and how to start.
  const first = layouts[0];
  for (const st of view) {
    if (st.kind !== "solve") continue;
    if (first?.kind === "stack") {
      const rows = first.rows.slice(0, -1).map((r) => r.join("").trim().replace(new RegExp(`^(.{${first.intLen}})`), "$1."));
      const eq = rows.map((r) => r.replace(/^\s+/, "").replace(/\.$/, "")).join(first.op === "+" ? " + " : " − ");
      st.text = `${eq} = ?  ${first.op === "+" ? "Add" : "Subtract"} from right to left, one column at a time, and write one digit in each box.${first.op === "-" ? " Regroup when the top digit is too small." : " Carry when a column makes 10 or more."}`;
    } else if (first?.kind === "multiply") {
      st.text = `${first.top} × ${first.bottom} = ?  Multiply like whole numbers (${first.topWhole} × ${first.bottomWhole}), then count the decimal places in both factors to place the dot.`;
    } else if (first?.kind === "division") {
      st.text = `${first.label ? first.label + ". " : ""}Divide, multiply, subtract, bring down. Write each digit of the answer in a box.`;
    } else st.text = hideAnswer(st.text, answer);
  }
  const work = layouts.map((w): StudentStack | StudentDivision | StudentMultiply => {
    if (w.kind === "multiply") return { kind: "multiply", top: w.top, bottom: w.bottom, operands: [{ asWritten: w.top }, { asWritten: w.bottom }], resultLen: w.result.replace(".", "").length, places: w.places, placesNote: w.placesNote, groups: w.groups };
    if (w.kind === "stack") {
      const ops = equationsIn(steps, prompt, roles, answer).find((e) => e.op === w.op && e.nums.length === w.rows.length - 1);
      return {
        kind: "stack",
        op: w.op,
        intLen: w.intLen,
        dec: w.dec,
        operands: w.rows.slice(0, -1).map((r, i) => {
          const solved = ops?.nums[i] ?? r.join("").trim();
          // Spelled the way the problem writes it, so the zeros the student adds show up as new
          const inPrompt = (prompt.replace(/,(?=\d{3})/g, "").match(/\d+(?:\.\d+)?/g) ?? []).find((x) => Number(x) === Number(solved));
          const written = inPrompt ?? solved;
          const have = places(written);
          return {
            asWritten: written,
            digits: r,
            padded: r.map((_, c) => c).filter((c) => c >= w.intLen + have),
          };
        }),
        resultCols: w.intLen + w.dec,
        groups: w.groups,
      };
    }
    return { kind: "division", label: w.label, divisor: w.divisor, digits: w.digits, intLen: w.intLen, hasDot: w.hasDot, quotientCols: w.quotient.map((q) => q.col), groups: w.groups };
  });
  return { steps: view, work };
}


// ---------- Operation words (Farbod, 2026-11-14) ----------
// The words in a problem that tell which operation to use ("in all", "left",
// "difference"…). They're saved once as the "operation_words" instruction, a
// ground rule every planning period follows: the AI writes each word problem
// with one, and every page bolds it and links it to the sign in the stacked work.

export const DEFAULT_OPERATION_WORDS =
  "Operation words: every word problem uses at least one of these words for its operation, and the GUESS step names the word and the operation it means. Every page bolds these words and links them to the sign in the stacked work.\n" +
  "add (+): in all, total, altogether, sum, combined, together, both, increased by, more than, plus\n" +
  "subtract (−): left, remain, remaining, difference, how much more, how many more, how much farther, how much longer, how much heavier, fewer, less than, gave away, spent, change, decreased by, minus\n" +
  "multiply (×): times, product, each, per, twice\n" +
  "divide (÷): split, shared equally, divided, quotient, equal groups, each, per, half";

export type OpWords = Record<"+" | "-" | "×" | "÷", string[]>;

export function parseOperationWords(text: string | null | undefined): OpWords {
  const out: OpWords = { "+": [], "-": [], "×": [], "÷": [] };
  for (const line of (text || DEFAULT_OPERATION_WORDS).split("\n")) {
    const m = line.match(/^\s*(add|subtract|multiply|divide)[^:]*:\s*(.+)$/i);
    if (!m) continue;
    const op = { add: "+", subtract: "-", multiply: "×", divide: "÷" }[m[1].toLowerCase() as "add"] as keyof OpWords;
    out[op] = m[2].split(",").map((w) => w.trim()).filter(Boolean);
  }
  return out;
}

// The operation words in a problem for its operation (longest phrases first), exactly as written in the problem.
export function operationWordsIn(prompt: string, work: WorkLayout[], words: OpWords): string[] {
  const ops = [...new Set(work.map((w) => (w.kind === "division" ? "÷" : w.kind === "multiply" ? "×" : w.op)))] as Array<keyof OpWords>;
  const list = ops.flatMap((o) => words[o] ?? []).sort((a, b) => b.length - a.length);
  const found: string[] = [];
  let rest = prompt;
  for (const w of list) {
    const re = new RegExp(String.raw`(?<![A-Za-z])` + w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + String.raw`(?![A-Za-z])`, "i");
    const m = rest.match(re);
    if (!m) continue;
    found.push(m[0]);
    rest = rest.replace(re, " ".repeat(m[0].length)); // a shorter word inside a longer phrase isn't found twice
  }
  return found;
}


// ---------- The worked animation (Bakhtiar, 2026-11-21) ----------
// Every approved question can be played as a worked animation on This week and
// the family page: digit blocks move into place one step at a time, with a
// caption and a units line beside each step. The animation itself is computed
// in the browser (Framer Walkthrough.tsx), because the sliders change the
// numbers there; this gives it what it needs from the approved question: the
// computation, the unit of each number (written by the AI, approved with the
// problem), whether the approved answer rounds, and this week's step names.

export type WalkSpec = {
  op: "+" | "-" | "×" | "÷";
  nums: string[]; // the operands, as the problem writes them (dividend first)
  units: string[]; // one per operand, "" when the problem gives none
  answerUnit: string;
  // How the approved answer rounds the exact result: to whole hours ("up"), to the nearest cent…
  round: { places: number; mode: "up" | "down" | "nearest" } | null;
  // When the problem has more steps than this one computation, the animation shows only this one
  partial: boolean;
  chant: Array<{ name: string; role: StepRole }>;
};

export type UnitTag = { of: string; unit: string };

// A general rule (Farbod, 2026-11-21): every question the AI writes, wherever it
// writes one (day plans, refine, file refine, practice, worksheet import,
// reasoning drafts), comes with the unit of each number, so every question
// can play its worked animation with a units line. Every prompt uses this text.
export const UNITS_RULE =
  `- units: for every number in the problem, its unit as a short label, with of set to the number exactly as written ("1.85" → "dollars per yard", "4.3" → "yards", "16" → "sheets"), plus one entry with of "answer" for the unit of the answer. Use "" for a number with no unit.`;
export const UNITS_SCHEMA = {
  type: "array",
  items: { type: "object", additionalProperties: false, required: ["of", "unit"], properties: { of: { type: "string" }, unit: { type: "string" } } },
};
// The units the AI wrote, kept only when each names a number (or "answer")
export function cleanUnits(u: unknown): UnitTag[] | undefined {
  if (!Array.isArray(u)) return undefined;
  return u
    .map((x: any) => ({ of: String(x?.of ?? "").trim(), unit: String(x?.unit ?? "").trim() }))
    .filter((x) => x.of && (x.of === "answer" || /\d/.test(x.of)))
    .slice(0, 12);
}

// Exact decimal arithmetic on strings, as scaled BigInts, so 0.1 + 0.2 is 0.3
function toScaled(n: string, scale: number): bigint {
  const [ip, fp = ""] = n.replace(/,/g, "").split(".");
  return BigInt((ip || "0") + fp.padEnd(scale, "0").slice(0, scale));
}

// The exact result, with up to 8 decimal places for division (enough to tell how the answer rounds)
export function exactResult(op: WalkSpec["op"], nums: string[]): number {
  const scale = Math.max(...nums.map(places));
  const xs = nums.map((n) => toScaled(n, scale));
  if (op === "+") return Number(xs.reduce((a, b) => a + b, 0n)) / 10 ** scale;
  if (op === "-") return Number(xs[0] - xs[1]) / 10 ** scale;
  if (op === "×") return Number(toScaled(nums[0], places(nums[0])) * toScaled(nums[1], places(nums[1]))) / 10 ** (places(nums[0]) + places(nums[1]));
  if (xs[1] === 0n) return NaN;
  return Number((xs[0] * 10n ** 8n) / xs[1]) / 1e8;
}

export function walkFor(steps: string[], prompt: string, chant: Chant | null | undefined, answer: string, units?: UnitTag[] | null): WalkSpec | null {
  const eqs = equationsIn(steps, prompt, rolesOf(steps, chant ?? null), answer);
  const eq = eqs[0];
  if (!eq || eq.nums.length > 3 || eq.nums.some((n) => !/^\d+(\.\d+)?$/.test(n))) return null;
  if (eq.op === "÷" && Number(eq.nums[1]) === 0) return null;
  const unitOf = (n: string) => units?.find((u) => u.of !== "answer" && /\d/.test(u.of) && Math.abs(Number(u.of.replace(/[^\d.]/g, "")) - Number(n)) < 1e-9)?.unit ?? "";
  const exact = exactResult(eq.op, eq.nums);
  const ans = answerValue(answer);
  let round: WalkSpec["round"] = null;
  let partial = false;
  if (!Number.isNaN(ans) && Math.abs(ans - exact) > 1e-9) {
    const tail = (answer.includes("=") ? answer.slice(answer.lastIndexOf("=") + 1) : answer).replace(/,(?=\d{3})/g, "");
    const p = places(tail.match(/\d+(?:\.\d+)?/)?.[0] ?? "");
    const k = 10 ** p;
    const near = Math.round(exact * k) / k, up = Math.ceil(exact * k - 1e-9) / k, down = Math.floor(exact * k + 1e-9) / k;
    const same = (x: number) => Math.abs(x - ans) < 1e-9;
    // Whole groups or hours from a division ("how many hours to earn $57?") round up or down, as the approved answer does
    if (eq.op === "÷" && p === 0 && same(up) !== same(down)) round = { places: 0, mode: same(up) ? "up" : "down" };
    else if (same(near)) round = { places: p, mode: "nearest" };
    else if (same(up)) round = { places: p, mode: "up" };
    else if (same(down)) round = { places: p, mode: "down" };
    else partial = true; // the answer comes from a later step (a total, then a difference)
  }
  return {
    op: eq.op,
    nums: eq.nums,
    units: eq.nums.map(unitOf),
    answerUnit: units?.find((u) => u.of === "answer")?.unit ?? "",
    round,
    partial: partial || eqs.length > 1,
    chant: (chant ?? []).map((c) => ({ name: c.name, role: c.role })),
  };
}
