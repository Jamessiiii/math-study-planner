// Planning logic ported from the PWA (app.js) so the MCP resolves weeks exactly like the app.
// Pure functions over plain JSON; dates are civil dates "YYYY-MM-DD" in America/Guadeloupe.
import catalogJson from "./catalog.json";

export const TIME_ZONE = "America/Guadeloupe";
export const WEEK_ANCHOR = "2026-06-15"; // Monday of a week A
export const MAX_COURSE_SLOTS_PER_DAY = 4;
export const MAX_SPORT_SLOTS_PER_DAY = 8;
export const DAY_DEFS = [
  { id: "mon", label: "Lun", longLabel: "Lundi" },
  { id: "tue", label: "Mar", longLabel: "Mardi" },
  { id: "wed", label: "Mer", longLabel: "Mercredi" },
  { id: "thu", label: "Jeu", longLabel: "Jeudi" },
  { id: "fri", label: "Ven", longLabel: "Vendredi" },
  { id: "sat", label: "Sam", longLabel: "Samedi" },
  { id: "sun", label: "Dim", longLabel: "Dimanche" },
] as const;
export const DEFAULT_WEEKLY_GOALS = { chapters: 4, minutes: 600 };
export const STATUS_LABELS: Record<string, string> = { todo: "A faire", active: "En cours", done: "Fait", review: "A revoir" };
export const MASTERY_LABELS = ["Non evalue", "Lu", "Compris", "Exercices", "Maitrise"];

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface Slot { id: string; label: string; start: string; end: string; domainId?: string }
export interface SportSlot { id: string; activityType: "sport" | "bike"; label: string; start: string; end: string }
export interface Day {
  id: string; label: string; longLabel: string; domainId: string; enabled: boolean;
  slots: Slot[]; slotsByDomain: Record<string, Slot[]>; sportSlots: SportSlot[];
}
export interface Week { label: string; summary: string; days: Day[]; weekKey?: "A" | "B" }
export interface Planning { weeks: { A: Week; B: Week }; slots: Slot[]; overrides: Record<string, Week> }

export interface Catalog {
  domains: { id: string; title: string; shortTitle: string; programIds: string[] }[];
  programs: { id: string; title: string; blocks: { title: string; items: { id: string; title: string; summary?: string; hours?: number; sequence?: number }[] }[] }[];
  weekTemplates: Record<string, { label: string; summary: string; days: { id: string; domainId: string }[] }>;
  sessionSlots: { id: string; label: string; start: string; end: string }[];
}
export const catalog = catalogJson as Catalog;

// --------------------------------------------------------------------------- dates

export function todayInZone(now = new Date(), timeZone = TIME_ZONE): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

export function nowMinutesInZone(now = new Date(), timeZone = TIME_ZONE): number {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value || 0);
  return get("hour") * 60 + get("minute");
}

const DAY_MS = 86_400_000;
function utc(date: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`Date invalide : ${date} (format attendu AAAA-MM-JJ)`);
  const ms = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(ms)) throw new Error(`Date invalide : ${date}`);
  return ms;
}
export function addDays(date: string, days: number): string {
  return new Date(utc(date) + days * DAY_MS).toISOString().slice(0, 10);
}
export function mondayOf(date: string): string {
  const dow = (new Date(utc(date)).getUTCDay() + 6) % 7;
  return addDays(date, -dow);
}
export function dayIdOf(date: string): string {
  return DAY_DEFS[(new Date(utc(date)).getUTCDay() + 6) % 7].id;
}
export function weekKeyFor(date: string): "A" | "B" {
  const distance = Math.floor((utc(mondayOf(date)) - utc(mondayOf(WEEK_ANCHOR))) / (7 * DAY_MS));
  return Math.abs(distance % 2) === 0 ? "A" : "B";
}

// --------------------------------------------------------------------------- slots

export function minutesFromTime(value: string): number {
  const [h, m] = String(value || "").split(":").map(Number);
  return h * 60 + m;
}
export function isValidTime(value: string): boolean {
  if (!/^\d{2}:\d{2}$/.test(value)) return false;
  const [h, m] = value.split(":").map(Number);
  return h >= 0 && h <= 23 && m >= 0 && m <= 59;
}
export function slotTimeRange(slot: { start?: string; end?: string }) {
  const start = minutesFromTime(slot.start || "00:00");
  let end = minutesFromTime(slot.end || "00:00");
  if (Number.isFinite(start) && Number.isFinite(end) && end <= start) end = 24 * 60;
  return { start, end };
}
function normalizeTextKey(value: unknown): string {
  return String(value || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();
}
function isAutomaticCourseSlotLabel(label: string) {
  return ["matin", "apres-midi", "apres midi", "soir"].includes(normalizeTextKey(label));
}
export function slotPeriodLabel(slot: { label?: string; start?: string }) {
  const label = String(slot?.label || "").toLowerCase();
  const start = minutesFromTime(slot?.start || "");
  if (label.includes("soir") || (Number.isFinite(start) && start >= 18 * 60)) return "Soir";
  if (label.includes("apres") || label.includes("après") || (Number.isFinite(start) && start >= 12 * 60)) return "Apres-midi";
  return "Matin";
}
function normalizedCourseSlotLabel(slot: Json, index: number) {
  if (slot?.label && !isAutomaticCourseSlotLabel(slot.label)) return slot.label;
  return slot?.start && slot?.end ? slotPeriodLabel(slot) : `Creneau ${index + 1}`;
}
export function activityTypeForSlot(slot: Json): "sport" | "bike" {
  if (slot?.activityType === "bike" || slot?.type === "bike") return "bike";
  return normalizeTextKey(slot?.label).includes("velo") ? "bike" : "sport";
}
function activityLabelForSlot(slot: Json) {
  return activityTypeForSlot(slot) === "bike" ? "Vélo" : "Sport";
}
function isActivitySlot(slot: Json) {
  return slot?.type === "sport" || slot?.type === "bike";
}
const compareSlotsByStart = (a: Json, b: Json) => slotTimeRange(a).start - slotTimeRange(b).start;

export function normalizeSlots(slots: Json, fallbackSlots: Json[] = []): Slot[] {
  const source = Array.isArray(slots) ? slots : fallbackSlots;
  return source
    .filter((slot: Json) => slot?.start && slot?.end && !isActivitySlot(slot))
    .sort(compareSlotsByStart)
    .slice(0, MAX_COURSE_SLOTS_PER_DAY)
    .map((slot: Json, index: number) => ({
      id: slot.id || `slot-${index + 1}`,
      ...(slot.domainId ? { domainId: String(slot.domainId) } : {}),
      label: normalizedCourseSlotLabel(slot, index),
      start: slot.start,
      end: slot.end,
    }));
}

export function normalizeSportSlots(slots: Json): SportSlot[] {
  const seen = new Set<string>();
  return (Array.isArray(slots) ? slots : [])
    .filter((slot: Json) => slot?.start && slot?.end)
    .sort(compareSlotsByStart)
    .slice(0, MAX_SPORT_SLOTS_PER_DAY)
    .map((slot: Json, index: number) => ({
      id: slot.id || `sport-${index + 1}`,
      activityType: activityTypeForSlot(slot),
      label: slot.label || activityLabelForSlot(slot),
      start: slot.start,
      end: slot.end,
    }))
    .filter((slot: SportSlot) => {
      const key = `${slot.id}-${slot.start}-${slot.end}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

export function slotConflict(slots: { id: string; start: string; end: string }[], candidate: { start: string; end: string }, ignoredSlotId: string | null = null) {
  const c = slotTimeRange(candidate);
  return slots.find((slot) => {
    if (slot.id === ignoredSlotId) return false;
    const r = slotTimeRange(slot);
    return c.start < r.end && c.end > r.start;
  }) || null;
}

// --------------------------------------------------------------------------- planning

const domainIds = () => catalog.domains.map((d) => d.id);

export function defaultPlanning(): Planning {
  const fallbackDomain = domainIds()[0] || "maths";
  const defaultSlots = normalizeSlots(catalog.sessionSlots || []);
  const weeks = {} as Planning["weeks"];
  (["A", "B"] as const).forEach((weekKey) => {
    const source = catalog.weekTemplates[weekKey] || { label: `Semaine ${weekKey}`, summary: "", days: [] };
    const sourceDays = new Map((source.days || []).map((day) => [day.id, day]));
    weeks[weekKey] = {
      label: source.label || `Semaine ${weekKey}`,
      summary: source.summary || "",
      days: DAY_DEFS.map((dayDef) => {
        const sourceDay = sourceDays.get(dayDef.id);
        return {
          ...dayDef,
          domainId: sourceDay?.domainId || fallbackDomain,
          enabled: Boolean(sourceDay),
          slots: defaultSlots.map((s) => ({ ...s })),
          slotsByDomain: Object.fromEntries(domainIds().map((id) => [id, defaultSlots.map((s) => ({ ...s }))])),
          sportSlots: [],
        };
      }),
    };
  });
  return { weeks, slots: defaultSlots.map((s) => ({ ...s })), overrides: {} };
}

function normalizePlanningWeek(savedWeek: Json, baseWeek: Week, legacySlots: Slot[], fallbackDomain: string): Week {
  const valid = new Set(domainIds());
  const savedDays = new Map((savedWeek?.days || []).map((day: Json) => [day.id, day]));
  return {
    label: baseWeek.label,
    summary: savedWeek?.summary || baseWeek.summary,
    days: DAY_DEFS.map((dayDef) => {
      const savedDay: Json = savedDays.get(dayDef.id);
      const baseDay: Json = baseWeek.days.find((d) => d.id === dayDef.id) || {};
      const domainId = valid.has(savedDay?.domainId) ? savedDay.domainId : baseDay.domainId || fallbackDomain;
      const daySlots = normalizeSlots(savedDay?.slots, legacySlots.length ? legacySlots : baseDay.slots);
      const savedSlotsByDomain = savedDay?.slotsByDomain || {};
      const migratedSportSlots = [
        ...(Array.isArray(savedDay?.sportSlots) ? savedDay.sportSlots : []),
        ...(Array.isArray(savedDay?.slots) ? savedDay.slots.filter(isActivitySlot) : []),
        ...Object.values(savedSlotsByDomain).filter(Array.isArray).flatMap((s: Json) => s.filter(isActivitySlot)),
      ];
      const slotsByDomain = Object.fromEntries(domainIds().map((id) => {
        const fallback = id === domainId ? daySlots : legacySlots.length ? legacySlots : baseDay.slots;
        return [id, normalizeSlots(savedSlotsByDomain[id], fallback)];
      }));
      return {
        ...dayDef,
        domainId,
        enabled: typeof savedDay?.enabled === "boolean" ? savedDay.enabled : Boolean(baseDay.enabled),
        slots: daySlots,
        slotsByDomain,
        sportSlots: normalizeSportSlots(migratedSportSlots),
      };
    }),
  };
}

// raw = { weeks: {A,B}, slots, overrides } as stored by the PWA (possibly partial).
export function normalizePlanning(raw: Json): Planning {
  const base = defaultPlanning();
  if (!raw || typeof raw !== "object") return base;
  const fallbackDomain = domainIds()[0] || "maths";
  const legacySlots = normalizeSlots(raw.slots, base.slots);
  const weeks = {} as Planning["weeks"];
  (["A", "B"] as const).forEach((k) => {
    weeks[k] = normalizePlanningWeek(raw.weeks?.[k] || {}, base.weeks[k], legacySlots, fallbackDomain);
  });
  const overrides: Record<string, Week> = {};
  Object.entries(raw.overrides || {}).forEach(([monday, savedWeek]: [string, Json]) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(monday)) return;
    const weekKey = savedWeek?.weekKey === "A" || savedWeek?.weekKey === "B" ? savedWeek.weekKey : weekKeyFor(monday);
    overrides[monday] = { ...normalizePlanningWeek(savedWeek, weeks[weekKey as "A" | "B"], legacySlots, fallbackDomain), weekKey };
  });
  return { weeks, slots: legacySlots.length ? legacySlots : base.slots, overrides };
}

export function cloneWeek(week: Week): Week {
  return {
    label: week.label,
    summary: week.summary || "",
    days: (week.days || []).map((day) => ({
      ...day,
      slots: normalizeSlots(day.slots, []),
      slotsByDomain: Object.fromEntries(Object.entries(day.slotsByDomain || {}).map(([id, s]) => [id, normalizeSlots(s, [])])),
      sportSlots: normalizeSportSlots(day.sportSlots),
    })),
  };
}

// Week shown by the app for the week starting `monday`, given the current week `todayMonday`.
export function resolveWeek(planning: Planning, monday: string, todayMonday: string): Week & { source: string } {
  const start = mondayOf(monday);
  const weekKey = weekKeyFor(start);
  const override = planning.overrides[start];
  if (override) return { ...override, weekKey, source: "override" };
  if (start <= todayMonday) return { ...(planning.weeks[weekKey] || planning.weeks.A), weekKey, source: `semaine type ${weekKey}` };
  const previous = resolveWeek(planning, addDays(start, -14), todayMonday);
  const meta = planning.weeks[weekKey] || planning.weeks.A;
  return { ...cloneWeek(previous), label: meta.label, summary: previous.summary || meta.summary || "", weekKey, source: `hérité de ${addDays(start, -14)}` };
}

// Returns the override for `monday`, creating it from the resolved week when missing.
export function ensureOverride(planning: Planning, monday: string, todayMonday: string): { week: Week; created: boolean } {
  const start = mondayOf(monday);
  if (planning.overrides[start]) return { week: planning.overrides[start], created: false };
  const weekKey = weekKeyFor(start);
  const inherited = resolveWeek(planning, start, todayMonday);
  const meta = planning.weeks[weekKey] || planning.weeks.A;
  planning.overrides[start] = { ...cloneWeek(inherited), label: meta.label, summary: inherited.summary || meta.summary || "", weekKey };
  return { week: planning.overrides[start], created: true };
}

export function courseSlotsOfDay(day: Day, planningSlots: Slot[] = []): Slot[] {
  if (!day.slotsByDomain) day.slotsByDomain = {};
  if (!day.slotsByDomain[day.domainId]) day.slotsByDomain[day.domainId] = normalizeSlots(day.slots, planningSlots);
  else day.slotsByDomain[day.domainId] = normalizeSlots(day.slotsByDomain[day.domainId], []);
  return day.slotsByDomain[day.domainId];
}

// --------------------------------------------------------------------------- chapters

export interface Topic {
  id: string; title: string; summary?: string; hours?: number; sequence?: number;
  domainId: string; domainTitle: string; programId: string; programTitle: string; blockTitle: string;
  programOrder: number; blockOrder: number; topicOrder: number;
}

export function allTopics(): Topic[] {
  const rows: Topic[] = [];
  for (const domain of catalog.domains) {
    domain.programIds.forEach((programId, programOrder) => {
      const program = catalog.programs.find((p) => p.id === programId);
      if (!program) return;
      program.blocks.forEach((block, blockOrder) => {
        block.items.forEach((topic, topicOrder) => {
          rows.push({
            id: topic.id, title: topic.title, summary: topic.summary, hours: topic.hours, sequence: topic.sequence,
            domainId: domain.id, domainTitle: domain.title, programId: program.id, programTitle: program.title,
            blockTitle: block.title, programOrder, blockOrder, topicOrder,
          });
        });
      });
    });
  }
  return rows;
}

export const topicSort = (a: Topic, b: Topic) =>
  a.programOrder - b.programOrder || a.blockOrder - b.blockOrder || a.topicOrder - b.topicOrder || (a.sequence || 0) - (b.sequence || 0);

export function currentTopicForDomain(domainId: string, progress: Record<string, Json>): Topic | null {
  const domain = catalog.domains.find((d) => d.id === domainId);
  if (!domain) return null;
  const topics = allTopics().filter((t) => t.domainId === domainId).sort(topicSort);
  for (const programId of domain.programIds) {
    const program = catalog.programs.find((p) => p.id === programId);
    if (!program) continue;
    for (const block of program.blocks) {
      const blockTopics = topics.filter((t) => t.programId === program.id && t.blockTitle === block.title);
      const next = blockTopics.find((t) => progress[t.id]?.status !== "done");
      if (next) return next;
    }
  }
  return null;
}

// Sessions of a resolved week, with the session ids used by the app (`${date}-${dayId}-${slotId}`).
export function weekSessions(week: Week, monday: string, planning: Planning, progress: Record<string, Json>) {
  return week.days.map((day, index) => {
    const date = addDays(monday, index);
    const enabled = day.enabled !== false;
    const courses = enabled
      ? normalizeSlots(day.slotsByDomain?.[day.domainId], day.slots || planning.slots || []).map((slot) => {
        const domainId = slot.domainId || day.domainId;
        const topic = currentTopicForDomain(domainId, progress);
        return {
          sessionId: `${date}-${day.id}-${slot.id}`, slotId: slot.id, kind: "cours", domainId,
          label: slot.label, start: slot.start, end: slot.end,
          chapter: topic ? { id: topic.id, title: topic.title } : null,
        };
      })
      : [];
    const sports = enabled
      ? normalizeSportSlots(day.sportSlots).map((slot) => ({
        sessionId: `${date}-${day.id}-${slot.id}`, slotId: slot.id, kind: slot.activityType === "bike" ? "velo" : "sport",
        label: slot.label, start: slot.start, end: slot.end,
      }))
      : [];
    return {
      date, dayId: day.id, dayLabel: day.longLabel, enabled, domainId: enabled ? day.domainId : null,
      sessions: [...courses, ...sports].sort((a, b) => minutesFromTime(a.start) - minutesFromTime(b.start)),
    };
  });
}
