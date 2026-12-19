"use node";

import { PDFDocument, PDFFont, PDFImage, PDFPage, rgb, StandardFonts } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { zipSync } from "fflate";
import { v } from "convex/values";
import { internalAction } from "./_generated/server";
import { internal } from "./_generated/api";
import { Id } from "./_generated/dataModel";
import { Chant, chantOf, DivisionLayout, equationsIn, MultiplyLayout, rolesOf, StackLayout, workFor } from "./mathLayout";

// Makes each teaching day's four PDFs in the layout of Mr. Farbod's own
// templates (Templates/Student Handout and Templates/Homework): the Richmond
// Charter Academy logo, the Name/Date/Section/Seat line, the Objective |
// Thinking Steps table, the Vocabulary table, one bordered box per section,
// digit-box charts, and for the exemplar and answer key, answers in
// handwriting with margin notes. Then one folder (zip) per day, and one zip
// with every day. No AI writes anything here.

const FONT_URLS = {
  regular: "https://cdn.jsdelivr.net/npm/@expo-google-fonts/arimo@0.2.3/Arimo_400Regular.ttf",
  bold: "https://cdn.jsdelivr.net/npm/@expo-google-fonts/arimo@0.2.3/Arimo_700Bold.ttf",
  italic: "https://cdn.jsdelivr.net/npm/@expo-google-fonts/arimo@0.2.3/Arimo_400Regular_Italic.ttf",
  hand: "https://cdn.jsdelivr.net/npm/@expo-google-fonts/patrick-hand@0.2.3/PatrickHand_400Regular.ttf",
  symbols: "https://cdn.jsdelivr.net/npm/dejavu-fonts-ttf@2.37.3/ttf/DejaVuSans.ttf",
};
const QR_URL = "https://api.qrserver.com/v1/create-qr-code/?size=300x300&margin=0&data=" + encodeURIComponent("https://clever.com/login");

const BLACK = rgb(0, 0, 0);
const GRAY = rgb(0.4, 0.4, 0.4);
const HEAD = rgb(0.94, 0.94, 0.94);
const BLUE = rgb(0.15, 0.33, 0.65); // "In kid words", "Say it with me"
const INK = rgb(0.12, 0.3, 0.85); // handwritten answers
const RED = rgb(0.85, 0.15, 0.12);
const GREEN = rgb(0.1, 0.55, 0.2);
const PURPLE = rgb(0.5, 0.2, 0.7);
const IXL_FILL = rgb(0.92, 0.95, 0.99);
const DRAFT = rgb(0.75, 0.1, 0.1);

const W = 612;
const H = 792;
const TOP = 40;
const BOTTOM = 46;

type FontBytes = Partial<Record<keyof typeof FONT_URLS, Uint8Array>>;
type Style = "regular" | "bold" | "italic" | "hand";
type Fonts = Record<Style, PDFFont> & { symbols: PDFFont | null; has: Record<Style, (cp: number) => boolean> };

async function fetchBytes(url: string) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}

// Subsetting drops letters with these fonts, and ligatures (fi, ll) come out blank.
const NO_LIGATURES = { liga: false, clig: false, dlig: false, rlig: false, calt: false };

async function loadFonts(doc: PDFDocument, b: FontBytes): Promise<Fonts> {
  doc.registerFontkit(fontkit);
  if (b.regular && b.bold && b.italic && b.hand) {
    const fk = (bytes: Uint8Array) => {
      const f = (fontkit as any).create(bytes);
      return (cp: number) => f.hasGlyphForCodePoint(cp);
    };
    return {
      regular: await doc.embedFont(b.regular, { subset: false, features: NO_LIGATURES }),
      bold: await doc.embedFont(b.bold, { subset: false, features: NO_LIGATURES }),
      italic: await doc.embedFont(b.italic, { subset: false, features: NO_LIGATURES }),
      hand: await doc.embedFont(b.hand, { subset: false, features: NO_LIGATURES }),
      symbols: b.symbols ? await doc.embedFont(b.symbols, { subset: true }) : null,
      has: { regular: fk(b.regular), bold: fk(b.bold), italic: fk(b.italic), hand: fk(b.hand) },
    };
  }
  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const italic = await doc.embedFont(StandardFonts.HelveticaOblique);
  const latin = (cp: number) => cp < 256;
  return { regular, bold, italic, hand: regular, symbols: null, has: { regular: latin, bold: latin, italic: latin, hand: latin } };
}

const PLAIN: Record<string, string> = { "→": "->", "✓": "(ok)", "○": "o", "★": "*", "☐": "[ ]", "−": "-", "≈": "~", "–": "-", "—": "-", "•": "*" };

function runs(f: Fonts, text: string, style: Style) {
  const out: Array<{ t: string; font: PDFFont }> = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    let font = f[style];
    let t = ch;
    if (!f.has[style](cp)) {
      if (f.has.regular(cp)) font = f.regular;
      else if (f.symbols) font = f.symbols;
      else t = PLAIN[ch] ?? "?";
    }
    const last = out[out.length - 1];
    if (last && last.font === font) last.t += t;
    else out.push({ t, font });
  }
  return out;
}

const widthOf = (f: Fonts, t: string, size: number, style: Style = "regular") => runs(f, t, style).reduce((w, r) => w + r.font.widthOfTextAtSize(r.t, size), 0);

function wrap(f: Fonts, text: string, size: number, maxW: number, style: Style = "regular") {
  const lines: string[] = [];
  for (const para of text.split("\n")) {
    let line = "";
    for (const word of para.split(/ +/).filter(Boolean)) {
      const test = line ? line + " " + word : word;
      if (widthOf(f, test, size, style) <= maxW || !line) line = test;
      else {
        lines.push(line);
        line = word;
      }
    }
    lines.push(line);
  }
  return lines;
}

type Opt = { size?: number; style?: Style; color?: any; x?: number; w?: number; gap?: number; center?: boolean };

// A page writer that keeps a bordered section box open across page breaks.
class Doc {
  chant: Chant = []; // the week's thinking steps, set where each PDF starts
  page!: PDFPage;
  y = 0;
  pageNo = 0;
  box: { x: number; w: number; top: number } | null = null;
  notesY = 0;
  constructor(public doc: PDFDocument, public f: Fonts, public o: { logo: PDFImage | null; draft: boolean; left: number; right: number; marginNotes: boolean }) {
    this.newPage();
  }
  get cw() {
    return W - this.o.left - this.o.right;
  }
  get innerX() {
    return (this.box?.x ?? this.o.left) + (this.box ? 8 : 0);
  }
  get innerW() {
    return this.box ? this.box.w - 16 : this.cw;
  }
  newPage() {
    if (this.box) this.strokeBox(this.box.top, BOTTOM + 4);
    this.page = this.doc.addPage([W, H]);
    this.pageNo++;
    this.y = H - TOP;
    if (this.o.logo) {
      const h = 46;
      const w = (this.o.logo.width / this.o.logo.height) * h;
      this.page.drawImage(this.o.logo, { x: this.o.left + (this.cw - w) / 2, y: this.y - h, width: w, height: h });
      this.y -= h + 10;
    }
    this.text(String(this.pageNo), W - this.o.right - 8, 26, 10);
    if (this.o.draft) this.text("DRAFT: not yet approved by Mr. Farbod", this.o.left, 26, 8, { style: "bold", color: DRAFT });
    if (this.box) this.box.top = this.y;
    this.notesY = this.y;
  }
  ensure(h: number) {
    if (this.y - h < BOTTOM + 8) this.newPage();
  }
  text(t: string, x: number, y: number, size: number, o: Opt = {}) {
    let cx = x;
    for (const r of runs(this.f, t, o.style ?? "regular")) {
      this.page.drawText(r.t, { x: cx, y, size, font: r.font, color: o.color ?? BLACK });
      cx += r.font.widthOfTextAtSize(r.t, size);
    }
    return cx;
  }
  para(t: string, o: Opt = {}) {
    const size = o.size ?? 10.5;
    const x = o.x ?? this.innerX;
    const w = o.w ?? this.innerW - (x - this.innerX);
    const lh = size * 1.3;
    for (const line of wrap(this.f, t, size, w, o.style)) {
      this.ensure(lh);
      const lx = o.center ? x + (w - widthOf(this.f, line, size, o.style)) / 2 : x;
      this.text(line, lx, this.y - size, size, o);
      this.y -= lh;
    }
    this.y -= o.gap ?? 3;
  }
  heightOf(t: string, size: number, w: number, style: Style = "regular") {
    return wrap(this.f, t, size, w, style).length * size * 1.3;
  }
  rect(x: number, top: number, w: number, h: number, o: { fill?: any; border?: any; width?: number } = {}) {
    this.page.drawRectangle({ x, y: top - h, width: w, height: h, color: o.fill, borderColor: o.border, borderWidth: o.border ? (o.width ?? 0.8) : 0 });
  }
  line(x1: number, y1: number, x2: number, y2: number, color = BLACK, thickness = 0.8) {
    this.page.drawLine({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, thickness, color });
  }
  strokeBox(top: number, bottom: number) {
    const b = this.box!;
    this.rect(b.x, top, b.w, top - bottom, { border: BLACK, width: 1 });
  }
  openBox(header: string, direction: string) {
    this.ensure(90);
    this.y -= 8;
    this.box = { x: this.o.left, w: this.cw, top: this.y };
    // The direction wraps under the header instead of being cut off.
    const headW = this.f.bold.widthOfTextAtSize(header + ": ", 10.5);
    const first = wrap(this.f, direction, 10, this.cw - 12 - headW);
    const firstLine = first[0] ?? "";
    const rest = direction.slice(firstLine.length).trim();
    const more = rest ? wrap(this.f, rest, 10, this.cw - 12) : [];
    const hh = 18 + more.length * 12.5;
    this.rect(this.o.left + 1, this.y - 1, this.cw - 2, hh, { fill: HEAD });
    const end = this.text(header + ": ", this.o.left + 6, this.y - 13, 10.5, { style: "bold" });
    this.text(firstLine, end, this.y - 13, 10);
    more.forEach((l, i) => this.text(l, this.o.left + 6, this.y - 13 - (i + 1) * 12.5, 10));
    this.y -= hh + 6;
  }
  closeBox() {
    if (!this.box) return;
    this.y -= 4;
    this.strokeBox(this.box.top, this.y);
    this.box = null;
    this.y -= 6;
  }
  // A handwritten note in the right margin (exemplar only).
  note(t: string, color: any, size = 11) {
    if (!this.o.marginNotes) return;
    const x = W - this.o.right + 12;
    const w = this.o.right - 20;
    for (const line of wrap(this.f, t, size, w, "hand")) {
      if (this.notesY - size < BOTTOM) return;
      this.text(line, x, this.notesY - size, size, { style: "hand", color });
      this.notesY -= size * 1.25;
    }
    this.notesY -= 5;
  }
}

// ---------- Content helpers ----------

type Item = { prompt: string; choices: string[]; answer: string; steps: string[]; quizItemOrder: number; difficulty: string; workLines: number };
const md = (d?: string) => (d ? `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}` : "");
const WD = (d: string) => ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][new Date(d + "T12:00:00Z").getUTCDay()];
const DAYNAME = (d: string) => ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][new Date(d + "T12:00:00Z").getUTCDay()];
const lessonNo = (title: string) => title.match(/Lesson\s+(\d+)/i)?.[1] ?? "";
const thousandths = (s: string) => Math.round(Number(s) * 1000);
const fromThousandths = (n: number) => (n / 1000).toFixed(3);

function addDay(d: string, n: number) {
  const x = new Date(d + "T12:00:00Z");
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
}

// "Jar 1 has a mass of 0.62 gram ... Each box represents one digit." → a digit chart.
const UNITS = "liters?|grams?|kilograms?|pounds?|miles?|GB|MB|hours?|km|kilometers?";
function chartFor(it: Item) {
  if (!/each box represents one digit/i.test(it.prompt)) return null;
  const rows: Array<{ label: string; value: string }> = [];
  const re = new RegExp(`\\b([A-Z][a-z]+ \\d)\\b[^.]*?(\\d+(?:\\.\\d+)?)\\s*(?:${UNITS})\\b`, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(it.prompt))) rows.push({ label: m[1], value: m[2] });
  if (rows.length < 2) return null;
  const total = rows.reduce((t, r) => t + thousandths(r.value), 0);
  return { rows, total: fromThousandths(total) };
}

// "Day 1: 2.6 miles. Day 2: 3.145 miles." → a table.
function tableFor(it: Item) {
  const cells: Array<{ head: string; value: string }> = [];
  const re = new RegExp(`\\b(Day \\d)\\s*[:=]\\s*(\\d+(?:\\.\\d+)?\\s*(?:${UNITS}))`, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(it.prompt))) cells.push({ head: m[1], value: m[2] });
  return cells.length >= 2 ? cells : null;
}

function cleanPrompt(it: Item, homework: boolean) {
  let p = it.prompt.replace(/\s*\(Chart columns:[^)]*\)/i, "");
  if (tableFor(it))
    p = p.replace(/\s*The table shows[^.]*\.\s*/i, " The table shows the amounts. ").replace(new RegExp(`\\s*\\bDay \\d\\s*[:=]\\s*\\d+(?:\\.\\d+)?\\s*(?:${UNITS})\\.?`, "g"), "");
  if (homework) p = p.replace(/\s*I know this because[\s_.]*$/i, "");
  return p.replace(/\s+/g, " ").trim();
}

function drawChart(d: Doc, chart: NonNullable<ReturnType<typeof chartFor>>, fill: boolean) {
  const box = 17;
  const gap = 3;
  const intDigits = Math.max(1, ...[...chart.rows.map((r) => r.value), chart.total].map((v) => v.split(".")[0].length));
  const labelW = 90;
  const x0 = d.innerX + 6;
  const rowH = box + 7;
  d.ensure((chart.rows.length + 1) * rowH + 16);
  const drawRow = (label: string, value: string | null, sign: string, top: number) => {
    d.text(label, x0, top - 13, 10, { style: "bold" });
    if (sign) d.text(sign, x0 + labelW - 14, top - 13, 12, { style: "bold" });
    const [ip, fp] = (value ?? "").split(".");
    let x = x0 + labelW;
    for (let i = 0; i < intDigits; i++) {
      const ch = value ? ip.padStart(intDigits, " ")[i] : " ";
      d.rect(x, top, box, box, { border: BLACK, width: 0.7 });
      if (fill && ch.trim()) d.text(ch, x + 5, top - 13, 12, { style: "hand", color: INK });
      x += box + gap;
    }
    d.text("•", x - 1, top - 16, 9);
    x += 6;
    const dec = value ? (fp ?? "").padEnd(3, "0").slice(0, 3) : "   ";
    for (let i = 0; i < 3; i++) {
      d.rect(x, top, box, box, { border: BLACK, width: 0.7 });
      if (fill && dec[i].trim()) d.text(dec[i], x + 5, top - 13, 12, { style: "hand", color: INK });
      x += box + gap;
    }
    return x;
  };
  let top = d.y;
  let right = 0;
  chart.rows.forEach((r, i) => {
    right = drawRow(r.label, fill ? r.value : null, i === chart.rows.length - 1 ? "+" : "", top);
    top -= rowH;
  });
  d.line(x0 + labelW - 18, top + 4, right + 4, top + 4, BLACK, 1);
  drawRow("Total", fill ? chart.total : null, "", top - 3);
  d.y = top - rowH - 8;
}

function drawTable(d: Doc, cells: NonNullable<ReturnType<typeof tableFor>>) {
  const cw = 100;
  const x0 = d.innerX + 6;
  d.ensure(52);
  const top = d.y;
  cells.forEach((c, i) => {
    d.rect(x0 + i * cw, top, cw, 20, { fill: HEAD, border: BLACK, width: 1.2 });
    d.rect(x0 + i * cw, top - 20, cw, 22, { border: BLACK, width: 1.2 });
    d.text(c.head, x0 + i * cw + (cw - widthOf(d.f, c.head, 11, "bold")) / 2, top - 14, 11, { style: "bold" });
    d.text(c.value, x0 + i * cw + (cw - widthOf(d.f, c.value, 11)) / 2, top - 35, 11);
  });
  d.y = top - 50;
}


// ---------- Stacked work, computed here (never taken on trust from the AI) ----------

// Column addition or subtraction, decimal points lined up, like the template's
// boxes. Carries (adding) or regrouped digits (subtracting) are written small
// above. The layout comes from mathLayout.ts, shared with the screen.
function drawStack(d: Doc, L: StackLayout, x0: number, top: number) {
  const { intLen, dec, rows, marks } = L;
  const cols = intLen + dec;
  const crossed = new Set(L.crossed);
  const cell = 15;
  const gap = 2;
  const dotW = dec ? 6 : 0;
  const colX = (c: number) => x0 + 16 + c * (cell + gap) + (c >= intLen ? dotW : 0);
  const markH = Object.keys(marks).length ? 11 : 0;
  let y = top - markH;
  for (const [c, m] of Object.entries(marks)) d.text(m, colX(Number(c)) + 3, y + 2, 8.5, { style: "hand", color: RED });
  const rowH = cell + 5;
  rows.forEach((r, i) => {
    const isResult = i === rows.length - 1;
    if (isResult) {
      d.line(x0 + 4, y + 2, colX(cols - 1) + cell + 4, y + 2, BLACK, 1);
      y -= 4;
    }
    if (i === rows.length - 2) d.text(L.op === "+" ? "+" : "−", x0 + 2, y - 12, 12, { style: "bold" });
    r.forEach((ch, c) => {
      d.rect(colX(c), y, cell, cell, { border: BLACK, width: 0.6 });
      if (ch.trim()) d.text(ch, colX(c) + 4, y - 12, 11.5, { style: "hand", color: INK });
      if (i === 0 && crossed.has(c)) d.line(colX(c) + 2, y - 13, colX(c) + cell - 2, y - 2, RED, 0.8);
    });
    if (dec) d.text("•", colX(intLen) - dotW + 0.5, y - 14, 8);
    y -= rowH;
  });
  return { w: colX(cols - 1) + cell + 10 - x0, h: top - y };
}

// Multiplying decimals: the factors right-aligned with their dots, each partial
// product, the whole-number product, then DOT it: count the places and put the dot.
function drawMultiply(d: Doc, L: MultiplyLayout, x0: number, top: number) {
  const cell = 15;
  const gap = 2;
  const rowsTxt = [L.top, L.bottom, ...L.partials, L.result];
  const cols = Math.max(...rowsTxt.map((r) => r.replace(".", "").length)) + 1;
  const colX = (c: number) => x0 + 16 + c * (cell + gap);
  const rowH = cell + 5;
  let y = top;
  const drawRow = (txt: string, color: any, lead = "") => {
    const digits = txt.replace(".", "").split("");
    const dotAt = txt.includes(".") ? txt.indexOf(".") : -1; // digits before the dot
    const start = cols - digits.length;
    if (lead) d.text(lead, x0 + 2, y - 12, 12, { style: "bold" });
    digits.forEach((ch, k) => {
      d.rect(colX(start + k), y, cell, cell, { border: BLACK, width: 0.6 });
      d.text(ch, colX(start + k) + 4, y - 12, 11.5, { style: "hand", color });
    });
    if (dotAt > 0) d.text("•", colX(start + dotAt) - 3.5, y - 14, 8, { color });
    y -= rowH;
  };
  const rule = () => {
    d.line(x0 + 4, y + 2, colX(cols - 1) + cell + 4, y + 2, BLACK, 1);
    y -= 4;
  };
  drawRow(L.top, INK);
  drawRow(L.bottom, INK, "×");
  rule();
  if (L.partials.length) {
    L.partials.forEach((p, i) => drawRow(p, INK, i === L.partials.length - 1 ? "+" : ""));
    rule();
  }
  drawRow(L.result, GREEN);
  d.text(L.placesNote, colX(0), y - 10, 10, { style: "hand", color: RED });
  y -= 14;
  return { w: colX(cols - 1) + cell + 10 - x0, h: top - y };
}

// Long division: move the dot, then divide, multiply, subtract, bring down,
// with every subtraction stacked.
function drawLongDivision(d: Doc, L: DivisionLayout, x0: number, top: number) {
  const { divisor, digits, intLen, steps } = L;
  const cell = 13;
  let y = top;
  if (L.label) {
    d.text(L.label, x0, y - 11, 10.5, { style: "hand", color: RED });
    y -= 16;
  }
  const dw = widthOf(d.f, String(divisor), 12, "hand") + 10;
  const colX = (c: number) => x0 + dw + 8 + c * cell + (c >= intLen ? 5 : 0);
  const totalCols = digits.length;
  // quotient on top
  for (const q of L.quotient) d.text(String(q.digit), colX(q.col) + 2, y - 11, 12, { style: "hand", color: GREEN });
  if (L.hasDot) d.text("•", colX(intLen) - 5, y - 12, 8, { color: GREEN });
  y -= 15;
  // bracket and dividend
  d.line(x0 + dw, y, colX(totalCols - 1) + cell + 2, y, BLACK, 1);
  d.line(x0 + dw, y, x0 + dw - 3, y - 17, BLACK, 1);
  d.text(String(divisor), x0 + 2, y - 13, 12, { style: "hand", color: INK });
  digits.forEach((g, c) => d.text(String(g), colX(c) + 2, y - 13, 12, { style: "hand", color: INK }));
  if (L.hasDot) d.text("•", colX(intLen) - 5, y - 14, 8);
  y -= 17;
  // each step: product under, line, remainder (with the next digit brought down)
  for (const [i, st] of steps.entries()) {
    if (i > 6) break;
    const p = String(st.product);
    p.split("").forEach((ch, k) => d.text(ch, colX(st.col - p.length + 1 + k) + 2, y - 12, 11.5, { style: "hand", color: RED }));
    d.text("−", colX(st.col - p.length + 1) - 9, y - 12, 11, { color: RED });
    y -= 15;
    d.line(colX(st.col - p.length + 1) - 2, y + 1, colX(st.col) + cell, y + 1, BLACK, 0.8);
    const next = steps[i + 1];
    const r = next ? String(next.current) : String(st.rem);
    const endCol = next ? next.col : st.col;
    r.split("").forEach((ch, k) => d.text(ch, colX(endCol - r.length + 1 + k) + 2, y - 12, 11.5, { style: "hand", color: INK }));
    y -= 15;
  }
  return { w: colX(totalCols - 1) + cell + 12 - x0, h: top - y };
}

// Draws the stacked work for a problem's SOLVE step, side by side when it fits.
function drawWork(d: Doc, it: Item, prompt: string) {
  const work = workFor(it.steps, prompt, d.chant, it.answer);
  if (!work.length) return;
  const sizes = work.map((e) => (e.kind === "division" ? 40 + 34 * 7 : e.kind === "multiply" ? 50 + (e.partials.length + 3) * 20 : 30 + e.rows.length * 20));
  d.ensure(Math.max(...sizes) + 10);
  let x = d.innerX + 14;
  const top = d.y - 4;
  let maxH = 0;
  for (const e of work) {
    const r = e.kind === "division" ? drawLongDivision(d, e, x, top) : e.kind === "multiply" ? drawMultiply(d, e, x, top) : drawStack(d, e, x, top);
    if (!r || !r.w) continue;
    x += r.w + 30;
    maxH = Math.max(maxH, r.h);
  }
  d.y = top - maxH - 6;
}

// A step's color comes from its job in the week's thinking steps: solving in blue, checking in green, the rest in red.
const ROLE_COLOR = (role: string) => (role === "compute" ? INK : role === "check" ? GREEN : RED);

// One problem inside a section box.
function problem(d: Doc, n: number, it: Item, answers: boolean, homework: boolean) {
  const prompt = cleanPrompt(it, homework);
  const chart = chartFor(it);
  const table = tableFor(it);
  d.ensure(d.heightOf(`${n}.  ${prompt}`, 10.5, d.innerW) + 34);
  d.para(`${n}.  ${prompt}`, { gap: 3 });
  for (const c of it.choices) d.para(`○  ${c}`, { x: d.innerX + 16, gap: 1 });
  if (table) drawTable(d, table);
  if (chart) drawChart(d, chart, answers);
  const [main, because] = it.answer.split(/\s*I know this because\s*/i);
  if (answers) {
    d.para(main.trim(), { style: "hand", size: 13, color: INK, gap: 1 });
    if (!chart) drawWork(d, it, prompt);
    const roles = rolesOf(it.steps, d.chant);
    it.steps.forEach((s, k) => d.para(s, { style: "hand", size: 11.5, color: ROLE_COLOR(roles[k]), x: d.innerX + 14, gap: 0 }));
    d.y -= 4;
  } else {
    d.y -= Math.max(chart ? 16 : 52, Math.min(Math.max(it.workLines, 3), 8) * 11);
  }
  if (homework) {
    d.ensure(22);
    const x = d.innerX;
    const end = d.text("I know this because ", x, d.y - 11, 10.5);
    d.line(end, d.y - 13, x + d.innerW - 40, d.y - 13, BLACK, 0.6);
    if (answers) {
      const text = (because ?? main ?? "").replace(/^[\s:]+/, "").trim();
      const lines = wrap(d.f, text, 11.5, x + d.innerW - 50 - end, "hand");
      d.text(lines[0] ?? "", end + 8, d.y - 10, 11.5, { style: "hand", color: INK });
      for (const l of lines.slice(1)) {
        d.y -= 14;
        d.text(l, end + 8, d.y - 10, 11.5, { style: "hand", color: INK });
      }
    }
    d.y -= 20;
  } else d.y -= 6;
}

function nameLine(d: Doc, date: string) {
  const s = 10.5;
  const y = d.y - s;
  let x = d.o.left;
  x = d.text("Name", x, y, s, { style: "bold" });
  const nameEnd = d.o.left + d.cw * 0.45;
  d.line(x, y - 1, nameEnd, y - 1);
  x = d.text(` Date ${md(date)}/${date.slice(0, 4)}  Section`, nameEnd, y, s, { style: "bold" });
  d.line(x, y - 1, x + d.cw * 0.1, y - 1);
  x = d.text(" Seat Number", x + d.cw * 0.1, y, s, { style: "bold" });
  d.line(x, y - 1, d.o.left + d.cw, y - 1);
  d.y -= s + 6;
}

function keywords(focus: string) {
  const add = focus.match(/ADD \(\+\):\s*(.*?)(?=\.?\s*SUBTRACT|\.\s|$)/i)?.[1];
  const sub = focus.match(/SUBTRACT \(\s*[−-]\s*\):\s*([^]*?)(?=\.\s|\.?$)/i)?.[1];
  return { add: add?.trim(), sub: sub?.trim() };
}

function objectiveTable(d: Doc, plan: any, period: any) {
  const colW = d.cw / 2;
  const L = d.o.left;
  const steps: Array<{ step: string; how: string; example: string }> = period.thinkingStepDetails?.length ? period.thinkingStepDetails : period.thinkingSteps.map((s: string) => ({ step: s, how: "", example: "" }));
  const kw = keywords(plan.todaysFocus ?? "");
  const pad = 8;
  const inner = colW - 2 * pad;
  const swbat = (plan.swbat ?? "").replace(/^SWBAT\s*/i, "");
  const left: Array<[string, Opt]> = [
    [`SWBAT ${swbat}`, {}],
    ["In kid words:", { style: "bold", color: BLUE, size: 11 }],
    ...plan.kidObjectives.map((k: string) => [`• ${k}`, {}] as [string, Opt]),
    [`Standard ${period.standardCode}`, { style: "bold", color: GRAY, size: 9.5 }],
    [period.standardText ?? "", { color: GRAY, size: 8.5 }],
  ];
  const right: Array<[string, Opt]> = [[`Say it with me:  ${period.thinkingSteps.join(" → ")}!`, { style: "bold", color: BLUE, size: 11 }]];
  steps.forEach((s, i) => {
    right.push([`${i + 1}. ${s.step}. ${s.how}`, {}]);
    if (s.example) right.push([`e.g. ${s.example}`, { color: GRAY, size: 9.5, x: 14 }]);
  });
  if (kw.add || kw.sub) {
    right.push(["+ or − ?", { style: "bold" }]);
    if (kw.add) right.push([`ADD (+): ${kw.add}`, { size: 9.5 }]);
    if (kw.sub) right.push([`SUBTRACT (−): ${kw.sub}`, { size: 9.5 }]);
  }
  const measure = (parts: Array<[string, Opt]>) => parts.reduce((h, [t, o]) => h + d.heightOf(t, o.size ?? 10.5, inner - (o.x ?? 0), o.style) + 3, 0);
  const bodyH = Math.max(measure(left), measure(right)) + 2 * pad;
  const headH = 20;
  d.ensure(headH + bodyH + 4);
  const top = d.y;
  d.rect(L, top, d.cw, headH, { fill: HEAD, border: BLACK, width: 1.2 });
  d.rect(L, top - headH, d.cw, bodyH, { border: BLACK, width: 1.2 });
  d.line(L + colW, top, L + colW, top - headH - bodyH, BLACK, 1.2);
  d.text("Objective", L + (colW - widthOf(d.f, "Objective", 12, "bold")) / 2, top - 15, 12, { style: "bold" });
  d.text("Thinking Steps", L + colW + (colW - widthOf(d.f, "Thinking Steps", 12, "bold")) / 2, top - 15, 12, { style: "bold" });
  const write = (parts: Array<[string, Opt]>, x: number) => {
    d.y = top - headH - pad;
    for (const [t, o] of parts) {
      if (t.startsWith("SWBAT ")) {
        // "SWBAT" in bold, the rest regular, like the template
        const end = d.text("SWBAT ", x + pad, d.y - 10.5, 10.5, { style: "bold" });
        const firstW = inner - (end - x - pad);
        const words = t.slice(6);
        const lines = wrap(d.f, words, 10.5, firstW);
        d.text(lines[0], end, d.y - 10.5, 10.5);
        d.y -= 10.5 * 1.3;
        const rest = words.slice(lines[0].length).trim();
        if (rest) d.para(rest, { x: x + pad, w: inner });
        else d.y -= 3;
        d.y -= 4;
        continue;
      }
      d.para(t, { ...o, x: x + pad + (o.x ?? 0), w: inner - (o.x ?? 0) });
    }
  };
  write(left, L);
  write(right, L + colW);
  d.y = top - headH - bodyH - 14;
}

function vocabTable(d: Doc, vocab: any[]) {
  if (!vocab.length) return;
  d.ensure(60);
  d.para("Vocabulary / Vocabulario", { style: "bold", size: 12, gap: 4, x: d.o.left, w: d.cw });
  const L = d.o.left;
  const cw = d.cw / 4;
  const row = (h: number, cells: string[], bold: boolean[], fill?: any) => {
    d.ensure(h);
    const top = d.y;
    cells.forEach((c, i) => {
      d.rect(L + i * cw, top, cw, h, { fill, border: BLACK, width: 1 });
      let y = top - 5;
      for (const line of wrap(d.f, c, 10, cw - 10, bold[i] ? "bold" : "regular")) {
        d.text(line, L + i * cw + 5, y - 10, 10, { style: bold[i] ? "bold" : "regular" });
        y -= 13;
      }
    });
    d.y = top - h;
  };
  row(20, ["English", "Español", "What it means", "Example"], [true, true, true, true], HEAD);
  for (const t of vocab) {
    const cells = [t.term, t.termEs, t.meaning, t.example];
    const h = Math.max(...cells.map((c, i) => wrap(d.f, c, 10, cw - 10, i === 0 ? "bold" : "regular").length)) * 13 + 10;
    row(h, cells, [true, false, false, false]);
  }
  d.y -= 10;
}

const SECTIONS: Array<[string, string, string]> = [
  ["doNow", "Do Now", "Silently and independently answer the questions below."],
  ["iDo", "I do", "Carefully listen and write the answers, raise silent hands if you need and ask questions."],
  ["weDo", "We Do", "As a group we will write and explain the answers. Write your answers on the white boards."],
  ["youDo", "You Do", "Silently and independently answer the questions below at voice level 0."],
  ["exitTicket", "Exit Ticket", "This part of the assessment. Silently and independently answer. Test expectation."],
  ["earlyFinishers", "Early Finishers", "Done and checked? Keep going! ★ = on grade level  ★★ = above grade level"],
];
const NOTE_COLORS = [PURPLE, GREEN, PURPLE, GREEN];
const notesFor = (plan: any, key: string) => plan.teacherNotes?.sections?.find((s: any) => s.section === key) ?? null;

function marginNotes(d: Doc, plan: any, key: string, top: number) {
  const n = notesFor(plan, key);
  if (!d.o.marginNotes || !n) return;
  d.notesY = Math.min(top, d.notesY < top ? top : d.notesY);
  d.notesY = top;
  d.note(n.minutes, RED, 12);
  n.notes.forEach((t: string, i: number) => d.note(t, NOTE_COLORS[i % 4]));
}

async function handoutPdf(fonts: FontBytes, logoBytes: Uint8Array | null, plan: any, period: any, vocab: any[], exemplar: boolean, draft = plan.status !== "approved") {
  const doc = await PDFDocument.create();
  const f = await loadFonts(doc, fonts);
  const logo = logoBytes ? await doc.embedPng(logoBytes) : null;
  const d = new Doc(doc, f, { logo, draft, left: exemplar ? 28 : 42, right: exemplar ? 138 : 42, marginNotes: exemplar });
  d.chant = chantOf(period);
  nameLine(d, plan.date);
  d.para(plan.title, { style: "bold", size: 13, center: true, gap: 6 });
  marginNotes(d, plan, "objective", d.y);
  objectiveTable(d, plan, period);
  marginNotes(d, plan, "vocabulary", d.y);
  vocabTable(d, vocab);
  if (exemplar) {
    // On the teacher copy, the class schedule and the misconception go in the margin.
    d.notesY = Math.min(d.notesY, d.y + 40);
    d.note("70 min: 0-5 Do Now | 5-8 Review + Objective | 8-20 I Do | 21-31 We Do | 32-43 You Do | 43-50 Exit Ticket | 52-67 i-Ready | 67-70 clean up", RED, 10);
    if (plan.teacherNotes?.misconception) d.note("Misconception: " + plan.teacherNotes.misconception, RED, 10);
  }
  // Page 1 holds only the objective, thinking steps, and vocabulary, plus the
  // Do Now if it fits whole. Everything else starts on page 2 (Farbod, 2026-11-11).
  const estimate = (items: Item[]) =>
    30 + items.reduce((h, it) => h + d.heightOf(it.prompt, 10.5, d.cw - 16) + it.choices.length * 14 + (exemplar ? 40 + it.steps.length * 15 + (equationsIn(it.steps, it.prompt).length ? 110 : 0) : Math.max(52, Math.min(Math.max(it.workLines, 3), 8) * 11)) + 12, 0);
  let first = true;
  for (const [key, label, direction] of SECTIONS) {
    const items: Item[] = plan[key] ?? [];
    if (!items.length) continue;
    if (d.pageNo === 1 && !(first && key === "doNow" && d.y - estimate(items) > BOTTOM + 8)) d.newPage();
    first = false;
    d.openBox(label, direction);
    marginNotes(d, plan, key, d.box!.top);
    if (key === "youDo" && plan.turnAndTalk) d.para("Turn & Talk: " + plan.turnAndTalk, { style: "bold", gap: 6 });
    items.forEach((it, i) => problem(d, i + 1, it, exemplar, false));
    d.closeBox();
  }
  // The IEP part of the lesson, on the teacher copy only. Types and counts, never names.
  if (exemplar && plan.iepSupports?.length) {
    d.openBox("IEP supports", "Separate part of the lesson for students with IEPs. Names stay in your private folder.");
    for (const s of plan.iepSupports) d.para(`• ${s.accommodation}: ${s.support}`, { gap: 4 });
    d.closeBox();
  }
  return await doc.save();
}

async function homeworkPdf(fonts: FontBytes, logoBytes: Uint8Array | null, plan: any, period: any, answers: boolean, qr: Uint8Array | null, draft = plan.status !== "approved") {
  const doc = await PDFDocument.create();
  const f = await loadFonts(doc, fonts);
  const logo = logoBytes ? await doc.embedPng(logoBytes) : null;
  const d = new Doc(doc, f, { logo, draft, left: 42, right: 42, marginNotes: false });
  d.chant = chantOf(period);
  nameLine(d, plan.date);
  const title = plan.title.replace(/^6th Grade Math:\s*/, "").replace(/\s*[–-]\s*/, " Homework – ");
  const due = plan.homeworkDue ? (plan.homeworkDue === addDay(plan.date, 1) ? `Due tomorrow (${WD(plan.homeworkDue)} ${md(plan.homeworkDue)})` : `Due ${DAYNAME(plan.homeworkDue)} (${md(plan.homeworkDue)})`) : "";
  d.ensure(22);
  const dueW = widthOf(f, due, 13, "bold");
  const titleLines = wrap(f, title, 13, d.cw - dueW - 24, "bold");
  d.text(due, W - d.o.right - dueW, d.y - 13, 13, { style: "bold" });
  titleLines.forEach((l, i) => d.text(l, d.o.left + 4, d.y - 13 - i * 17, 13, { style: "bold" }));
  d.y -= 17 * titleLines.length + 4;
  d.para(`For every problem: ${period.thinkingSteps.join(" → ")}. Then explain in a complete sentence.`, { style: "italic", size: 10.5, center: true, gap: 6 });
  // IXL box, QR code on the right
  const boxH = 128;
  const qrW = 118;
  d.ensure(boxH + 8);
  const top = d.y;
  const L = d.o.left;
  d.rect(L, top, d.cw, boxH, { fill: IXL_FILL, border: BLACK, width: 1.2 });
  d.line(W - d.o.right - qrW, top, W - d.o.right - qrW, top - boxH, BLACK, 1.2);
  if (qr) {
    const img = await doc.embedPng(qr);
    d.page.drawImage(img, { x: W - d.o.right - qrW + 14, y: top - 102, width: 90, height: 90 });
  }
  d.text("Scan for Clever", W - d.o.right - qrW + 22, top - boxH + 10, 9.5);
  d.y = top - 6;
  const tw = d.cw - qrW - 16;
  d.para("Practice at home: IXL (log in through Clever)", { x: L + 8, w: tw, style: "bold", size: 12, color: BLUE, gap: 2 });
  const tonight = plan.ixlTonight.length ? plan.ixlTonight.join(", ") : "______";
  const x1 = d.text("Tonight's IXL code(s): " + tonight, L + 8, d.y - 11, 11, { style: "bold" });
  d.text("   (aim for a SmartScore of 80)", x1, d.y - 11, 11);
  d.y -= 17;
  d.para(`All IXL codes this week:  ${period.ixlWeekCodes.join("   •   ") || "______"}`, { x: L + 8, w: tw, size: 10.5, gap: 2 });
  d.para("How: 1) Scan the QR code or open the Clever link  2) Click IXL  3) Type the code in the search bar.", { x: L + 8, w: tw, size: 10.5, gap: 2 });
  const cx = d.text("Clever: ", L + 8, d.y - 10.5, 10.5);
  const ex = d.text("clever.com login (Richmond Charter Academy)", cx, d.y - 10.5, 10.5, { color: BLUE });
  d.line(cx, d.y - 12, ex, d.y - 12, BLUE, 0.6);
  d.y = top - boxH - 12;
  (plan.homework as Item[]).forEach((it, i) => {
    d.ensure(120);
    d.box = { x: d.o.left, w: d.cw, top: d.y };
    d.y -= 6;
    problem(d, i + 1, it, answers, true);
    d.closeBox();
    d.y -= 2;
  });
  // Rubric
  d.ensure(80);
  const c1 = d.cw * 0.68;
  let y = d.y;
  const rows: Array<[string, string, boolean]> = [
    ["Category", "Points", true],
    ["Finds the correct answer. Shows clear steps, annotations, visual models.", "2 points per problem", false],
    ["Explains the reasoning in complete sentence, using academic math language.", "1 point per problem", false],
  ];
  for (const [a, b, head] of rows) {
    const h = 22;
    d.rect(L, y, c1, h, { fill: head ? HEAD : undefined, border: BLACK, width: 1 });
    d.rect(L + c1, y, d.cw - c1, h, { fill: head ? HEAD : undefined, border: BLACK, width: 1 });
    d.text(wrap(f, a, 9.5, c1 - 10, head ? "bold" : "regular")[0], L + 6, y - 15, 9.5, { style: head ? "bold" : "regular" });
    d.text(b, L + c1 + 6, y - 15, 9.5, { style: head ? "bold" : "regular" });
    y -= h;
  }
  d.y = y - 6;
  return await doc.save();
}

// ---------- Student versions (IEP) ----------

// One student handout per version: the same lesson, with only the supports
// that version's students need, printed on the page. No names and no "IEP"
// label: the page says "Version B". Who gets which is on Mr. Farbod's Mac.
const has = (profile: any, type: string) => profile.accommodations.includes(type);

function blankChart(d: Doc, box = 20) {
  // ones | dot | tenths | hundredths | thousandths, each label over its box
  const gap = 8, x0 = d.innerX + 14;
  const cols = [
    { label: "ones", w: box * 2 },
    { label: "", w: 10, dot: true },
    { label: "tenths", w: box },
    { label: "hundredths", w: box },
    { label: "thousandths", w: box },
  ];
  const xs: number[] = [];
  let x = x0;
  for (const c of cols) {
    xs.push(x);
    x += c.w + (c.dot ? 0 : c.label === "ones" ? 0 : 34);
  }
  d.ensure(3 * (box + 6) + 26);
  cols.forEach((c, i) => c.label && d.text(c.label, xs[i] + (c.w - widthOf(d.f, c.label, 7.5)) / 2, d.y - 9, 7.5, { color: GRAY }));
  d.y -= 14;
  for (let r = 0; r < 3; r++) {
    cols.forEach((c, i) => {
      if (c.dot) d.text("•", xs[i] + 2, d.y - 15, 10);
      else d.rect(xs[i], d.y, c.w, box, { border: GRAY, width: 0.6 });
    });
    d.y -= box + 6;
  }
  d.line(x0 - 4, d.y + 3, x + 4, d.y + 3, BLACK, 0.8);
  d.y -= 8;
}

async function iepHandoutPdf(fonts: FontBytes, logoBytes: Uint8Array | null, plan: any, period: any, vocab: any[], profile: any, draft: boolean) {
  const doc = await PDFDocument.create();
  const f = await loadFonts(doc, fonts);
  const logo = logoBytes ? await doc.embedPng(logoBytes) : null;
  const d = new Doc(doc, f, { logo, draft, left: 42, right: 42, marginNotes: false });
  d.chant = chantOf(period);
  const sc = plan.iepScaffolds ?? { wordBank: [], items: [] };
  const big = has(profile, "read aloud");
  const size = big ? 12.5 : 10.5;
  const shorten = has(profile, "modified or shortened work");
  const chunk = has(profile, "chunked steps");
  const visual = has(profile, "visual supports or manipulatives");
  const frames = has(profile, "sentence frames");
  const fewer = has(profile, "reduced answer choices");
  const spanish = has(profile, "language support (Spanish or other)");
  nameLine(d, plan.date);
  d.para(plan.title, { style: "bold", size: 13, center: true, gap: 2 });
  d.para(`Version ${profile.label}`, { size: 9, center: true, color: GRAY, gap: 8 });
  // What this version gives the student, in kid words
  const notes: string[] = [];
  if (has(profile, "extended time")) notes.push("Take your time. You have extra time today.");
  if (big) notes.push("You can ask for any problem to be read aloud.");
  if (has(profile, "calculator or multiplication chart")) notes.push("You may use a calculator to CHECK your answer.");
  if (has(profile, "check for understanding and repeat directions")) notes.push("Show your teacher after problem 2, then keep going.");
  if (shorten) notes.push("Do the problems on this page. Early Finishers are a bonus.");
  if (notes.length) {
    d.openBox("For you today", "");
    for (const n of notes) d.para("• " + n, { size, gap: 3 });
    d.closeBox();
  }
  // Steps and word bank
  d.openBox("Thinking steps", "Use them on every problem.");
  d.para((period.thinkingSteps ?? []).join("  →  "), { style: "bold", size: size + 0.5, gap: 4 });
  d.closeBox();
  const words = sc.wordBank?.length ? sc.wordBank : vocab.slice(0, 6).map((w: any) => ({ term: w.term, termEs: w.termEs }));
  if (has(profile, "word bank or vocabulary support") || spanish) {
    d.openBox("Word bank", spanish ? "Words for today, in English and Spanish." : "Words you can use today.");
    d.para(words.map((w: any) => (spanish ? `${w.term} (${w.termEs})` : w.term)).join("   ·   "), { size, gap: 4 });
    d.closeBox();
  }
  // A support is printed only if its first words match this problem. The AI
  // once numbered them wrong (2026-11-14), so position alone isn't trusted.
  const norm = (t: string) => t.toLowerCase().replace(/[^a-z0-9.]+/g, " ").trim();
  const scFor = (section: string, i: number) => {
    const prompt = norm(plan[section]?.[i]?.prompt ?? "");
    const fits = (x: any) => x.problemStart && prompt.startsWith(norm(x.problemStart).split(" ").slice(0, 4).join(" "));
    return sc.items?.find((x: any) => x.section === section && fits(x)) ?? sc.items?.find((x: any) => fits(x)) ?? null;
  };
  const SECT: Array<[string, string]> = [["doNow", "Do Now"], ["weDo", "We Do"], ["youDo", "You Do"], ["exitTicket", "Exit Ticket"], ["earlyFinishers", "Early Finishers"]];
  let n = 0;
  for (const [key, label] of SECT) {
    let items: Item[] = plan[key] ?? [];
    if (!items.length) continue;
    if (shorten && key === "youDo") items = items.slice(0, Math.max(2, Math.ceil(items.length * 0.6)));
    if (shorten && key === "exitTicket") items = items.slice(0, Math.max(2, Math.ceil(items.length * 0.6)));
    if (shorten && key === "earlyFinishers") continue;
    d.newPage();
    d.openBox(label, key === "youDo" ? "Do these on your own. Use the thinking steps." : key === "exitTicket" ? "Show what you learned today." : "");
    items.forEach((raw, i) => {
      n++;
      let it = raw;
      if (fewer && it.choices.length > 2) {
        const right = it.choices.find((c) => it.answer.includes(c.replace(/^[A-D][.)]\s*/, "").trim())) ?? it.choices[0];
        const other = it.choices.find((c) => c !== right) ?? "";
        it = { ...it, choices: [right, other].sort() };
      }
      d.ensure(d.heightOf(`${i + 1}.  ${it.prompt}`, size, d.innerW) + 40);
      d.para(`${i + 1}.  ${cleanPrompt(it, false)}`, { size, gap: 3 });
      for (const c of it.choices) d.para(`○  ${c}`, { x: d.innerX + 16, size, gap: 1 });
      const s = scFor(key, plan[key].indexOf(raw));
      if (s?.hint) d.para(`Hint: ${s.hint}`, { size: size - 0.5, color: BLUE, x: d.innerX + 14, gap: 2 });
      if ((chunk || visual) && s?.started) d.para(`Started for you: ${s.started}`, { size: size - 0.5, style: "hand", color: INK, x: d.innerX + 14, gap: 3 });
      if (visual) blankChart(d);
      if (chunk) {
        for (const step of period.thinkingSteps ?? []) d.para(`☐  ${step}`, { size: size - 0.5, x: d.innerX + 14, gap: 1 });
      }
      d.y -= Math.max(36, Math.min(Math.max(it.workLines, 3), 8) * (big ? 14 : 11));
      if (frames) {
        d.para(s?.frame || "I know this because ________________________________.", { size: size - 0.5, x: d.innerX + 14, gap: 4 });
      }
      if (has(profile, "check for understanding and repeat directions") && n === 2) d.para("✓  Stop here and show your teacher.", { style: "bold", size, color: GREEN, gap: 4 });
      d.y -= 8;
    });
    d.closeBox();
  }
  if (has(profile, "breaks")) {
    d.ensure(70);
    d.openBox("Break card", "Cut out and hold it up when you need a short break.");
    d.para("I need a 2-minute break, please.", { style: "bold", size: 13, gap: 4 });
    d.closeBox();
  }
  return await doc.save();
}

// One double-sided page per student (Farbod, 2026-11-14): the front has
// their supports and the You Do, the back the Exit Ticket. Built per
// version, with no name: the name is stamped on Farbod's Mac
// (scripts/local/print-iep-sheets.mjs). Problems are dropped from the end
// until it fits on exactly two pages.
async function supportSheetOnce(fonts: FontBytes, plan: any, period: any, vocab: any[], profile: any, draft: boolean, nYou: number, nExit: number) {
  const doc = await PDFDocument.create();
  const f = await loadFonts(doc, fonts);
  const d = new Doc(doc, f, { logo: null, draft, left: 40, right: 40, marginNotes: false });
  d.chant = chantOf(period);
  const sc = plan.iepScaffolds ?? { wordBank: [], items: [] };
  const big = has(profile, "read aloud");
  const size = big ? 11.5 : 10;
  const chunk = has(profile, "chunked steps");
  const visual = has(profile, "visual supports or manipulatives");
  const frames = has(profile, "sentence frames");
  const fewer = has(profile, "reduced answer choices");
  const spanish = has(profile, "language support (Spanish or other)");
  // The top line: the name is stamped into this space on Farbod's Mac
  d.text("Name:", d.o.left, d.y - 12, 11, { style: "bold" });
  d.line(d.o.left + 40, d.y - 14, d.o.left + 300, d.y - 14, BLACK, 0.6);
  d.text(`${WD(plan.date)} ${md(plan.date)} · Version ${profile.label}`, W - d.o.right - 120, d.y - 12, 9, { color: GRAY });
  d.y -= 24;
  d.para(plan.title.replace(/^6th Grade Math:\s*/, ""), { style: "bold", size: 12, gap: 4 });
  const notes: string[] = [];
  if (has(profile, "extended time")) notes.push("Take your time: you have extra time.");
  if (big) notes.push("Ask to have any problem read aloud.");
  if (has(profile, "calculator or multiplication chart")) notes.push("Use a calculator to CHECK.");
  if (has(profile, "check for understanding and repeat directions")) notes.push("Show your teacher after problem 1.");
  if (has(profile, "modified or shortened work")) notes.push("Just these problems today.");
  if (notes.length) d.para(notes.join("   ·   "), { size: size - 0.5, color: BLUE, gap: 4 });
  d.para(`Steps: ${(period.thinkingSteps ?? []).join(" → ")}`, { style: "bold", size, gap: 3 });
  const words = sc.wordBank?.length ? sc.wordBank : vocab.slice(0, 6).map((w: any) => ({ term: w.term, termEs: w.termEs }));
  if (has(profile, "word bank or vocabulary support") || spanish) d.para(`Word bank: ${words.map((w: any) => (spanish ? `${w.term} (${w.termEs})` : w.term)).join(" · ")}`, { size: size - 0.5, gap: 6 });
  // A support is printed only if its first words match this problem. The AI
  // once numbered them wrong (2026-11-14), so position alone isn't trusted.
  const norm = (t: string) => t.toLowerCase().replace(/[^a-z0-9.]+/g, " ").trim();
  const scFor = (section: string, i: number) => {
    const prompt = norm(plan[section]?.[i]?.prompt ?? "");
    const fits = (x: any) => x.problemStart && prompt.startsWith(norm(x.problemStart).split(" ").slice(0, 4).join(" "));
    return sc.items?.find((x: any) => x.section === section && fits(x)) ?? sc.items?.find((x: any) => fits(x)) ?? null;
  };
  const section = (key: string, label: string, n: number) => {
    const items: Item[] = (plan[key] ?? []).slice(0, n);
    if (!items.length) return;
    d.openBox(label, "");
    items.forEach((raw, i) => {
      let it = raw;
      if (fewer && it.choices.length > 2) {
        const right = it.choices.find((c) => it.answer.includes(c.replace(/^[A-D][.)]\s*/, "").trim())) ?? it.choices[0];
        it = { ...it, choices: [right, it.choices.find((c) => c !== right) ?? ""].sort() };
      }
      d.para(`${i + 1}.  ${cleanPrompt(it, false)}`, { size, gap: 2 });
      for (const c of it.choices) d.para(`○  ${c}`, { x: d.innerX + 14, size, gap: 1 });
      const s = scFor(key, i);
      if (s?.hint) d.para(`Hint: ${s.hint}`, { size: size - 1, color: BLUE, x: d.innerX + 12, gap: 1 });
      if ((chunk || visual) && s?.started) d.para(`Started for you: ${s.started}`, { size: size - 1, style: "hand", color: INK, x: d.innerX + 12, gap: 2 });
      if (visual) blankChart(d, 15);
      if (chunk) d.para((period.thinkingSteps ?? []).map((t: string) => `☐ ${t}`).join("   "), { size: size - 1.5, x: d.innerX + 12, gap: 2 });
      d.y -= 30;
      if (frames) d.para(s?.frame || "I know this because ____________________________.", { size: size - 1, x: d.innerX + 12, gap: 2 });
      d.y -= 4;
    });
    d.closeBox();
  };
  section("youDo", "You Do", nYou);
  d.newPage();
  section("exitTicket", "Exit Ticket", nExit);
  if (has(profile, "breaks")) {
    d.ensure(40);
    d.para("✋  Break card: I need a 2-minute break, please.", { style: "bold", size: 11, gap: 2 });
  }
  return { bytes: await doc.save(), pages: doc.getPageCount() };
}

async function supportSheetPdf(fonts: FontBytes, plan: any, period: any, vocab: any[], profile: any, draft: boolean) {
  const shorten = has(profile, "modified or shortened work");
  let nYou = Math.min(plan.youDo?.length ?? 0, shorten ? 2 : 3);
  let nExit = Math.min(plan.exitTicket?.length ?? 0, shorten ? 2 : 3);
  for (;;) {
    const r = await supportSheetOnce(fonts, plan, period, vocab, profile, draft, nYou, nExit);
    if (r.pages <= 2 || (nYou <= 1 && nExit <= 1)) {
      if (r.pages === 2) return r.bytes;
      // Always exactly two pages, so double-sided printing lines up
      const doc = await PDFDocument.load(r.bytes);
      while (doc.getPageCount() < 2) doc.addPage([W, H]);
      while (doc.getPageCount() > 2) doc.removePage(doc.getPageCount() - 1);
      return await doc.save();
    }
    if (nYou >= nExit && nYou > 1) nYou--;
    else if (nExit > 1) nExit--;
    else nYou--;
  }
}

// Every question Farbod approved on This week, solved, in one file: the
// "approved file". Grouped by day, numbered as on the handouts.
const SECTION_NAME: Record<string, string> = { youDo: "You Do", exitTicket: "Exit Ticket", homework: "Homework" };
async function approvedPdf(fonts: FontBytes, logoBytes: Uint8Array | null, period: any, items: Array<{ date: string; section: string; number: number; item: Item }>) {
  const doc = await PDFDocument.create();
  const f = await loadFonts(doc, fonts);
  const logo = logoBytes ? await doc.embedPng(logoBytes) : null;
  const d = new Doc(doc, f, { logo, draft: false, left: 42, right: 42, marginNotes: false });
  d.chant = chantOf(period);
  d.para(`Approved questions: ${period.lessonTitle ?? period.title}`, { style: "bold", size: 13, center: true, gap: 2 });
  d.para(`${period.standardCode ?? ""} · ${md(period.startDate)} to ${md(period.endDate)} · ${items.length} approved by Mr. Farbod`, { size: 10, center: true, color: GRAY, gap: 8 });
  for (const date of [...new Set(items.map((x) => x.date))].sort()) {
    const day = items.filter((x) => x.date === date);
    d.openBox(`${DAYNAME(date)} ${md(date)}`, `${day.length} question${day.length === 1 ? "" : "s"}`);
    for (const x of day) {
      d.para(`${SECTION_NAME[x.section] ?? x.section} ${x.number}`, { style: "bold", size: 9.5, color: GRAY, gap: 1 });
      problem(d, x.number, x.item, true, x.section === "homework");
    }
    d.closeBox();
  }
  return await doc.save();
}

export const makeDocuments = internalAction({
  args: { jobId: v.id("jobs"), periodId: v.id("planningPeriods") },
  handler: async (ctx, { jobId, periodId }) => {
    try {
      let data = await ctx.runQuery(internal.planning.documentContext, { periodId });
      if (!data) throw new Error("That period doesn't exist.");
      // The exemplar's margin notes: written once per day by the AI, then reused.
      const needs = await ctx.runQuery(internal.planning.classSummaryInternal, {});
      await Promise.all(
        data.plans
          .filter((p: any) => !p.teacherNotes || (needs?.accommodations?.length && !p.iepSupports))
          .map(async (p: any) => {
            const notesJobId = await ctx.runMutation(internal.planning.notesJob, { planId: p._id });
            await ctx.runAction(internal.aiPlan.annotateDay, { jobId: notesJobId, planId: p._id });
          }),
      );
      // Student versions (IEP): hints and word banks, written once per day
      const versions = needs?.profiles ?? [];
      if (versions.length) {
        await Promise.all(
          data.plans
            .filter((p: any) => !p.iepScaffolds)
            .map(async (p: any) => {
              const sj = await ctx.runMutation(internal.review.scaffoldJob, { planId: p._id });
              await ctx.runAction(internal.aiPlan.scaffoldDay, { jobId: sj, planId: p._id });
            }),
        );
      }
      data = (await ctx.runQuery(internal.planning.documentContext, { periodId }))!;
      const ok = await ctx.runQuery(internal.review.approvals, { periodId });
      const approvedFile = (plan: any, kind: string, profile = "") => !!ok[`${plan._id}:${kind}:${profile}`];
      const fonts: FontBytes = {};
      try {
        const keys = Object.keys(FONT_URLS) as Array<keyof typeof FONT_URLS>;
        const bytes = await Promise.all(keys.map((k) => fetchBytes(FONT_URLS[k])));
        keys.forEach((k, i) => (fonts[k] = bytes[i]));
      } catch {
        // Standard fonts are used instead.
      }
      let qr: Uint8Array | null = null;
      try {
        qr = await fetchBytes(QR_URL);
      } catch {}
      const logoId = await ctx.runQuery(internal.planning.logoStorage, {});
      const logoBlob = logoId ? await ctx.storage.get(logoId) : null;
      const logo = logoBlob ? new Uint8Array(await logoBlob.arrayBuffer()) : null;

      const { period, plans, vocab } = data;
      const made: Array<{ date?: string; folder?: string; kind: any; fileName: string; storageId: Id<"_storage">; approved: boolean; profile?: string }> = [];
      const zipAll: Record<string, Uint8Array> = {};
      const lesson = lessonNo(plans[0]?.title ?? "");
      const weekFolder = `Lesson ${lesson} week ${period.startDate.slice(5)} to ${period.endDate.slice(5)}`;
      for (const plan of plans) {
        const tag = `${Number(plan.date.slice(5, 7))}_${Number(plan.date.slice(8, 10))}`; // like his "11_9"
        const folder = `${plan.date.slice(5)} ${WD(plan.date)}`; // "11-09 Mon"
        const approved = plan.status === "approved";
        // Each PDF says DRAFT until Mr. Farbod approves that file.
        const files: Array<[string, any, Uint8Array, boolean, string?]> = [
          [`${tag} Student Handout.pdf`, "handout", await handoutPdf(fonts, logo, plan, period, vocab, false, !approvedFile(plan, "handout")), approvedFile(plan, "handout")],
          [`${tag}_Exemplar.pdf`, "exemplar", await handoutPdf(fonts, logo, plan, period, vocab, true, !approvedFile(plan, "exemplar")), approvedFile(plan, "exemplar")],
        ];
        if (plan.homework.length) {
          files.push([`${tag} HW.pdf`, "homework", await homeworkPdf(fonts, logo, plan, period, false, qr, !approvedFile(plan, "homework")), approvedFile(plan, "homework")]);
          files.push([`${tag}_HW_Answers.pdf`, "homework_key", await homeworkPdf(fonts, logo, plan, period, true, qr, !approvedFile(plan, "homework_key")), approvedFile(plan, "homework_key")]);
        }
        for (const pr of versions) {
          const okv = approvedFile(plan, "iep_version", pr.label);
          files.push([`Support sheets (IEP)/${tag} Support sheet - Version ${pr.label}.pdf`, "iep_handout", await supportSheetPdf(fonts, plan, period, vocab, pr, !okv), okv, pr.label]);
        }
        const dayZip: Record<string, Uint8Array> = {};
        for (const [name, kind, bytes, fileOk, profile] of files) {
          const storageId = await ctx.storage.store(new Blob([Buffer.from(bytes)], { type: "application/pdf" }));
          made.push({ date: plan.date, folder, kind, fileName: name.split("/").pop()!, storageId, approved: fileOk, ...(profile ? { profile } : {}) });
          dayZip[`${folder}/${name}`] = bytes;
          zipAll[`${weekFolder}/${folder}/${name}`] = bytes;
        }
        const z = zipSync(dayZip, { level: 6 });
        made.push({ date: plan.date, folder, kind: "day_zip", fileName: `${folder}.zip`, storageId: await ctx.storage.store(new Blob([Buffer.from(z)], { type: "application/zip" })), approved });
      }
      const approvedItems = (data as any).approvedItems ?? [];
      if (approvedItems.length) {
        const bytes = await approvedPdf(fonts, logo, period, approvedItems);
        const name = "Approved questions.pdf";
        made.push({ kind: "approved_questions", fileName: name, storageId: await ctx.storage.store(new Blob([Buffer.from(bytes)], { type: "application/pdf" })), approved: true });
        zipAll[`${weekFolder}/${name}`] = bytes;
      }
      const all = zipSync(zipAll, { level: 6 });
      made.push({
        kind: "week_zip",
        fileName: `${weekFolder}.zip`,
        storageId: await ctx.storage.store(new Blob([Buffer.from(all)], { type: "application/zip" })),
        approved: plans.length > 0 && plans.every((p: any) => p.status === "approved"),
      });
      await ctx.runMutation(internal.planning.saveDocuments, { periodId, docs: made });
      const pdfs = made.filter((m) => m.kind !== "day_zip" && m.kind !== "week_zip").length;
      await ctx.runMutation(internal.jobs.finish, { jobId, status: "done", message: `${pdfs} PDFs in ${plans.length} day folders, ready to download.` });
    } catch (e) {
      console.error("PDF build failed:", e instanceof Error ? e.stack : String(e));
      await ctx.runMutation(internal.jobs.finish, { jobId, status: "failed", message: "The PDFs couldn't be made. Try again." });
    }
  },
});
