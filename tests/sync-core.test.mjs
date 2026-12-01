// Run: node --test tests/
import test from "node:test";
import assert from "node:assert/strict";
import * as core from "../sync-core.js";

const T0 = Date.parse("2026-11-01T10:00:00Z");

function sampleBlobs() {
  return {
    stateBlob: {
      progress: {
        "maths-1": { status: "done", updatedAt: "2026-10-01T10:00:00Z", completedAt: "2026-10-01T10:00:00Z" },
        "info-15": { status: "active", mastery: 2, updatedAt: "2026-10-02T10:00:00Z" },
      },
      activity: [
        { id: "act-1", sessionId: "s-mon-1", minutes: 90, createdAt: "2026-10-03T10:00:00Z" },
      ],
      history: [
        { id: "hist-2", type: "status", createdAt: "2026-10-02T10:00:00Z" },
        { id: "hist-1", type: "status", createdAt: "2026-10-01T10:00:00Z" },
      ],
    },
    settingsBlob: {
      selectedDomainId: "maths",
      weeklyGoals: { chapters: 4, minutes: 600 },
      planning: {
        weeks: { A: { label: "Semaine A", days: [] }, B: { label: "Semaine B", days: [] } },
        slots: [{ id: "slot-1", start: "09:00", end: "12:30" }],
        overrides: { "2026-12-07": { weekKey: "A", label: "Semaine A", days: [] } },
      },
      customTemplates: [{ id: "template-1", name: "Light", createdAt: "2026-10-05T10:00:00Z", week: { days: [] } }],
    },
  };
}

test("extractEntries maps localStorage v3 to the six documents", () => {
  const { stateBlob, settingsBlob } = sampleBlobs();
  const e = core.extractEntries(stateBlob, settingsBlob);
  assert.deepEqual(Object.keys(e.progress).sort(), ["info-15", "maths-1"]);
  assert.deepEqual(Object.keys(e.activity), ["s-mon-1"]);
  assert.deepEqual(Object.keys(e.history).sort(), ["hist-1", "hist-2"]);
  assert.deepEqual(Object.keys(e.settings).sort(), ["slots", "weekA", "weekB", "weeklyGoals"]);
  assert.deepEqual(Object.keys(e.overrides), ["2026-12-07"]);
  assert.deepEqual(Object.keys(e.templates), ["template-1"]);
  // UI-only settings are not synced.
  assert.equal(JSON.stringify(e).includes("selectedDomainId"), false);
});

test("extractEntries understands the legacy layout where the blob is the progress map", () => {
  const e = core.extractEntries({ "maths-1": { status: "done" } }, {});
  assert.deepEqual(Object.keys(e.progress), ["maths-1"]);
});

test("applyEntries round-trips every document without touching UI settings", () => {
  const { stateBlob, settingsBlob } = sampleBlobs();
  const entries = core.extractEntries(stateBlob, settingsBlob);
  let blobs = { stateBlob: {}, settingsBlob: { selectedDomainId: "proba" } };
  for (const name of core.DOC_NAMES) {
    blobs = core.applyEntries(blobs.stateBlob, blobs.settingsBlob, name, entries[name]);
  }
  assert.deepEqual(core.extractEntries(blobs.stateBlob, blobs.settingsBlob), entries);
  assert.equal(blobs.settingsBlob.selectedDomainId, "proba");
  assert.deepEqual(blobs.stateBlob.history.map((h) => h.id), ["hist-2", "hist-1"]);
});

test("applyEntries deletes keys marked DELETE", () => {
  const { stateBlob, settingsBlob } = sampleBlobs();
  const r = core.applyEntries(stateBlob, settingsBlob, "activity", { "s-mon-1": core.DELETE });
  assert.equal(r.stateBlob.activity.length, 0);
  const o = core.applyEntries(stateBlob, settingsBlob, "overrides", { "2026-12-07": core.DELETE });
  assert.deepEqual(o.settingsBlob.planning.overrides, {});
});

test("first sync with an empty cloud pushes everything", () => {
  const { stateBlob, settingsBlob } = sampleBlobs();
  const shadow = core.seedShadow("u1", core.extractEntries(stateBlob, settingsBlob));
  for (const name of core.DOC_NAMES) {
    const { apply, needsPush } = core.mergeRemote(shadow, name, null);
    assert.deepEqual(apply, {});
    assert.equal(needsPush, Object.keys(shadow.docs[name]).length > 0);
  }
  assert.equal(Object.keys(core.pendingPatch(shadow, "progress")).length, 2);
});

test("first sync with both sides non-empty merges per key by timestamp", () => {
  const { stateBlob, settingsBlob } = sampleBlobs();
  const shadow = core.seedShadow("u1", core.extractEntries(stateBlob, settingsBlob));
  const remote = {
    // Older remote copy: local wins.
    "maths-1": { v: { status: "todo" }, t: Date.parse("2026-09-01T00:00:00Z"), d: false },
    // Newer remote copy (e.g. written by the MCP): remote wins.
    "info-15": { v: { status: "done", mastery: 4 }, t: Date.parse("2026-11-20T00:00:00Z"), d: false },
    // Only in the cloud: added locally.
    "proba-3": { v: { status: "active" }, t: T0, d: false },
  };
  const { apply, needsPush } = core.mergeRemote(shadow, "progress", remote);
  assert.deepEqual(Object.keys(apply).sort(), ["info-15", "proba-3"]);
  assert.equal(needsPush, true);
  assert.deepEqual(Object.keys(core.pendingPatch(shadow, "progress")), ["maths-1"]);
  // Planning weeks have no intrinsic timestamp: the cloud copy wins on first merge.
  const settingsMerge = core.mergeRemote(shadow, "settings", { weekA: { v: { label: "Cloud A", days: [] }, t: T0, d: false } });
  assert.deepEqual(settingsMerge.apply.weekA.label, "Cloud A");
});

test("diffLocal detects edits and deletions but never deletes history", () => {
  const { stateBlob, settingsBlob } = sampleBlobs();
  const shadow = core.seedShadow("u1", core.extractEntries(stateBlob, settingsBlob));
  for (const name of core.DOC_NAMES) core.markSynced(shadow, name, core.pendingPatch(shadow, name));
  stateBlob.progress["maths-1"].mastery = 3;
  stateBlob.activity = [];
  stateBlob.history = stateBlob.history.slice(0, 1);
  delete settingsBlob.planning.overrides["2026-12-07"];
  const changed = core.diffLocal(shadow, core.extractEntries(stateBlob, settingsBlob), T0);
  assert.equal(changed, 3);
  assert.equal(shadow.docs.activity["s-mon-1"].d, true);
  assert.equal(shadow.docs.overrides["2026-12-07"].d, true);
  assert.equal(shadow.docs.history["hist-1"].d, false);
  const patch = core.pendingPatch(shadow, "activity");
  assert.deepEqual(patch["s-mon-1"], { v: null, t: T0, d: true });
});

test("remote echo of our own write is a no-op and marks the key synced", () => {
  const shadow = core.emptyShadow("u1");
  core.diffLocal(shadow, { ...core.extractEntries({ progress: { a: { status: "done" } } }, {}) }, T0);
  const patch = core.pendingPatch(shadow, "progress");
  const { apply, needsPush } = core.mergeRemote(shadow, "progress", patch);
  assert.deepEqual(apply, {});
  assert.equal(needsPush, false);
  assert.equal(shadow.docs.progress.a.s, true);
});

test("concurrent edits on different keys both survive; same key: latest timestamp wins", () => {
  const phone = core.emptyShadow("u1");
  const mcp = core.emptyShadow("u1");
  const base = core.extractEntries({ progress: { a: { status: "todo" }, b: { status: "todo" } } }, {});
  core.diffLocal(phone, base, T0);
  core.mergeRemote(mcp, "progress", core.pendingPatch(phone, "progress"));
  core.markSynced(phone, "progress", core.pendingPatch(phone, "progress"));

  // Phone edits a at T0+10, MCP edits b at T0+20 and a at T0+5 (older).
  core.diffLocal(phone, core.extractEntries({ progress: { a: { status: "done" }, b: { status: "todo" } } }, {}), T0 + 10);
  core.diffLocal(mcp, core.extractEntries({ progress: { a: { status: "review" }, b: { status: "active" } } }, {}), T0 + 20);
  mcp.docs.progress.a.t = T0 + 5;

  const cloud = {};
  Object.assign(cloud, core.pendingPatch(mcp, "progress"));
  Object.assign(cloud, core.pendingPatch(phone, "progress")); // phone write lands last
  const { apply } = core.mergeRemote(mcp, "progress", cloud);
  assert.deepEqual(apply.a, { status: "done" });
  const phoneMerge = core.mergeRemote(phone, "progress", { ...cloud, b: core.pendingPatch(mcp, "progress").b || cloud.b });
  assert.deepEqual(phoneMerge.apply.b, { status: "active" });
});

test("historyKeysToPrune keeps the newest entries", () => {
  const remote = {};
  for (let i = 0; i < 205; i += 1) remote[`h${i}`] = { v: {}, t: T0 + i, d: false };
  const prune = core.historyKeysToPrune(remote, 200);
  assert.deepEqual(prune, ["h0", "h1", "h2", "h3", "h4"]);
});

test("stableStringify ignores key order and undefined", () => {
  assert.equal(core.stableStringify({ b: 1, a: { d: undefined, c: [1, { y: 2, x: 1 }] } }), core.stableStringify({ a: { c: [1, { x: 1, y: 2 }] }, b: 1 }));
});
