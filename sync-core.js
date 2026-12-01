// Pure synchronisation logic shared by the PWA (sync.js) and future clients (MCP).
// No Firebase, no DOM: everything here works on plain JSON so it can be unit-tested
// with Node. See docs/SYNC.md for the data model.

export const SYNC_SCHEMA = 3;
export const STATE_KEY = "math-study-planner-state-v3";
export const SETTINGS_KEY = `${STATE_KEY}:settings`;
export const SHADOW_KEY = `${STATE_KEY}:sync`;
export const DOC_NAMES = ["progress", "activity", "history", "settings", "overrides", "templates"];
export const HISTORY_LOCAL_LIMIT = 80;
export const HISTORY_CLOUD_LIMIT = 200;
const SETTINGS_FIELDS = ["weekA", "weekB", "slots", "weeklyGoals"];

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function timeOf(value) {
  if (!value) return 0;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

// Deterministic JSON: object keys sorted, undefined dropped. Used to detect changes.
export function stableStringify(value) {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : stableStringify(item))).join(",")}]`;
  }
  const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
}

function progressOf(stateBlob) {
  if (!isPlainObject(stateBlob)) return {};
  if (isPlainObject(stateBlob.progress)) return stateBlob.progress;
  if (Object.prototype.hasOwnProperty.call(stateBlob, "progress")) return {};
  // Legacy v2 layout: the blob itself is the progress map.
  const { activity, history, ...rest } = stateBlob;
  return rest;
}

export function activityKey(entry) {
  return String(entry?.sessionId || entry?.id || "");
}

// localStorage blobs -> { docName: { key: value } }
export function extractEntries(stateBlob, settingsBlob) {
  const out = Object.fromEntries(DOC_NAMES.map((name) => [name, {}]));
  const stateData = isPlainObject(stateBlob) ? stateBlob : {};
  const settings = isPlainObject(settingsBlob) ? settingsBlob : {};

  Object.entries(progressOf(stateData)).forEach(([key, value]) => {
    if (key && isPlainObject(value)) out.progress[key] = value;
  });
  (Array.isArray(stateData.activity) ? stateData.activity : []).forEach((entry) => {
    const key = activityKey(entry);
    if (key && isPlainObject(entry)) out.activity[key] = entry;
  });
  (Array.isArray(stateData.history) ? stateData.history : []).forEach((entry) => {
    const key = entry?.id ? String(entry.id) : "";
    if (key && isPlainObject(entry)) out.history[key] = entry;
  });

  const planning = isPlainObject(settings.planning) ? settings.planning : {};
  if (isPlainObject(planning.weeks?.A)) out.settings.weekA = planning.weeks.A;
  if (isPlainObject(planning.weeks?.B)) out.settings.weekB = planning.weeks.B;
  if (Array.isArray(planning.slots)) out.settings.slots = planning.slots;
  if (isPlainObject(settings.weeklyGoals)) out.settings.weeklyGoals = settings.weeklyGoals;
  Object.entries(isPlainObject(planning.overrides) ? planning.overrides : {}).forEach(([key, value]) => {
    if (key && isPlainObject(value)) out.overrides[key] = value;
  });
  (Array.isArray(settings.customTemplates) ? settings.customTemplates : []).forEach((template) => {
    const key = template?.id ? String(template.id) : "";
    if (key && isPlainObject(template)) out.templates[key] = template;
  });
  return out;
}

// Best intrinsic timestamp of a local value, used only for the very first merge.
export function intrinsicTime(docName, value) {
  if (!isPlainObject(value)) return 0;
  if (docName === "progress") {
    return Math.max(timeOf(value.updatedAt), timeOf(value.completedAt), timeOf(value.lastReviewedAt));
  }
  if (docName === "activity" || docName === "history") return timeOf(value.createdAt);
  if (docName === "templates") return Math.max(timeOf(value.updatedAt), timeOf(value.createdAt));
  return 0;
}

export const DELETE = Symbol("delete");

// Applies { key: value | DELETE } for one document to the localStorage blobs (mutates & returns them).
export function applyEntries(stateBlob, settingsBlob, docName, changes) {
  let stateData = isPlainObject(stateBlob) ? stateBlob : {};
  const settings = isPlainObject(settingsBlob) ? settingsBlob : {};
  const keys = Object.keys(changes);
  if (!keys.length) return { stateBlob: stateData, settingsBlob: settings };

  if (!isPlainObject(stateData.progress) && ["progress", "activity", "history"].includes(docName)) {
    const legacyProgress = progressOf(stateData);
    stateData = {
      progress: { ...legacyProgress },
      activity: Array.isArray(stateData.activity) ? stateData.activity : [],
      history: Array.isArray(stateData.history) ? stateData.history : [],
    };
  }

  const applyToMap = (map) => {
    keys.forEach((key) => {
      if (changes[key] === DELETE) delete map[key];
      else map[key] = changes[key];
    });
    return map;
  };

  if (docName === "progress") {
    applyToMap(stateData.progress);
  } else if (docName === "activity") {
    const map = Object.fromEntries((stateData.activity || []).map((entry) => [activityKey(entry), entry]));
    stateData.activity = Object.values(applyToMap(map))
      .filter(Boolean)
      .sort((a, b) => timeOf(a.createdAt) - timeOf(b.createdAt));
  } else if (docName === "history") {
    const map = Object.fromEntries((stateData.history || []).map((entry) => [String(entry?.id || ""), entry]));
    stateData.history = Object.values(applyToMap(map))
      .filter(Boolean)
      .sort((a, b) => timeOf(b.createdAt) - timeOf(a.createdAt))
      .slice(0, HISTORY_LOCAL_LIMIT);
  } else if (docName === "settings") {
    if (!isPlainObject(settings.planning)) settings.planning = {};
    if (!isPlainObject(settings.planning.weeks)) settings.planning.weeks = {};
    keys.forEach((key) => {
      const value = changes[key];
      const remove = value === DELETE;
      if (key === "weekA" || key === "weekB") {
        const weekKey = key.slice(4);
        if (remove) delete settings.planning.weeks[weekKey];
        else settings.planning.weeks[weekKey] = value;
      } else if (key === "slots") {
        if (remove) delete settings.planning.slots;
        else settings.planning.slots = value;
      } else if (key === "weeklyGoals") {
        if (remove) delete settings.weeklyGoals;
        else settings.weeklyGoals = value;
      }
    });
  } else if (docName === "overrides") {
    if (!isPlainObject(settings.planning)) settings.planning = {};
    if (!isPlainObject(settings.planning.overrides)) settings.planning.overrides = {};
    applyToMap(settings.planning.overrides);
  } else if (docName === "templates") {
    const map = Object.fromEntries((settings.customTemplates || []).map((entry) => [String(entry?.id || ""), entry]));
    settings.customTemplates = Object.values(applyToMap(map))
      .filter(Boolean)
      .sort((a, b) => timeOf(b.createdAt) - timeOf(a.createdAt));
  }
  return { stateBlob: stateData, settingsBlob: settings };
}

// ---------------------------------------------------------------------------
// Shadow: last known synced state, per document and key.
//   shadow = { version: 1, uid, migratedAt, docs: { docName: { key: { j, t, s, d } } } }
//   j: stable JSON of the value (null when deleted), t: ms timestamp of the last change,
//   s: true once that version is known to be in Firestore, d: tombstone.
// ---------------------------------------------------------------------------

export function emptyShadow(uid) {
  return { version: 1, uid, migratedAt: null, docs: Object.fromEntries(DOC_NAMES.map((name) => [name, {}])) };
}

// First sign-in on this device: every local key becomes pending with its intrinsic time,
// so that keys with no timestamp (planning weeks, goals) lose against existing cloud data.
export function seedShadow(uid, entries) {
  const shadow = emptyShadow(uid);
  DOC_NAMES.forEach((docName) => {
    Object.entries(entries[docName] || {}).forEach(([key, value]) => {
      shadow.docs[docName][key] = { j: stableStringify(value), t: intrinsicTime(docName, value), s: false, d: false };
    });
  });
  return shadow;
}

// Records local edits made since the last call. Returns the number of keys that changed.
export function diffLocal(shadow, entries, now = Date.now()) {
  let changed = 0;
  DOC_NAMES.forEach((docName) => {
    const current = entries[docName] || {};
    const docShadow = shadow.docs[docName] || (shadow.docs[docName] = {});
    const bump = (previous) => (previous && previous.t >= now ? previous.t + 1 : now);
    Object.entries(current).forEach(([key, value]) => {
      const j = stableStringify(value);
      const previous = docShadow[key];
      if (!previous || previous.d || previous.j !== j) {
        docShadow[key] = { j, t: bump(previous), s: false, d: false };
        changed += 1;
      }
    });
    // History is append-only and trimmed locally: a missing key is never a deletion.
    if (docName === "history") return;
    Object.entries(docShadow).forEach(([key, previous]) => {
      if (!previous.d && !Object.prototype.hasOwnProperty.call(current, key)) {
        docShadow[key] = { j: null, t: bump(previous), s: false, d: true };
        changed += 1;
      }
    });
  });
  return changed;
}

// Merges one remote document ({ key: { v, t, d } } or null when the doc does not exist).
// Returns { apply: { key: value | DELETE }, needsPush }.
export function mergeRemote(shadow, docName, remoteEntries) {
  const docShadow = shadow.docs[docName] || (shadow.docs[docName] = {});
  const apply = {};
  let needsPush = false;

  if (!remoteEntries) {
    // Document missing in the cloud (first sync or wiped): re-send everything we know.
    Object.values(docShadow).forEach((entry) => {
      entry.s = false;
      needsPush = true;
    });
    return { apply, needsPush };
  }

  Object.entries(remoteEntries).forEach(([key, remote]) => {
    if (!remote || typeof remote !== "object") return;
    const remoteTime = Number(remote.t) || 0;
    const remoteDeleted = remote.d === true;
    const remoteJ = remoteDeleted ? null : stableStringify(remote.v);
    const local = docShadow[key];
    const remoteWins = !local
      || remoteTime > local.t
      || (remoteTime === local.t && remoteJ !== local.j && String(remoteJ) > String(local.j));

    if (remoteWins) {
      if (!local && remoteDeleted) {
        docShadow[key] = { j: null, t: remoteTime, s: true, d: true };
        return;
      }
      if (!local || local.j !== remoteJ || local.d !== remoteDeleted) {
        apply[key] = remoteDeleted ? DELETE : remote.v;
      }
      docShadow[key] = { j: remoteJ, t: remoteTime, s: true, d: remoteDeleted };
    } else if (remoteTime === local.t && remoteJ === local.j) {
      local.s = true;
    } else {
      local.s = false;
      needsPush = true;
    }
  });

  Object.entries(docShadow).forEach(([key, local]) => {
    if (!Object.prototype.hasOwnProperty.call(remoteEntries, key) && !local.s) needsPush = true;
  });
  return { apply, needsPush };
}

// Entries still to send for one document: { key: { v, t, d } }.
export function pendingPatch(shadow, docName) {
  const patch = {};
  Object.entries(shadow.docs[docName] || {}).forEach(([key, entry]) => {
    if (entry.s) return;
    patch[key] = { v: entry.d || entry.j === null ? null : JSON.parse(entry.j), t: entry.t, d: Boolean(entry.d) };
  });
  return patch;
}

export function markSynced(shadow, docName, patch) {
  const docShadow = shadow.docs[docName] || {};
  Object.entries(patch).forEach(([key, sent]) => {
    if (docShadow[key] && docShadow[key].t === sent.t) docShadow[key].s = true;
  });
}

// History keys to drop from the cloud document so it stays bounded (oldest first).
export function historyKeysToPrune(remoteEntries, limit = HISTORY_CLOUD_LIMIT) {
  const live = Object.entries(remoteEntries || {}).filter(([, entry]) => entry && !entry.d);
  if (live.length <= limit) return [];
  return live
    .sort(([, a], [, b]) => (Number(a.t) || 0) - (Number(b.t) || 0))
    .slice(0, live.length - limit)
    .map(([key]) => key);
}
