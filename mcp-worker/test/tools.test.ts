import { describe, expect, it } from "vitest";
import type { Snapshot } from "../src/firestore";
import { buildCommit, decodeValue, encodeValue, quoteSegment, signServiceAccountJwt } from "../src/firestore";
import { addDays, mondayOf, todayInZone } from "../src/planner";
import * as tools from "../src/tools";
import worker, { isMcpPath } from "../src/index";

const NOW = new Date("2026-12-02T14:00:00Z"); // Wednesday 10:00 in Guadeloupe
const clock = { now: NOW };
const TODAY = todayInZone(NOW);
const MONDAY = mondayOf(TODAY);

function emptySnapshot(): Snapshot {
  const doc = () => ({ exists: false, entries: {} });
  return { progress: doc(), activity: doc(), history: doc(), settings: doc(), overrides: doc(), templates: doc() };
}
function apply(snapshot: Snapshot, changes: { doc: string; key: string; value: unknown; deleted?: boolean }[], t = Date.now()) {
  changes.forEach((c) => {
    const doc = (snapshot as any)[c.doc]; // eslint-disable-line @typescript-eslint/no-explicit-any
    doc.exists = true;
    doc.entries[c.key] = { v: c.deleted ? null : c.value, t, d: Boolean(c.deleted) };
  });
  return snapshot;
}

describe("reads", () => {
  it("get_week on an empty account returns the default A/B week", () => {
    const week = tools.getWeek(emptySnapshot(), { date: TODAY }, clock);
    expect(week.monday).toBe(MONDAY);
    expect(week.days).toHaveLength(7);
    expect(week.isCurrentWeek).toBe(true);
    const monday = week.days[0];
    expect(monday.enabled).toBe(true);
    expect(monday.sessions[0]).toMatchObject({ kind: "cours", domainId: "maths", start: "09:00", chapter: { id: "l1-01" } });
  });

  it("get_today exposes the current chapter of each domain", () => {
    const t = tools.getToday(emptySnapshot(), {}, clock);
    expect(t.date).toBe("2026-12-02");
    expect(t.now).toBe("10:00");
    expect(t.currentChapters.map((c) => c.domainId)).toEqual(["maths", "proba", "info"]);
  });

  it("list_chapters summarises progress", () => {
    const snap = apply(emptySnapshot(), [{ doc: "progress", key: "l1-01", value: { status: "done", completedAt: NOW.toISOString() } }]);
    const r = tools.listChapters(snap, { domainId: "maths" });
    expect(r.summary[0]).toMatchObject({ domainId: "maths", done: 1, currentChapterId: "l1-02" });
    expect(() => tools.listChapters(snap, { domainId: "bio" })).toThrow(/Matière inconnue/);
  });
});

describe("writes", () => {
  it("set_chapter_progress mirrors the app semantics and logs history", () => {
    const { changes, result } = tools.setChapterProgress(emptySnapshot(), { chapterId: "l1-02", status: "done", mastery: 3 }, clock);
    expect(changes.map((c) => c.doc)).toEqual(["progress", "history", "history"]);
    expect(changes[0].value).toMatchObject({ status: "done", mastery: 3, completedAt: NOW.toISOString(), lastCompletedAt: NOW.toISOString() });
    expect((result as any).changed).toHaveLength(2); // eslint-disable-line @typescript-eslint/no-explicit-any
    const reopened = tools.setChapterProgress(apply(emptySnapshot(), changes), { chapterId: "l1-02", status: "review" }, clock);
    expect(reopened.changes[0].value).toMatchObject({ status: "review", lastCompletedAt: NOW.toISOString() });
    expect((reopened.changes[0].value as any).completedAt).toBeUndefined(); // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(() => tools.setChapterProgress(emptySnapshot(), { chapterId: "nope", status: "done" }, clock)).toThrow(/Chapitre inconnu/);
  });

  it("add_session writes an override for that week only", () => {
    const date = addDays(MONDAY, 7);
    const { changes, result } = tools.addSession(emptySnapshot(), { date, start: "19:00", end: "20:30", kind: "velo" }, clock);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ doc: "overrides", key: addDays(MONDAY, 7) });
    const week = changes[0].value as any; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(week.days[0].sportSlots[0]).toMatchObject({ activityType: "bike", start: "19:00" });
    expect((result as any).sessionId).toMatch(new RegExp(`^${date}-mon-bike-`)); // eslint-disable-line @typescript-eslint/no-explicit-any
    // The template weeks are untouched.
    expect(changes.some((c) => c.doc === "settings")).toBe(false);
  });

  it("add_session refuses the past, started slots and conflicts", () => {
    expect(() => tools.addSession(emptySnapshot(), { date: addDays(TODAY, -1), start: "09:00", end: "10:00" }, clock)).toThrow(/passé/);
    expect(() => tools.addSession(emptySnapshot(), { date: TODAY, start: "09:30", end: "10:30" }, clock)).toThrow(/commencé/);
    expect(() => tools.addSession(emptySnapshot(), { date: addDays(MONDAY, 7), start: "10:00", end: "11:00" }, clock)).toThrow(/Conflit/);
    expect(() => tools.addSession(emptySnapshot(), { date: addDays(MONDAY, 7), start: "11:00", end: "10:00" }, clock)).toThrow(/fin/);
  });

  it("move_session keeps the duration and can cross weeks", () => {
    const date = addDays(MONDAY, 7); // Monday next week: default 09:00-12:30 slot
    const week = tools.getWeek(emptySnapshot(), { date }, clock);
    const session = week.days[0].sessions[0];
    const target = addDays(MONDAY, 15); // Tuesday in two weeks
    const { changes, result } = tools.moveSession(emptySnapshot(), { sessionId: session.sessionId, newDate: target, newStart: "19:00" }, clock);
    expect(changes.map((c) => c.key)).toEqual([addDays(MONDAY, 7), addDays(MONDAY, 14)]);
    const dest = (changes[1].value as any).days[1].slotsByDomain[(changes[1].value as any).days[1].domainId]; // eslint-disable-line @typescript-eslint/no-explicit-any
    const moved = dest.find((s: any) => s.start === "19:00"); // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(moved).toMatchObject({ end: "22:30", label: "Soir" });
    expect(moved.domainId).toBeUndefined(); // Tuesday is already a maths day
    // Tuesday keeps its own default "morning" slot: the moved one got a fresh id.
    expect(dest.map((s: any) => s.id)).toEqual(["morning", "afternoon", moved.id]); // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(moved.id).not.toBe("morning");
    expect((result as any).sessionId).toBe(`${target}-tue-${moved.id}`); // eslint-disable-line @typescript-eslint/no-explicit-any
    // Same-day move to a free hour keeps the id.
    const same = tools.moveSession(emptySnapshot(), { sessionId: session.sessionId, newStart: "19:00" }, clock);
    expect((same.result as any).sessionId).toBe(session.sessionId.replace(/-morning$/, "-morning")); // eslint-disable-line @typescript-eslint/no-explicit-any
    expect((result as any).changed[0]).toContain("déplacement"); // eslint-disable-line @typescript-eslint/no-explicit-any
  });

  it("remove_session removes from the override", () => {
    const date = addDays(MONDAY, 7);
    const session = tools.getWeek(emptySnapshot(), { date }, clock).days[0].sessions[1];
    const { changes } = tools.removeSession(emptySnapshot(), { sessionId: session.sessionId }, clock);
    const day = (changes[0].value as any).days[0]; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(day.slotsByDomain[day.domainId].map((s: any) => s.id)).not.toContain(session.slotId); // eslint-disable-line @typescript-eslint/no-explicit-any
  });

  it("set_week_template edits only listed days of A", () => {
    const { changes } = tools.setWeekTemplate(emptySnapshot(), {
      weekKey: "A",
      days: [{ dayId: "sat", enabled: true, domainId: "info", courses: [{ start: "10:00", end: "12:00" }], activities: [{ start: "17:00", end: "18:00", kind: "velo" }] }],
    }, clock);
    expect(changes[0]).toMatchObject({ doc: "settings", key: "weekA" });
    const sat = (changes[0].value as any).days[5]; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(sat).toMatchObject({ enabled: true, domainId: "info" });
    expect(sat.slotsByDomain.info[0]).toMatchObject({ start: "10:00", label: "Matin" });
    expect(sat.sportSlots[0]).toMatchObject({ activityType: "bike" });
    expect((changes[0].value as any).days[0].domainId).toBe("maths"); // eslint-disable-line @typescript-eslint/no-explicit-any
  });

  it("set_weekly_goals clamps and reports", () => {
    const { changes, result } = tools.setWeeklyGoals(emptySnapshot(), { chapters: 50, minutes: 900 });
    expect(changes[0].value).toEqual({ chapters: 20, minutes: 900 });
    expect((result as any).changed[0]).toContain("4 chap./600 min → 20 chap./900 min"); // eslint-disable-line @typescript-eslint/no-explicit-any
  });

  it("log_activity keys by sessionId and can be removed", () => {
    const monday = tools.getWeek(emptySnapshot(), { date: TODAY }, clock).days[0].sessions[0];
    const { changes } = tools.logActivity(emptySnapshot(), { sessionId: monday.sessionId }, clock);
    expect(changes[0]).toMatchObject({ doc: "activity", key: monday.sessionId, value: { minutes: 210, domainId: "maths", topicId: "l1-01" } });
    const removed = tools.logActivity(apply(emptySnapshot(), changes), { sessionId: monday.sessionId, remove: true }, clock);
    expect(removed.changes[0]).toMatchObject({ doc: "activity", deleted: true });
    expect(() => tools.logActivity(emptySnapshot(), { date: addDays(TODAY, 1), domainId: "info" }, clock)).toThrow(/future/);
  });

  it("get_stats counts this week", () => {
    const monday = tools.getWeek(emptySnapshot(), { date: TODAY }, clock).days[0].sessions[0];
    const snap = apply(emptySnapshot(), tools.logActivity(emptySnapshot(), { sessionId: monday.sessionId, minutes: 90 }, clock).changes);
    const stats = tools.getStats(snap, {}, clock);
    expect(stats.week).toMatchObject({ minutesWorked: 90, sessionsWorked: 1, minutesGoal: 600 });
  });
});

describe("firestore encoding and commit", () => {
  const env = { FIREBASE_PROJECT_ID: "p", OWNER_UID: "u1" };

  it("round-trips values", () => {
    const value = { a: 1, b: 1.5, c: "x", d: [true, null, { e: [] }], f: { g: "h" } };
    expect(decodeValue(encodeValue(value))).toEqual(value);
  });

  it("quotes non-identifier keys", () => {
    expect(quoteSegment("weekA")).toBe("weekA");
    expect(quoteSegment("l1-01")).toBe("`l1-01`");
    expect(quoteSegment("2026-12-07")).toBe("`2026-12-07`");
  });

  it("builds field-level writes with strictly increasing t and preconditions", () => {
    const snapshot = emptySnapshot();
    snapshot.progress = { exists: true, updateTime: "2026-12-01T00:00:00Z", entries: { "l1-01": { v: {}, t: 5_000_000_000_000, d: false } } };
    const { body, stamped } = buildCommit(env, snapshot, [
      { doc: "progress", key: "l1-01", value: { status: "done" } },
      { doc: "overrides", key: "2026-12-07", value: { days: [] } },
    ], 1_000);
    const writes = body.writes as any[]; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(writes[0].updateMask.fieldPaths).toEqual(["schema", "clientUpdatedAt", "entries.`l1-01`"]);
    expect(writes[0].currentDocument).toEqual({ updateTime: "2026-12-01T00:00:00Z" });
    expect(writes[1].currentDocument).toEqual({ exists: false });
    expect(writes[0].updateTransforms[0]).toEqual({ fieldPath: "updatedAt", setToServerValue: "REQUEST_TIME" });
    expect(stamped["progress/l1-01"].t).toBe(5_000_000_000_001);
    expect(stamped["overrides/2026-12-07"]).toMatchObject({ t: 1_000, by: "mcp", d: false });
  });

  it("signs a verifiable RS256 service-account JWT with WebCrypto", async () => {
    const pair = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
    const pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).toString("base64");
    const pem = `-----BEGIN PRIVATE KEY-----\n${pkcs8.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n`;
    const jwt = await signServiceAccountJwt({ client_email: "sa@p.iam.gserviceaccount.com", private_key: pem }, 1000);
    const [h, p, s] = jwt.split(".");
    const claims = JSON.parse(Buffer.from(p, "base64url").toString());
    expect(claims).toMatchObject({ iss: "sa@p.iam.gserviceaccount.com", aud: "https://oauth2.googleapis.com/token", exp: 4600 });
    const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", pair.publicKey, Buffer.from(s, "base64url"), new TextEncoder().encode(`${h}.${p}`));
    expect(valid).toBe(true);
  });
});

describe("routing", () => {
  const secret = "a".repeat(40);
  it("only serves /mcp/<secret>", () => {
    expect(isMcpPath(`/mcp/${secret}`, secret)).toBe(true);
    expect(isMcpPath(`/mcp/${secret}/`, secret)).toBe(true);
    expect(isMcpPath(`/mcp/${"b".repeat(40)}`, secret)).toBe(false);
    expect(isMcpPath("/mcp", secret)).toBe(false);
    expect(isMcpPath(`/mcp/${secret}`, "short")).toBe(false);
  });

  it("answers 404 elsewhere and lists the tools on the secret path", async () => {
    const env = { MCP_SECRET_PATH: secret, FIREBASE_PROJECT_ID: "p", OWNER_UID: "u" };
    const notFound = await worker.fetch(new Request("https://x/"), env);
    expect(notFound.status).toBe(404);
    const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
    const init = await worker.fetch(new Request(`https://x/mcp/${secret}`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }) }), env);
    expect(init.status).toBe(200);
    expect((await init.json() as any).result.serverInfo.name).toBe("math-planner"); // eslint-disable-line @typescript-eslint/no-explicit-any
    const list = await worker.fetch(new Request(`https://x/mcp/${secret}`, { method: "POST", headers: { ...headers, "mcp-protocol-version": "2025-06-18" }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) }), env);
    const names = ((await list.json() as any).result.tools as { name: string }[]).map((t) => t.name).sort(); // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(names).toEqual(["add_session", "get_stats", "get_today", "get_week", "list_chapters", "log_activity", "move_session", "remove_session", "set_chapter_progress", "set_week_template", "set_weekly_goals"]);
  });
});
