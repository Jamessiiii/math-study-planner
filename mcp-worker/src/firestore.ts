// Minimal Firestore REST client for Workers + the sync model of docs/SYNC.md.
import { DOC_NAMES, SYNC_SCHEMA } from "../../sync-core.js";

export type DocName = "progress" | "activity" | "history" | "settings" | "overrides" | "templates";
export interface Entry { v: any; t: number; d: boolean; by?: string } // eslint-disable-line @typescript-eslint/no-explicit-any
export interface DocState { exists: boolean; updateTime?: string; rev?: number; entries: Record<string, Entry> }
export type Snapshot = Record<DocName, DocState>;
export interface Change { doc: DocName; key: string; value: unknown | null; deleted?: boolean }

export interface FirestoreEnv {
  FIREBASE_PROJECT_ID: string;
  OWNER_UID: string;
  GCP_SERVICE_ACCOUNT?: string; // full service-account JSON (Wrangler secret)
  FIREBASE_API_KEY?: string; // dev only: sign in as a test user instead of a service account
  DEV_AUTH_EMAIL?: string;
  DEV_AUTH_PASSWORD?: string;
}

// --------------------------------------------------------------------------- value codec

export function encodeValue(value: unknown): Record<string, unknown> {
  if (value === null || value === undefined) return { nullValue: null };
  if (typeof value === "boolean") return { booleanValue: value };
  if (typeof value === "number") {
    return Number.isSafeInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  }
  if (typeof value === "string") return { stringValue: value };
  if (Array.isArray(value)) return { arrayValue: { values: value.map((item) => encodeValue(item)) } };
  if (typeof value === "object") {
    const fields: Record<string, unknown> = {};
    Object.entries(value as Record<string, unknown>).forEach(([k, v]) => {
      if (v !== undefined) fields[k] = encodeValue(v);
    });
    return { mapValue: { fields } };
  }
  throw new Error(`Valeur non encodable : ${typeof value}`);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function decodeValue(value: any): any {
  if (!value || typeof value !== "object") return null;
  if ("nullValue" in value) return null;
  if ("booleanValue" in value) return value.booleanValue;
  if ("integerValue" in value) return Number(value.integerValue);
  if ("doubleValue" in value) return Number(value.doubleValue);
  if ("stringValue" in value) return value.stringValue;
  if ("timestampValue" in value) return value.timestampValue;
  if ("arrayValue" in value) return (value.arrayValue.values || []).map(decodeValue);
  if ("mapValue" in value) {
    return Object.fromEntries(Object.entries(value.mapValue.fields || {}).map(([k, v]) => [k, decodeValue(v)]));
  }
  return null;
}

// Backtick-quoted field path segment (keys such as "l1-01" or "2026-12-07").
export function quoteSegment(segment: string): string {
  return /^[A-Za-z_][A-Za-z_0-9]*$/.test(segment) ? segment : `\`${segment.replace(/\\/g, "\\\\").replace(/`/g, "\\`")}\``;
}

// --------------------------------------------------------------------------- auth

const encoder = new TextEncoder();
function base64url(input: ArrayBuffer | Uint8Array | string): string {
  const bytes = typeof input === "string" ? encoder.encode(input) : new Uint8Array(input);
  let binary = "";
  bytes.forEach((b) => { binary += String.fromCharCode(b); });
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pemToDer(pem: string): ArrayBuffer {
  const body = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "").replace(/\s+/g, "");
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

export async function signServiceAccountJwt(account: { client_email: string; private_key: string }, nowSeconds = Math.floor(Date.now() / 1000)) {
  const header = { alg: "RS256", typ: "JWT" };
  const claims = {
    iss: account.client_email,
    sub: account.client_email,
    aud: "https://oauth2.googleapis.com/token",
    scope: "https://www.googleapis.com/auth/datastore",
    iat: nowSeconds,
    exp: nowSeconds + 3600,
  };
  const unsigned = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToDer(account.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder.encode(unsigned));
  return `${unsigned}.${base64url(signature)}`;
}

let cachedToken: { token: string; expires: number; mode: string } | null = null;

export async function getAccessToken(env: FirestoreEnv): Promise<{ token: string; mode: string }> {
  if (cachedToken && cachedToken.expires > Date.now() + 60_000) return cachedToken;
  if (env.GCP_SERVICE_ACCOUNT) {
    const account = JSON.parse(env.GCP_SERVICE_ACCOUNT);
    const assertion = await signServiceAccountJwt(account);
    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
    });
    const data = await res.json<{ access_token?: string; expires_in?: number; error_description?: string }>();
    if (!res.ok || !data.access_token) throw new Error(`Jeton Google refusé : ${data.error_description || res.status}`);
    cachedToken = { token: data.access_token, expires: Date.now() + (data.expires_in || 3600) * 1000, mode: "service-account" };
    return cachedToken;
  }
  if (env.FIREBASE_API_KEY && env.DEV_AUTH_EMAIL && env.DEV_AUTH_PASSWORD) {
    const res = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${env.FIREBASE_API_KEY}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: env.DEV_AUTH_EMAIL, password: env.DEV_AUTH_PASSWORD, returnSecureToken: true }),
    });
    const data = await res.json<{ idToken?: string; localId?: string; expiresIn?: string; error?: { message: string } }>();
    if (!res.ok || !data.idToken) throw new Error(`Connexion de test refusée : ${data.error?.message || res.status}`);
    if (data.localId !== env.OWNER_UID) throw new Error("Le compte de test ne correspond pas à OWNER_UID.");
    cachedToken = { token: data.idToken, expires: Date.now() + Number(data.expiresIn || 3600) * 1000, mode: "dev-user" };
    return cachedToken;
  }
  throw new Error("Aucun identifiant Firestore configuré (secret GCP_SERVICE_ACCOUNT manquant).");
}

// --------------------------------------------------------------------------- documents

function docsRoot(env: FirestoreEnv) {
  return `projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents`;
}
function docName(env: FirestoreEnv, name: DocName) {
  return `${docsRoot(env)}/users/${env.OWNER_UID}/state/${name}`;
}

export async function readSnapshot(env: FirestoreEnv, fetchImpl: typeof fetch = fetch): Promise<Snapshot> {
  const { token } = await getAccessToken(env);
  const names = (DOC_NAMES as DocName[]).map((name) => docName(env, name));
  const res = await fetchImpl(`https://firestore.googleapis.com/v1/${docsRoot(env)}:batchGet`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ documents: names }),
  });
  if (!res.ok) throw new Error(`Lecture Firestore impossible (${res.status}) : ${(await res.text()).slice(0, 300)}`);
  const rows = await res.json<any[]>(); // eslint-disable-line @typescript-eslint/no-explicit-any
  const snapshot = Object.fromEntries((DOC_NAMES as DocName[]).map((n) => [n, { exists: false, entries: {} }])) as Snapshot;
  rows.forEach((row) => {
    if (!row.found) return;
    const name = row.found.name.split("/").pop() as DocName;
    const fields = row.found.fields || {};
    const entries = decodeValue(fields.entries) || {};
    snapshot[name] = { exists: true, updateTime: row.found.updateTime, rev: decodeValue(fields.rev) ?? undefined, entries };
  });
  return snapshot;
}

export function liveValues(doc: DocState): Record<string, any> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return Object.fromEntries(Object.entries(doc.entries).filter(([, e]) => e && !e.d).map(([k, e]) => [k, e.v]));
}

// Builds the Firestore commit body for a set of changes (one atomic commit, preconditioned on
// each touched document's updateTime so concurrent writers force a retry instead of a lost update).
export function buildCommit(env: FirestoreEnv, snapshot: Snapshot, changes: Change[], now = Date.now(), by = "mcp") {
  const byDoc = new Map<DocName, Change[]>();
  changes.forEach((c) => byDoc.set(c.doc, [...(byDoc.get(c.doc) || []), c]));
  const writes: unknown[] = [];
  const stamped: Record<string, Entry> = {};
  byDoc.forEach((docChanges, name) => {
    const state = snapshot[name];
    const entryFields: Record<string, unknown> = {};
    const mask = ["schema", "clientUpdatedAt"];
    docChanges.forEach((change) => {
      const previous = state.entries[change.key];
      const t = Math.max(now, (Number(previous?.t) || 0) + 1);
      const deleted = Boolean(change.deleted);
      const entry: Entry = { v: deleted ? null : change.value, t, d: deleted, by };
      stamped[`${name}/${change.key}`] = entry;
      entryFields[change.key] = encodeValue(entry);
      mask.push(`entries.${quoteSegment(change.key)}`);
    });
    writes.push({
      update: {
        name: docName(env, name),
        fields: {
          schema: encodeValue(SYNC_SCHEMA),
          clientUpdatedAt: encodeValue(new Date(now).toISOString()),
          entries: { mapValue: { fields: entryFields } },
        },
      },
      updateMask: { fieldPaths: mask },
      updateTransforms: [
        { fieldPath: "updatedAt", setToServerValue: "REQUEST_TIME" },
        { fieldPath: "rev", increment: encodeValue(1) },
      ],
      currentDocument: state.exists ? { updateTime: state.updateTime } : { exists: false },
    });
  });
  return { body: { writes }, stamped };
}

export class ConflictError extends Error {}

export async function commitChanges(env: FirestoreEnv, snapshot: Snapshot, changes: Change[], fetchImpl: typeof fetch = fetch) {
  if (!changes.length) return {};
  const { token } = await getAccessToken(env);
  const { body, stamped } = buildCommit(env, snapshot, changes);
  const res = await fetchImpl(`https://firestore.googleapis.com/v1/${docsRoot(env)}:commit`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (res.status === 409 || res.status === 400) {
    const text = await res.text();
    if (/FAILED_PRECONDITION|ALREADY_EXISTS|NOT_FOUND|ABORTED/.test(text)) throw new ConflictError(text.slice(0, 200));
    throw new Error(`Écriture Firestore refusée (${res.status}) : ${text.slice(0, 300)}`);
  }
  if (!res.ok) throw new Error(`Écriture Firestore refusée (${res.status}) : ${(await res.text()).slice(0, 300)}`);
  return stamped;
}

// Read → compute → commit, retried when another client (the PWA) wrote in between.
export async function mutate<T>(
  env: FirestoreEnv,
  compute: (snapshot: Snapshot) => { changes: Change[]; result: T },
  attempts = 4,
  fetchImpl: typeof fetch = fetch
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const snapshot = await readSnapshot(env, fetchImpl);
    const { changes, result } = compute(snapshot);
    try {
      await commitChanges(env, snapshot, changes, fetchImpl);
      return result;
    } catch (error) {
      if (!(error instanceof ConflictError)) throw error;
      lastError = error;
    }
  }
  throw new Error(`Conflit d'écriture persistant, réessaie : ${String(lastError)}`);
}
