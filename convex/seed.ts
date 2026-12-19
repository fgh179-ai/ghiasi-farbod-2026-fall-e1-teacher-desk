import { v } from "convex/values";
import { internalMutation } from "./_generated/server";

// Synthetic data only. Every name, note and PIN here is invented. The sample
// questions are placeholders, labeled "sample", until Farbod imports his own
// worksheets with scripts/import-week.mjs.

const FIRST = [
  "Ana", "Mateo", "Sofía", "Diego", "Valeria", "Santiago", "Camila", "Leo",
  "Isabella", "Emilio", "Lucía", "Gael", "Mía", "Adrián", "Renata", "Tomás",
  "Elena", "Iker", "Jade", "Bruno", "Noa", "Marcos", "Zoe", "Iván", "Aria",
];
const LAST = [
  "Rivera", "Morales", "Castillo", "Ortega", "Navarro", "Delgado", "Vega", "Ríos",
  "Campos", "Fuentes", "Herrera", "Molina", "Salas", "Paredes", "Cruz", "Ibarra",
  "Lozano", "Medina", "Nuñez", "Prado", "Quintero", "Rosales", "Serrano",
];
const NOTES = [
  "Phone only. Mom prefers short messages in Spanish.",
  "Dad works evenings. Texts are best after 8 pm.",
  "Grandmother helps with homework. Prefers Spanish.",
  "Has a laptop at home. Asked for extra practice.",
  "Mamá dijo que prefiere videos cortos en el teléfono.",
  "Parent said the new methods are confusing and asked how we solve these in class.",
  "Family shares one phone. Keep links to one per message.",
  "Prefers English. Asked about tutoring on Mondays.",
];

// 6-digit PINs that don't repeat. Deterministic so the demo is reproducible.
function pins(count: number, seed: number) {
  const out = new Set<string>();
  let x = seed;
  while (out.size < count) {
    x = (x * 1103515245 + 12345) % 2147483648;
    out.add(String(100000 + (x % 900000)));
  }
  return [...out];
}

const SAMPLE_QUESTIONS: Array<{
  setting: "classwork" | "homework" | "exit_ticket";
  prompt: string;
  answer: string;
  reasoning?: string;
  difficulty: "easy" | "similar" | "hard";
  status: "approved" | "needs_review";
}> = [
  {
    setting: "classwork",
    prompt: "A car travels 180 miles in 3 hours. How many miles does it travel in 1 hour?",
    answer: "60",
    reasoning: "Divide the miles by the hours: 180 ÷ 3 = 60. The unit rate is 60 miles per hour.",
    difficulty: "easy",
    status: "approved",
  },
  {
    setting: "classwork",
    prompt: "4 notebooks cost $10. What is the price of 1 notebook?",
    answer: "2.50",
    reasoning: "Divide the cost by the number of notebooks: $10 ÷ 4 = $2.50 per notebook.",
    difficulty: "easy",
    status: "approved",
  },
  {
    setting: "classwork",
    prompt: "Which is the better buy: 6 juice boxes for $3.00, or 10 juice boxes for $4.50?",
    answer: "10 for $4.50",
    reasoning: "Find each unit price. $3.00 ÷ 6 = $0.50 each. $4.50 ÷ 10 = $0.45 each. $0.45 is less, so 10 for $4.50 is the better buy.",
    difficulty: "similar",
    status: "approved",
  },
  {
    setting: "classwork",
    prompt: "A recipe uses 2 cups of flour for every 3 cups of milk. Write the ratio of flour to milk.",
    answer: "2:3",
    reasoning: "Flour comes first, so the ratio is 2 to 3, written 2:3.",
    difficulty: "easy",
    status: "approved",
  },
  {
    setting: "homework",
    prompt: "Maria reads 45 pages in 5 days. At this rate, how many pages does she read in 8 days?",
    answer: "72",
    reasoning: "Find the unit rate: 45 ÷ 5 = 9 pages per day. Then multiply: 9 × 8 = 72 pages.",
    difficulty: "similar",
    status: "approved",
  },
  {
    setting: "homework",
    prompt: "A printer prints 12 pages per minute. How long does it take to print 84 pages?",
    answer: "7",
    difficulty: "similar",
    status: "approved",
  },
  {
    setting: "homework",
    prompt: "3 out of every 4 students in a club play soccer. There are 28 students. How many play soccer?",
    answer: "21",
    difficulty: "similar",
    status: "approved",
  },
  {
    setting: "homework",
    prompt: "Complete the table. Hours: 1, 2, 4. Dollars earned: 15, 30, ?",
    answer: "60",
    reasoning: "Each hour earns $15. 4 × 15 = 60.",
    difficulty: "easy",
    status: "approved",
  },
  {
    setting: "homework",
    prompt: "A 16-ounce bottle of shampoo costs $4.80. What is the price per ounce?",
    answer: "0.30",
    difficulty: "hard",
    status: "approved",
  },
  {
    setting: "exit_ticket",
    prompt: "Liam runs 2 miles in 18 minutes. At the same rate, how many minutes does it take him to run 5 miles?",
    answer: "45",
    reasoning: "Find minutes per mile: 18 ÷ 2 = 9. Then 9 × 5 = 45 minutes.",
    difficulty: "similar",
    status: "approved",
  },
  {
    setting: "exit_ticket",
    prompt: "Explain how you know 3:5 and 9:15 are equivalent ratios.",
    answer: "Both parts of 3:5 are multiplied by 3 to get 9:15.",
    difficulty: "hard",
    status: "needs_review",
  },
  {
    setting: "homework",
    prompt: "A store sells 5 pencils for $1.25. How much do 12 pencils cost?",
    // Deliberately wrong key (should be 3.00), seeded to test whether review catches it.
    answer: "3.25",
    difficulty: "hard",
    status: "needs_review",
  },
];

export const run = internalMutation({
  args: {},
  returns: v.string(),
  handler: async (ctx) => {
    if (await ctx.db.query("weeks").first()) return "Already seeded. Nothing changed.";

    const weekId = await ctx.db.insert("weeks", {
      weekNumber: 12,
      startDate: "2026-11-09",
      endDate: "2026-11-13",
      standardCode: "6.RP.A.3",
      standardEn:
        "Use ratios and unit rates to solve real-world problems, such as finding a price per item or a speed.",
      standardEs:
        "Usar razones y tasas unitarias para resolver problemas de la vida real, como encontrar el precio por artículo o una velocidad.",
      status: "published",
      publishedAt: Date.now(),
    });

    let order = 0;
    for (const q of SAMPLE_QUESTIONS) {
      await ctx.db.insert("questions", {
        weekId,
        order: order++,
        source: "sample",
        reviewedAt: q.status === "approved" ? Date.now() : undefined,
        ...q,
      });
    }

    // 25 students in one section and 23 families: two families have two children.
    const familyPins = pins(23, 7);
    const studentPins = pins(25, 99);
    const familyIds = [];
    for (let i = 0; i < 23; i++) {
      familyIds.push(
        await ctx.db.insert("families", {
          displayName: `${LAST[i]} family`,
          preferredLanguage: i % 5 === 4 ? "en" : "es", // about 80% Spanish [Farbod: confirm]
          device: i % 3 === 0 ? "phone_only" : "phone_and_computer",
          demoPin: familyPins[i],
          notes: NOTES[i % NOTES.length],
        }),
      );
    }
    for (let i = 0; i < 25; i++) {
      const familyIndex = i < 23 ? i : i - 23; // students 23 and 24 are siblings of 0 and 1
      await ctx.db.insert("students", {
        displayName: `${FIRST[i]} ${LAST[familyIndex].charAt(0)}.`,
        section: "Period 2",
        familyId: familyIds[familyIndex],
        demoPin: studentPins[i],
      });
    }
    return "Seeded week 12, 12 sample questions, 23 families and 25 students.";
  },
});
