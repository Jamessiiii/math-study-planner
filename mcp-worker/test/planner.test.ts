import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import {
  addDays, allTopics, currentTopicForDomain, dayIdOf, ensureOverride, mondayOf, normalizePlanning,
  resolveWeek, todayInZone, weekKeyFor, weekSessions,
} from "../src/planner";

process.env.TZ = "America/Guadeloupe";

// Loads the real PWA (data.js + app.js) in a sandbox to compare behaviours.
function loadApp(storage: Record<string, string> = {}) {
  const store = new Map(Object.entries(storage));
  const window: Record<string, unknown> = { addEventListener: () => {} };
  const context: Record<string, unknown> = {
    window,
    document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
    localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) },
    navigator: {},
    console,
    Intl,
    Date,
    Math,
    JSON,
  };
  vm.createContext(context);
  vm.runInContext(readFileSync(new URL("../../data.js", import.meta.url), "utf8"), context);
  Object.assign(context, window);
  const app = readFileSync(new URL("../../app.js", import.meta.url), "utf8").replace(/initControls\(\);\s*render\(\);\s*$/, "");
  vm.runInContext(`${app}\nthis.__app = { normalizePlanning, planningWeekForStart, getCurrentWeekKey, parseLocalDate, allTopics, currentTopicForDomain, state };`, context);
  return context.__app as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
}

const strip = (week: any) => JSON.parse(JSON.stringify({ label: week.label, summary: week.summary, days: week.days })); // eslint-disable-line @typescript-eslint/no-explicit-any

describe("dates and A/B parity", () => {
  it("anchors 2026-06-15 as week A and alternates", () => {
    expect(weekKeyFor("2026-06-15")).toBe("A");
    expect(weekKeyFor("2026-06-24")).toBe("B");
    expect(weekKeyFor("2026-06-29")).toBe("A");
    expect(weekKeyFor("2026-06-08")).toBe("B");
    expect(mondayOf("2026-12-06")).toBe("2026-11-30");
    expect(dayIdOf("2026-12-01")).toBe("tue");
  });

  it("matches app.js getCurrentWeekKey over two years", () => {
    const app = loadApp();
    for (let d = "2026-01-05"; d < "2028-01-01"; d = addDays(d, 7)) {
      expect(weekKeyFor(d)).toBe(app.getCurrentWeekKey(app.parseLocalDate(d)));
    }
  });
});

describe("planning resolution matches the PWA", () => {
  const today = todayInZone();
  const thisMonday = mondayOf(today);
  const rawPlanning = {
    weeks: {
      A: { label: "Semaine A", summary: "perso", days: [{ id: "mon", domainId: "info", enabled: true, slotsByDomain: { info: [{ id: "x1", start: "08:00", end: "10:00", label: "Tôt" }] }, sportSlots: [{ id: "bike-1", activityType: "bike", label: "Vélo", start: "17:00", end: "18:00" }] }] },
    },
    overrides: {
      [addDays(thisMonday, 14)]: { weekKey: weekKeyFor(addDays(thisMonday, 14)), label: "x", summary: "override", days: [{ id: "tue", domainId: "proba", enabled: false }] },
    },
  };

  it("normalizePlanning is identical to app.js", () => {
    const app = loadApp();
    expect(JSON.parse(JSON.stringify(normalizePlanning(rawPlanning)))).toEqual(JSON.parse(JSON.stringify(app.normalizePlanning(rawPlanning))));
    expect(JSON.parse(JSON.stringify(normalizePlanning(undefined)))).toEqual(JSON.parse(JSON.stringify(app.normalizePlanning(undefined))));
  });

  it("resolveWeek is identical to app.js planningWeekForStart for past, current, future and override weeks", () => {
    const app = loadApp({ "math-study-planner-state-v3:settings": JSON.stringify({ planning: rawPlanning }) });
    const planning = normalizePlanning(rawPlanning);
    for (const offset of [-21, -7, 0, 7, 14, 21, 28, 35]) {
      const monday = addDays(thisMonday, offset);
      const ours = resolveWeek(planning, monday, thisMonday);
      const theirs = app.planningWeekForStart(app.parseLocalDate(monday));
      expect(strip(ours)).toEqual(strip(theirs));
    }
  });

  it("current chapter per domain matches app.js", () => {
    const progress = Object.fromEntries(allTopics().filter((t) => t.domainId === "maths").slice(0, 7).map((t) => [t.id, { status: "done" }]));
    const app = loadApp({ "math-study-planner-state-v3": JSON.stringify({ progress, activity: [], history: [] }) });
    for (const d of ["maths", "proba", "info"]) {
      expect(currentTopicForDomain(d, progress)?.id).toBe(app.currentTopicForDomain(d)?.id);
    }
    expect(allTopics()).toHaveLength(139);
  });

  it("weekSessions builds app-compatible session ids", () => {
    const planning = normalizePlanning(rawPlanning);
    const monday = "2026-06-15"; // week A in the past → base template
    const days = weekSessions(resolveWeek(planning, monday, thisMonday), monday, planning, {});
    expect(days[0].sessions.map((s) => s.sessionId)).toEqual(["2026-06-15-mon-x1", "2026-06-15-mon-bike-1"]);
    expect(days[0].sessions[1].kind).toBe("velo");
  });

  it("ensureOverride copies the resolved week once", () => {
    const planning = normalizePlanning(rawPlanning);
    const monday = addDays(thisMonday, 7);
    const first = ensureOverride(planning, monday, thisMonday);
    const second = ensureOverride(planning, monday, thisMonday);
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(planning.overrides[monday].weekKey).toBe(weekKeyFor(monday));
  });
});
