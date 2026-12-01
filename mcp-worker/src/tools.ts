// Tool logic: pure functions over a Firestore snapshot. Reads return data; writes return
// { changes, result } so they can be committed atomically (and unit-tested without network).
import type { Change, DocName, Snapshot } from "./firestore";
import { liveValues } from "./firestore";
import {
  DAY_DEFS, DEFAULT_WEEKLY_GOALS, MASTERY_LABELS, MAX_COURSE_SLOTS_PER_DAY, MAX_SPORT_SLOTS_PER_DAY, STATUS_LABELS,
  addDays, allTopics, catalog, cloneWeek, courseSlotsOfDay, currentTopicForDomain, dayIdOf, ensureOverride, isValidTime,
  minutesFromTime, mondayOf, normalizePlanning, normalizeSlots, normalizeSportSlots, nowMinutesInZone, resolveWeek,
  slotConflict, slotTimeRange, todayInZone, topicSort, weekKeyFor, weekSessions,
  type Day, type Planning, type Week,
} from "./planner";

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export class ToolError extends Error {}

export interface Clock { now: Date }
const clockNow = (clock?: Clock) => clock?.now || new Date();

// --------------------------------------------------------------------------- state view

export function view(snapshot: Snapshot) {
  const settings = liveValues(snapshot.settings);
  const rawPlanning: Json = {};
  if (settings.weekA || settings.weekB) rawPlanning.weeks = { ...(settings.weekA ? { A: settings.weekA } : {}), ...(settings.weekB ? { B: settings.weekB } : {}) };
  if (settings.slots) rawPlanning.slots = settings.slots;
  rawPlanning.overrides = liveValues(snapshot.overrides);
  const goals = settings.weeklyGoals || {};
  return {
    progress: liveValues(snapshot.progress) as Record<string, Json>,
    activity: Object.values(liveValues(snapshot.activity)) as Json[],
    history: Object.values(liveValues(snapshot.history)) as Json[],
    planning: normalizePlanning(rawPlanning),
    templates: Object.values(liveValues(snapshot.templates)) as Json[],
    weeklyGoals: {
      chapters: Number.isFinite(goals.chapters) ? goals.chapters : DEFAULT_WEEKLY_GOALS.chapters,
      minutes: Number.isFinite(goals.minutes) ? goals.minutes : DEFAULT_WEEKLY_GOALS.minutes,
    },
  };
}

function historyEvent(type: string, payload: { topicId?: string; domainId?: string; title?: string; meta?: Record<string, unknown> }, now: Date) {
  const topic = payload.topicId ? allTopics().find((t) => t.id === payload.topicId) : null;
  const event: Json = {
    id: `hist-${now.getTime()}-${Math.random().toString(36).slice(2, 7)}`,
    type,
    createdAt: now.toISOString(),
    topicId: payload.topicId || "",
    domainId: payload.domainId || topic?.domainId || "",
    title: payload.title || topic?.title || "",
  };
  if (payload.meta && Object.keys(payload.meta).length) event.meta = payload.meta;
  return { doc: "history" as DocName, key: event.id, value: event };
}

function domainOrThrow(domainId: string) {
  if (!catalog.domains.some((d) => d.id === domainId)) {
    throw new ToolError(`Matière inconnue « ${domainId} ». Valeurs possibles : ${catalog.domains.map((d) => d.id).join(", ")}.`);
  }
}

function today(clock?: Clock) {
  const now = clockNow(clock);
  const date = todayInZone(now);
  return { date, monday: mondayOf(date), minutes: nowMinutesInZone(now) };
}

function assertEditable(date: string, start: string, clock?: Clock, what = "ce créneau") {
  const t = today(clock);
  if (date < t.date) throw new ToolError(`Impossible de modifier ${what} : le ${date} est passé.`);
  if (date === t.date && minutesFromTime(start) <= t.minutes) {
    throw new ToolError(`Impossible de modifier ${what} : il a déjà commencé aujourd'hui (${start}).`);
  }
}

function assertTimes(start: string, end: string) {
  if (!isValidTime(start) || !isValidTime(end)) throw new ToolError("Horaires attendus au format HH:MM (ex. 09:00).");
  if (minutesFromTime(end) <= minutesFromTime(start)) throw new ToolError("L'heure de fin doit être après l'heure de début.");
}

function dayOfWeek(week: Week, date: string): Day {
  const day = week.days.find((d) => d.id === dayIdOf(date));
  if (!day) throw new ToolError(`Jour introuvable pour ${date}.`);
  return day;
}

// Splits "2026-12-07-mon-custom-123" into date + slot id (also accepts a bare slot id with `date`).
export function parseSessionRef(ref: { sessionId?: string; date?: string; slotId?: string }) {
  if (ref.sessionId) {
    const m = /^(\d{4}-\d{2}-\d{2})-(mon|tue|wed|thu|fri|sat|sun)-(.+)$/.exec(ref.sessionId);
    if (!m) throw new ToolError(`Identifiant de séance invalide : ${ref.sessionId}`);
    return { date: m[1], slotId: m[3] };
  }
  if (ref.date && ref.slotId) return { date: ref.date, slotId: ref.slotId };
  throw new ToolError("Indique sessionId, ou bien date + slotId.");
}

function overrideChange(planning: Planning, monday: string): Change {
  return { doc: "overrides", key: monday, value: planning.overrides[monday] };
}

function describeSlot(s: Json) {
  return `${s.label || ""} ${s.start}-${s.end}`.trim();
}

// --------------------------------------------------------------------------- reads

export function getWeek(snapshot: Snapshot, args: { date?: string }, clock?: Clock) {
  const v = view(snapshot);
  const t = today(clock);
  const monday = mondayOf(args.date || t.date);
  const week = resolveWeek(v.planning, monday, t.monday);
  return {
    monday,
    sunday: addDays(monday, 6),
    weekKey: weekKeyFor(monday),
    label: week.label,
    summary: week.summary,
    source: week.source,
    isCurrentWeek: monday === t.monday,
    days: weekSessions(week, monday, v.planning, v.progress).map((day) => ({
      ...day,
      sessions: day.sessions.map((s: Json) => ({
        ...s,
        worked: v.activity.some((a) => a.sessionId === s.sessionId),
      })),
    })),
  };
}

export function getToday(snapshot: Snapshot, _args: unknown, clock?: Clock) {
  const t = today(clock);
  const week = getWeek(snapshot, { date: t.date }, clock);
  const day = week.days.find((d) => d.date === t.date)!;
  const v = view(snapshot);
  const workedMinutes = v.activity.filter((a) => a.dateKey === t.date).reduce((sum, a) => sum + (Number(a.minutes) || 0), 0);
  return {
    date: t.date,
    now: `${String(Math.floor(t.minutes / 60)).padStart(2, "0")}:${String(t.minutes % 60).padStart(2, "0")}`,
    weekKey: week.weekKey,
    day,
    nextSession: day.sessions.find((s: Json) => minutesFromTime(s.end) > t.minutes) || null,
    currentChapters: catalog.domains.map((d) => {
      const topic = currentTopicForDomain(d.id, v.progress);
      return { domainId: d.id, domain: d.title, chapter: topic ? { id: topic.id, title: topic.title, block: topic.blockTitle } : null };
    }),
    workedMinutesToday: workedMinutes,
  };
}

export function listChapters(snapshot: Snapshot, args: { domainId?: string; status?: string; onlyCurrentBlock?: boolean }) {
  const v = view(snapshot);
  if (args.domainId) domainOrThrow(args.domainId);
  const rows = allTopics().sort(topicSort).filter((t) => !args.domainId || t.domainId === args.domainId);
  const current = Object.fromEntries(catalog.domains.map((d) => [d.id, currentTopicForDomain(d.id, v.progress)?.id || null]));
  const chapters = rows.map((t) => {
    const p = v.progress[t.id] || {};
    return {
      id: t.id, title: t.title, domainId: t.domainId, program: t.programTitle, block: t.blockTitle,
      status: p.status || "todo", statusLabel: STATUS_LABELS[p.status || "todo"],
      mastery: Number.isFinite(p.mastery) ? p.mastery : 0, completedAt: p.completedAt || null,
      lastReviewedAt: p.lastReviewedAt || null, notes: p.notes || undefined, isCurrent: current[t.domainId] === t.id,
    };
  }).filter((c) => !args.status || c.status === args.status);
  const currentBlocks = new Set(Object.values(current).filter(Boolean).map((id) => allTopics().find((t) => t.id === id)!.blockTitle));
  const visible = args.onlyCurrentBlock ? chapters.filter((c) => currentBlocks.has(c.block)) : chapters;
  return {
    summary: catalog.domains.filter((d) => !args.domainId || d.id === args.domainId).map((d) => {
      const all = rows.filter((t) => t.domainId === d.id);
      const done = all.filter((t) => v.progress[t.id]?.status === "done").length;
      return { domainId: d.id, domain: d.title, done, total: all.length, currentChapterId: current[d.id] };
    }),
    count: visible.length,
    chapters: visible,
  };
}

export function getStats(snapshot: Snapshot, args: { days?: number }, clock?: Clock) {
  const v = view(snapshot);
  const t = today(clock);
  const days = Math.min(Math.max(Math.round(args.days || 30), 1), 365);
  const since = addDays(t.date, -(days - 1));
  const sunday = addDays(t.monday, 6);
  const inRange = (d: string, a: string, b: string) => d >= a && d <= b;
  const dateOf = (iso: string) => (iso ? todayInZone(new Date(iso)) : "");
  const weekActivity = v.activity.filter((a) => inRange(a.dateKey, t.monday, sunday));
  const weekMinutes = weekActivity.reduce((s, a) => s + (Number(a.minutes) || 0), 0);
  const weekChapters = Object.values(v.progress).filter((p: Json) => p.status === "done" && inRange(dateOf(p.completedAt), t.monday, sunday)).length;
  const recent = v.activity.filter((a) => inRange(a.dateKey, since, t.date));
  const activeDays = new Set(recent.map((a) => a.dateKey));
  let streak = 0;
  for (let d = t.date; ; d = addDays(d, -1)) {
    if (v.activity.some((a) => a.dateKey === d)) streak += 1;
    else if (d !== t.date) break;
    if (streak > 400) break;
  }
  return {
    week: {
      monday: t.monday, weekKey: weekKeyFor(t.monday),
      chaptersDone: weekChapters, chaptersGoal: v.weeklyGoals.chapters,
      minutesWorked: weekMinutes, minutesGoal: v.weeklyGoals.minutes, sessionsWorked: weekActivity.length,
    },
    period: {
      days, from: since, to: t.date,
      minutesWorked: recent.reduce((s, a) => s + (Number(a.minutes) || 0), 0),
      activeDays: activeDays.size,
      chaptersDone: Object.values(v.progress).filter((p: Json) => p.status === "done" && inRange(dateOf(p.completedAt), since, t.date)).length,
      byDomain: catalog.domains.map((d) => ({
        domainId: d.id,
        minutes: recent.filter((a) => a.domainId === d.id).reduce((s, a) => s + (Number(a.minutes) || 0), 0),
        sessions: recent.filter((a) => a.domainId === d.id).length,
      })),
    },
    currentStreakDays: streak,
    progress: listChapters(snapshot, {}).summary,
    toReview: Object.entries(v.progress).filter(([, p]: [string, Json]) => p.status === "review").map(([id]) => id),
  };
}

// --------------------------------------------------------------------------- writes

export function setChapterProgress(
  snapshot: Snapshot,
  args: { chapterId: string; status?: "todo" | "active" | "done" | "review"; mastery?: number; reviewed?: boolean; notes?: string | null },
  clock?: Clock
) {
  const topic = allTopics().find((t) => t.id === args.chapterId);
  if (!topic) throw new ToolError(`Chapitre inconnu : ${args.chapterId}. Utilise list_chapters pour les identifiants.`);
  if (args.status === undefined && args.mastery === undefined && !args.reviewed && args.notes === undefined) {
    throw new ToolError("Rien à modifier : indique status, mastery, reviewed ou notes.");
  }
  const now = clockNow(clock);
  const iso = now.toISOString();
  const v = view(snapshot);
  const before = v.progress[args.chapterId] || {};
  const next: Json = { ...before };
  const changes: Change[] = [];
  const changed: string[] = [];

  if (args.status !== undefined && args.status !== (before.status || "todo")) {
    next.status = args.status;
    next.updatedAt = iso;
    if (args.status === "done") {
      next.completedAt = before.status === "done" && before.completedAt ? before.completedAt : iso;
      next.lastCompletedAt = next.completedAt;
    } else {
      if (before.completedAt) next.lastCompletedAt = before.completedAt;
      delete next.completedAt;
    }
    changes.push(historyEvent("status", { topicId: topic.id, meta: { label: STATUS_LABELS[args.status], status: args.status } }, now));
    changed.push(`statut : ${STATUS_LABELS[before.status || "todo"]} → ${STATUS_LABELS[args.status]}`);
  }
  if (args.mastery !== undefined) {
    const m = Math.max(0, Math.min(4, Math.round(args.mastery)));
    if (m !== (before.mastery ?? 0)) {
      next.mastery = m;
      changes.push(historyEvent("mastery", { topicId: topic.id, meta: { label: MASTERY_LABELS[m], niveau: m } }, now));
      changed.push(`maîtrise : ${MASTERY_LABELS[before.mastery ?? 0]} → ${MASTERY_LABELS[m]}`);
    }
  }
  if (args.reviewed) {
    next.lastReviewedAt = iso;
    next.reviewCount = (Number(before.reviewCount) || 0) + 1;
    next.updatedAt = iso;
    changes.push(historyEvent("review", { topicId: topic.id }, now));
    changed.push(`révision notée (${next.reviewCount})`);
  }
  if (args.notes !== undefined) {
    if (args.notes === null || args.notes === "") delete next.notes;
    else next.notes = String(args.notes).slice(0, 5000);
    changed.push("notes mises à jour");
  }
  if (!changed.length) return { changes: [], result: { chapter: topic.id, title: topic.title, changed: [], message: "Aucun changement (valeurs identiques)." } };
  changes.unshift({ doc: "progress", key: topic.id, value: next });
  return { changes, result: { chapter: topic.id, title: topic.title, changed, before, after: next } };
}

export function addSession(
  snapshot: Snapshot,
  args: { date: string; start: string; end: string; kind?: "cours" | "sport" | "velo"; domainId?: string; label?: string },
  clock?: Clock
) {
  const kind = args.kind || "cours";
  assertTimes(args.start, args.end);
  assertEditable(args.date, args.start, clock, "cette séance");
  const v = view(snapshot);
  const t = today(clock);
  const monday = mondayOf(args.date);
  const { week, created } = ensureOverride(v.planning, monday, t.monday);
  const day = dayOfWeek(week, args.date);
  const notes: string[] = [];
  if (created) notes.push(`semaine du ${monday} personnalisée (override créé)`);
  if (day.enabled === false) {
    day.enabled = true;
    notes.push(`${day.longLabel} réactivé`);
  }
  const id = `${kind === "cours" ? "custom" : kind === "velo" ? "bike" : "sport"}-${clockNow(clock).getTime()}`;
  let slot: Json;
  if (kind === "cours") {
    const domainId = args.domainId || day.domainId;
    domainOrThrow(domainId);
    const slots = courseSlotsOfDay(day, v.planning.slots);
    if (slots.length >= MAX_COURSE_SLOTS_PER_DAY) throw new ToolError(`Déjà ${MAX_COURSE_SLOTS_PER_DAY} cours ce jour-là (maximum).`);
    const conflict = slotConflict(slots, args);
    if (conflict) throw new ToolError(`Conflit avec ${describeSlot(conflict)}.`);
    slot = { id, label: args.label || (args.start >= "18:00" ? "Soir" : args.start >= "12:00" ? "Apres-midi" : "Matin"), start: args.start, end: args.end };
    if (domainId !== day.domainId) slot.domainId = domainId;
    day.slotsByDomain[day.domainId] = normalizeSlots([...slots, slot], []);
  } else {
    const activityType = kind === "velo" ? "bike" : "sport";
    const slots = normalizeSportSlots(day.sportSlots);
    if (slots.length >= MAX_SPORT_SLOTS_PER_DAY) throw new ToolError(`Déjà ${MAX_SPORT_SLOTS_PER_DAY} activités ce jour-là (maximum).`);
    const conflict = slotConflict(slots, args);
    if (conflict) throw new ToolError(`Conflit avec ${describeSlot(conflict)}.`);
    slot = { id, activityType, label: args.label || (activityType === "bike" ? "Vélo" : "Sport"), start: args.start, end: args.end };
    day.sportSlots = normalizeSportSlots([...slots, slot]);
  }
  return {
    changes: [overrideChange(v.planning, monday)],
    result: {
      changed: [`ajout ${kind} ${describeSlot(slot)} le ${day.longLabel} ${args.date}`, ...notes],
      sessionId: `${args.date}-${day.id}-${id}`,
      session: slot,
    },
  };
}

function findSlot(day: Day, slotId: string, planningSlots: Json[]) {
  const courses = courseSlotsOfDay(day, planningSlots);
  const course = courses.find((s) => s.id === slotId);
  if (course) return { kind: "cours" as const, slot: course, list: courses };
  const sports = normalizeSportSlots(day.sportSlots);
  const sport = sports.find((s) => s.id === slotId);
  if (sport) return { kind: (sport.activityType === "bike" ? "velo" : "sport") as "velo" | "sport", slot: sport, list: sports };
  return null;
}

export function removeSession(snapshot: Snapshot, args: { sessionId?: string; date?: string; slotId?: string }, clock?: Clock) {
  const { date, slotId } = parseSessionRef(args);
  const v = view(snapshot);
  const t = today(clock);
  const monday = mondayOf(date);
  const resolved = resolveWeek(v.planning, monday, t.monday);
  const found = findSlot(dayOfWeek(resolved, date), slotId, v.planning.slots);
  if (!found) throw new ToolError(`Séance ${slotId} introuvable le ${date}. Utilise get_week pour les identifiants.`);
  assertEditable(date, found.slot.start, clock, "cette séance");
  const { week, created } = ensureOverride(v.planning, monday, t.monday);
  const day = dayOfWeek(week, date);
  if (found.kind === "cours") day.slotsByDomain[day.domainId] = courseSlotsOfDay(day, v.planning.slots).filter((s) => s.id !== slotId);
  else day.sportSlots = normalizeSportSlots(day.sportSlots).filter((s) => s.id !== slotId);
  return {
    changes: [overrideChange(v.planning, monday)],
    result: {
      changed: [`suppression ${found.kind} ${describeSlot(found.slot)} le ${day.longLabel} ${date}`, ...(created ? [`semaine du ${monday} personnalisée (override créé)`] : [])],
      removed: found.slot,
    },
  };
}

export function moveSession(
  snapshot: Snapshot,
  args: { sessionId?: string; date?: string; slotId?: string; newDate?: string; newStart?: string; newEnd?: string },
  clock?: Clock
) {
  const { date, slotId } = parseSessionRef(args);
  const v = view(snapshot);
  const t = today(clock);
  const fromMonday = mondayOf(date);
  const found = findSlot(dayOfWeek(resolveWeek(v.planning, fromMonday, t.monday), date), slotId, v.planning.slots);
  if (!found) throw new ToolError(`Séance ${slotId} introuvable le ${date}. Utilise get_week pour les identifiants.`);
  const duration = slotTimeRange(found.slot).end - slotTimeRange(found.slot).start;
  const newDate = args.newDate || date;
  const newStart = args.newStart || found.slot.start;
  const fmt = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  const newEnd = args.newEnd || (args.newStart ? fmt(Math.min(minutesFromTime(newStart) + duration, 23 * 60 + 59)) : found.slot.end);
  if (newDate === date && newStart === found.slot.start && newEnd === found.slot.end) throw new ToolError("La séance est déjà à cet horaire.");
  assertTimes(newStart, newEnd);
  assertEditable(date, found.slot.start, clock, "la séance d'origine");
  assertEditable(newDate, newStart, clock, "le nouvel horaire");

  // Remove from source.
  const source = ensureOverride(v.planning, fromMonday, t.monday);
  const sourceDay = dayOfWeek(source.week, date);
  let domainId = (found.slot as Json).domainId || sourceDay.domainId;
  if (found.kind === "cours") sourceDay.slotsByDomain[sourceDay.domainId] = courseSlotsOfDay(sourceDay, v.planning.slots).filter((s) => s.id !== slotId);
  else sourceDay.sportSlots = normalizeSportSlots(sourceDay.sportSlots).filter((s) => s.id !== slotId);

  // Insert at destination (same id unless that day already uses it).
  const toMonday = mondayOf(newDate);
  const target = ensureOverride(v.planning, toMonday, t.monday);
  const targetDay = dayOfWeek(target.week, newDate);
  if (targetDay.enabled === false) targetDay.enabled = true;
  const moved: Json = { ...found.slot, start: newStart, end: newEnd };
  if (found.kind === "cours") {
    const slots = courseSlotsOfDay(targetDay, v.planning.slots);
    if (slots.length >= MAX_COURSE_SLOTS_PER_DAY) throw new ToolError(`Déjà ${MAX_COURSE_SLOTS_PER_DAY} cours le ${newDate}.`);
    // Slot ids are only unique within a day (defaults such as "morning" repeat): avoid clobbering.
    if (slots.some((s) => s.id === moved.id)) moved.id = `custom-${clockNow(clock).getTime()}`;
    const conflict = slotConflict(slots, moved);
    if (conflict) throw new ToolError(`Conflit avec ${describeSlot(conflict)} le ${newDate}.`);
    if (domainId === targetDay.domainId) delete moved.domainId;
    else moved.domainId = domainId;
    if (!moved.label || ["Matin", "Apres-midi", "Soir"].includes(moved.label)) moved.label = newStart >= "18:00" ? "Soir" : newStart >= "12:00" ? "Apres-midi" : "Matin";
    targetDay.slotsByDomain[targetDay.domainId] = normalizeSlots([...slots, moved], []);
  } else {
    const slots = normalizeSportSlots(targetDay.sportSlots);
    if (slots.some((s) => s.id === moved.id)) moved.id = `${moved.activityType}-${clockNow(clock).getTime()}`;
    const conflict = slotConflict(slots, moved);
    if (conflict) throw new ToolError(`Conflit avec ${describeSlot(conflict)} le ${newDate}.`);
    targetDay.sportSlots = normalizeSportSlots([...slots, moved]);
    domainId = "";
  }
  const changes = [overrideChange(v.planning, fromMonday)];
  if (toMonday !== fromMonday) changes.push(overrideChange(v.planning, toMonday));
  return {
    changes,
    result: {
      changed: [`déplacement ${found.kind} ${describeSlot(found.slot)} du ${date} → ${newDate} ${newStart}-${newEnd}`],
      sessionId: `${newDate}-${dayIdOf(newDate)}-${moved.id}`,
    },
  };
}

export function setWeekTemplate(
  snapshot: Snapshot,
  args: {
    weekKey: "A" | "B";
    summary?: string;
    days: {
      dayId: string; enabled?: boolean; domainId?: string;
      courses?: { start: string; end: string; label?: string; domainId?: string }[];
      activities?: { start: string; end: string; kind?: "sport" | "velo"; label?: string }[];
    }[];
  },
  clock?: Clock
) {
  const v = view(snapshot);
  const week = cloneWeek(v.planning.weeks[args.weekKey]);
  const changed: string[] = [];
  const stamp = clockNow(clock).getTime();
  if (args.summary !== undefined) { week.summary = args.summary; changed.push(`résumé : ${args.summary}`); }
  for (const patch of args.days || []) {
    const day = week.days.find((d) => d.id === patch.dayId);
    if (!day) throw new ToolError(`Jour inconnu : ${patch.dayId} (mon, tue, wed, thu, fri, sat, sun).`);
    if (patch.enabled !== undefined && patch.enabled !== day.enabled) { day.enabled = patch.enabled; changed.push(`${day.longLabel} ${patch.enabled ? "activé" : "désactivé"}`); }
    if (patch.domainId && patch.domainId !== day.domainId) {
      domainOrThrow(patch.domainId);
      changed.push(`${day.longLabel} : matière ${day.domainId} → ${patch.domainId}`);
      day.domainId = patch.domainId;
    }
    if (patch.courses) {
      if (patch.courses.length > MAX_COURSE_SLOTS_PER_DAY) throw new ToolError(`${MAX_COURSE_SLOTS_PER_DAY} cours maximum par jour.`);
      const slots: Json[] = [];
      patch.courses.forEach((c, i) => {
        assertTimes(c.start, c.end);
        if (c.domainId) domainOrThrow(c.domainId);
        const slot: Json = { id: `slot-${stamp}-${i + 1}`, label: c.label || "", start: c.start, end: c.end };
        if (c.domainId && c.domainId !== day.domainId) slot.domainId = c.domainId;
        const conflict = slotConflict(slots, slot);
        if (conflict) throw new ToolError(`${day.longLabel} : ${c.start}-${c.end} chevauche ${conflict.start}-${conflict.end}.`);
        slots.push(slot);
      });
      const normalized = normalizeSlots(slots, []);
      day.slotsByDomain = { ...day.slotsByDomain, [day.domainId]: normalized };
      day.slots = normalized;
      changed.push(`${day.longLabel} : cours ${normalized.map((s) => `${s.start}-${s.end}`).join(", ") || "aucun"}`);
    }
    if (patch.activities) {
      const acts: Json[] = [];
      patch.activities.forEach((a, i) => {
        assertTimes(a.start, a.end);
        const activityType = a.kind === "velo" ? "bike" : "sport";
        const slot = { id: `${activityType}-${stamp}-${i + 1}`, activityType, label: a.label || (activityType === "bike" ? "Vélo" : "Sport"), start: a.start, end: a.end };
        const conflict = slotConflict(acts, slot);
        if (conflict) throw new ToolError(`${day.longLabel} : activité ${a.start}-${a.end} chevauche ${conflict.start}-${conflict.end}.`);
        acts.push(slot);
      });
      day.sportSlots = normalizeSportSlots(acts);
      changed.push(`${day.longLabel} : activités ${day.sportSlots.map((s) => `${s.label} ${s.start}-${s.end}`).join(", ") || "aucune"}`);
    }
  }
  if (!changed.length) return { changes: [], result: { changed: [], message: "Aucun changement." } };
  return {
    changes: [{ doc: "settings" as DocName, key: args.weekKey === "A" ? "weekA" : "weekB", value: week }],
    result: {
      changed,
      note: "La semaine type s'applique aux semaines sans override (semaine courante et suivantes). Les semaines déjà personnalisées gardent leur override.",
    },
  };
}

export function setWeeklyGoals(snapshot: Snapshot, args: { chapters?: number; minutes?: number }) {
  if (args.chapters === undefined && args.minutes === undefined) throw new ToolError("Indique chapters et/ou minutes.");
  const before = view(snapshot).weeklyGoals;
  const after = {
    chapters: args.chapters === undefined ? before.chapters : Math.min(20, Math.max(1, Math.round(args.chapters))),
    minutes: args.minutes === undefined ? before.minutes : Math.min(3600, Math.max(60, Math.round(args.minutes))),
  };
  if (after.chapters === before.chapters && after.minutes === before.minutes) {
    return { changes: [], result: { changed: [], goals: after, message: "Objectifs déjà à ces valeurs." } };
  }
  return {
    changes: [{ doc: "settings" as DocName, key: "weeklyGoals", value: after }],
    result: { changed: [`objectifs : ${before.chapters} chap./${before.minutes} min → ${after.chapters} chap./${after.minutes} min`], before, after },
  };
}

export function logActivity(
  snapshot: Snapshot,
  args: { sessionId?: string; date?: string; slotId?: string; minutes?: number; chapterId?: string; domainId?: string; remove?: boolean },
  clock?: Clock
) {
  const v = view(snapshot);
  const now = clockNow(clock);
  const t = today(clock);
  let date: string;
  let sessionId: string;
  let slot: Json = null;
  let domainId = args.domainId || "";
  if (args.sessionId || args.slotId) {
    const ref = parseSessionRef(args);
    date = ref.date;
    const week = resolveWeek(v.planning, mondayOf(date), t.monday);
    const day = dayOfWeek(week, date);
    const found = findSlot(day, ref.slotId, v.planning.slots);
    if (!found) throw new ToolError(`Séance ${ref.slotId} introuvable le ${date}.`);
    slot = found.slot;
    sessionId = `${date}-${day.id}-${ref.slotId}`;
    if (found.kind === "cours") domainId = (slot as Json).domainId || day.domainId;
  } else {
    if (!args.date) throw new ToolError("Indique sessionId (séance du planning) ou date + domainId (séance libre).");
    date = args.date;
    if (!domainId) throw new ToolError("Pour une séance libre, indique domainId.");
    sessionId = `${date}-${dayIdOf(date)}-libre-${now.getTime()}`;
  }
  if (date > t.date) throw new ToolError("Impossible de noter une séance future.");
  if (domainId) domainOrThrow(domainId);
  const existing = v.activity.find((a) => a.sessionId === sessionId);
  if (args.remove) {
    if (!existing) throw new ToolError("Aucune séance travaillée enregistrée pour cette référence.");
    return {
      changes: [
        { doc: "activity" as DocName, key: sessionId, value: null, deleted: true },
        historyEvent("activity_removed", { topicId: existing.topicId, domainId: existing.domainId, title: existing.title || "Séance travaillée", meta: { minutes: existing.minutes } }, now),
      ],
      result: { changed: [`séance ${sessionId} retirée (${existing.minutes} min)`] },
    };
  }
  const minutes = Math.max(1, Math.min(1440, Math.round(args.minutes ?? (slot ? slotTimeRange(slot).end - slotTimeRange(slot).start : 60))));
  const topic = args.chapterId ? allTopics().find((x) => x.id === args.chapterId) : domainId ? currentTopicForDomain(domainId, v.progress) : null;
  if (args.chapterId && !topic) throw new ToolError(`Chapitre inconnu : ${args.chapterId}.`);
  const entry: Json = {
    id: existing?.id || `act-${now.getTime()}`,
    sessionId,
    dateKey: date,
    domainId: domainId || topic?.domainId || "",
    topicId: topic?.id || "",
    minutes,
    ...(slot ? { start: slot.start, end: slot.end } : {}),
    createdAt: existing?.createdAt || now.toISOString(),
  };
  return {
    changes: [
      { doc: "activity" as DocName, key: sessionId, value: entry },
      historyEvent("activity", { topicId: entry.topicId, domainId: entry.domainId, title: topic?.title || "Séance travaillée", meta: { minutes, ...(slot ? { start: slot.start, end: slot.end } : {}) } }, now),
    ],
    result: { changed: [`${existing ? "séance mise à jour" : "séance travaillée notée"} : ${date} · ${minutes} min${topic ? ` · ${topic.title}` : ""}`], activity: entry },
  };
}

export { DAY_DEFS };
