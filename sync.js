// Firestore synchronisation for the PWA. Loaded as an ES module after app.js.
// The app keeps working exactly as before when this module fails to load,
// when the user is signed out, or when the device is offline.
// Data model and merge rules: docs/SYNC.md.

import { initializeApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";
import {
  initializeAuth,
  indexedDBLocalPersistence,
  browserLocalPersistence,
  browserPopupRedirectResolver,
  onAuthStateChanged,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signOut,
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";
import {
  initializeFirestore,
  getFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  doc,
  onSnapshot,
  setDoc,
  updateDoc,
  getDocFromServer,
  serverTimestamp,
  increment,
  deleteField,
  FieldPath,
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";
import * as core from "./sync-core.js";

const PRE_SYNC_BACKUP_KEY = `${core.STATE_KEY}:pre-sync-backup`;
const PUSH_DELAY_MS = 1200;
const CLIENT_ID = "pwa";

const app = initializeApp(firebaseConfig);
const auth = initializeAuth(app, {
  persistence: [indexedDBLocalPersistence, browserLocalPersistence],
  popupRedirectResolver: browserPopupRedirectResolver,
});
let db;
try {
  db = initializeFirestore(app, {
    localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
    ignoreUndefinedProperties: true,
  });
} catch (error) {
  console.warn("[sync] persistent cache unavailable, using memory cache", error);
  db = getFirestore(app);
}

let session = null; // { uid, email, unsubscribers: [] }
let shadow = null;
let pushTimer = null;
let pushing = false;
let pushAgain = false;
let pruneHistoryKeys = [];
let status = { state: "signed-out", detail: "" };

// ---------------------------------------------------------------------------
// localStorage helpers
// ---------------------------------------------------------------------------

function readJson(key, fallback) {
  try {
    const value = JSON.parse(localStorage.getItem(key) || "null");
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

function readLocalEntries() {
  return core.extractEntries(readJson(core.STATE_KEY, {}), readJson(core.SETTINGS_KEY, {}));
}

function loadShadow() {
  const value = readJson(core.SHADOW_KEY, null);
  return value && value.version === 1 && value.docs ? value : null;
}

function saveShadow() {
  if (shadow) localStorage.setItem(core.SHADOW_KEY, JSON.stringify(shadow));
}

function applyToLocalStorage(docName, changes) {
  const result = core.applyEntries(
    readJson(core.STATE_KEY, {}),
    readJson(core.SETTINGS_KEY, {}),
    docName,
    changes
  );
  if (["progress", "activity", "history"].includes(docName)) {
    localStorage.setItem(core.STATE_KEY, JSON.stringify(result.stateBlob));
  } else {
    localStorage.setItem(core.SETTINGS_KEY, JSON.stringify(result.settingsBlob));
  }
}

function reloadApp() {
  if (typeof window.reloadPersistedState === "function") {
    try {
      window.reloadPersistedState();
    } catch (error) {
      console.error("[sync] reload failed", error);
    }
  }
}

function flushLocal() {
  if (!shadow) return 0;
  const changed = core.diffLocal(shadow, readLocalEntries());
  if (changed) saveShadow();
  return changed;
}

// Safety copy taken before the first merge with an account. Never overwritten.
function makePreSyncBackup(uid) {
  try {
    const existing = readJson(PRE_SYNC_BACKUP_KEY, {});
    if (!existing[uid] && typeof window.createBackupPayload === "function") {
      existing[uid] = window.createBackupPayload("Avant synchronisation");
      localStorage.setItem(PRE_SYNC_BACKUP_KEY, JSON.stringify(existing));
    }
    if (typeof window.createBackupPayload === "function" && typeof window.saveAutoBackups === "function") {
      const payload = window.createBackupPayload("Avant synchronisation");
      const backups = typeof window.loadAutoBackups === "function" ? window.loadAutoBackups() : [];
      window.saveAutoBackups([
        {
          id: `backup-${Date.now()}-sync`,
          createdAt: payload.createdAt,
          reason: payload.reason,
          signature: JSON.stringify({ state: payload.state, settings: payload.settings }),
          meta: payload.meta,
          payload,
        },
        ...backups,
      ]);
    }
    return true;
  } catch (error) {
    console.error("[sync] pre-sync backup failed", error);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Firestore
// ---------------------------------------------------------------------------

function stateRef(docName) {
  return doc(db, "users", session.uid, "state", docName);
}

async function migrate(uid) {
  if (!makePreSyncBackup(uid)) throw new Error("Sauvegarde locale impossible : synchronisation annulée.");
  const seeded = core.seedShadow(uid, readLocalEntries());
  const remotes = {};
  for (const docName of core.DOC_NAMES) {
    const snap = await getDocFromServer(doc(db, "users", uid, "state", docName));
    remotes[docName] = snap.exists() ? snap.data().entries || {} : null;
  }
  let applied = false;
  const now = Date.now();
  for (const docName of core.DOC_NAMES) {
    const { apply } = core.mergeRemote(seeded, docName, remotes[docName]);
    if (Object.keys(apply).length) {
      applyToLocalStorage(docName, apply);
      applied = true;
    }
    // Local-only keys without any timestamp get the migration time.
    Object.values(seeded.docs[docName]).forEach((entry) => {
      if (!entry.s && !entry.t) entry.t = now;
    });
  }
  seeded.migratedAt = new Date().toISOString();
  shadow = seeded;
  saveShadow();
  if (applied) reloadApp();
}

function handleSnapshot(docName, snap) {
  if (!session || !shadow) return;
  if (!snap.exists() && snap.metadata.fromCache) return;
  flushLocal();
  const remote = snap.exists() ? snap.data().entries || {} : null;
  const { apply, needsPush } = core.mergeRemote(shadow, docName, remote);
  if (docName === "history" && remote) pruneHistoryKeys = core.historyKeysToPrune(remote);
  if (Object.keys(apply).length) {
    applyToLocalStorage(docName, apply);
    reloadApp();
  }
  saveShadow();
  if (needsPush || (docName === "history" && pruneHistoryKeys.length)) schedulePush();
  else if (!pushing && !pushTimer) setStatus(navigator.onLine ? "synced" : "offline");
}

async function pushDoc(docName) {
  const patch = core.pendingPatch(shadow, docName);
  const prune = docName === "history" ? pruneHistoryKeys.filter((key) => !patch[key]) : [];
  if (!Object.keys(patch).length && !prune.length) return;
  const clientUpdatedAt = new Date().toISOString();
  // updateDoc replaces each entries.<key> as a whole and applies the rev increment;
  // other keys of the document (written by other devices or the MCP) are untouched.
  const pairs = [
    "schema", core.SYNC_SCHEMA,
    "rev", increment(1),
    "updatedAt", serverTimestamp(),
    "clientUpdatedAt", clientUpdatedAt,
  ];
  const entries = {};
  Object.entries(patch).forEach(([key, entry]) => {
    entries[key] = { ...entry, by: CLIENT_ID };
    pairs.push(new FieldPath("entries", key), entries[key]);
  });
  prune.forEach((key) => pairs.push(new FieldPath("entries", key), deleteField()));
  try {
    await updateDoc(stateRef(docName), ...pairs);
  } catch (error) {
    if (error?.code !== "not-found") throw error;
    // First write of this document: create it (merge keeps anything created meanwhile).
    await setDoc(stateRef(docName), {
      schema: core.SYNC_SCHEMA,
      rev: increment(1),
      updatedAt: serverTimestamp(),
      clientUpdatedAt,
      entries,
    }, { merge: true });
  }
  core.markSynced(shadow, docName, patch);
  if (docName === "history") pruneHistoryKeys = [];
  saveShadow();
}

async function pushNow() {
  clearTimeout(pushTimer);
  pushTimer = null;
  if (!session || !shadow) return;
  if (pushing) {
    pushAgain = true;
    return;
  }
  pushing = true;
  setStatus(navigator.onLine ? "syncing" : "offline");
  try {
    flushLocal();
    await Promise.all(core.DOC_NAMES.map((docName) => pushDoc(docName)));
    setStatus("synced");
  } catch (error) {
    console.error("[sync] push failed", error);
    setStatus("error", error?.code || error?.message || String(error));
  } finally {
    pushing = false;
    if (pushAgain) {
      pushAgain = false;
      schedulePush(300);
    }
  }
}

function schedulePush(delay = PUSH_DELAY_MS) {
  if (!session || !shadow) return;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(pushNow, delay);
  if (!pushing) setStatus(navigator.onLine ? "pending" : "offline");
}

async function startSession(user) {
  stopSession();
  session = { uid: user.uid, email: user.email || "", unsubscribers: [] };
  setStatus("syncing");
  try {
    const existing = loadShadow();
    if (existing && existing.uid === user.uid && existing.migratedAt) {
      shadow = existing;
      flushLocal();
    } else {
      await migrate(user.uid);
    }
    if (!session || session.uid !== user.uid) return;
    core.DOC_NAMES.forEach((docName) => {
      const unsubscribe = onSnapshot(
        stateRef(docName),
        (snap) => handleSnapshot(docName, snap),
        (error) => {
          console.error(`[sync] listener ${docName}`, error);
          setStatus("error", error?.code || String(error));
        }
      );
      session.unsubscribers.push(unsubscribe);
    });
    schedulePush(200);
  } catch (error) {
    console.error("[sync] start failed", error);
    setStatus(navigator.onLine ? "error" : "offline", error?.code || error?.message || String(error));
    // Retry the first merge later (e.g. first sign-in while offline).
    if (!shadow && session?.uid === user.uid) {
      setTimeout(() => {
        if (session?.uid === user.uid && !shadow) startSession(user);
      }, 15000);
    }
  }
}

function stopSession() {
  clearTimeout(pushTimer);
  pushTimer = null;
  if (session) session.unsubscribers.forEach((unsubscribe) => unsubscribe());
  session = null;
  shadow = null;
}

// ---------------------------------------------------------------------------
// UI
// ---------------------------------------------------------------------------

const STATUS_LABELS = {
  "signed-out": "Se connecter",
  syncing: "Synchronisation…",
  pending: "Synchronisation…",
  synced: "Synchronisé",
  offline: "Hors ligne",
  error: "Erreur sync",
};

let button;
let dialog;

function setStatus(state, detail = "") {
  status = { state, detail };
  if (!button) return;
  button.dataset.state = state;
  button.querySelector("span").textContent = STATUS_LABELS[state] || state;
  button.title = session?.email
    ? `${STATUS_LABELS[state]} · ${session.email}${detail ? ` · ${detail}` : ""}`
    : STATUS_LABELS[state];
}

function authErrorMessage(error) {
  const code = error?.code || "";
  const messages = {
    "auth/invalid-credential": "E-mail ou mot de passe incorrect.",
    "auth/invalid-email": "Adresse e-mail invalide.",
    "auth/email-already-in-use": "Un compte existe déjà avec cet e-mail.",
    "auth/weak-password": "Mot de passe trop court (6 caractères minimum).",
    "auth/network-request-failed": "Pas de connexion réseau.",
    "auth/too-many-requests": "Trop d'essais, réessaie plus tard.",
    "auth/unauthorized-domain": "Domaine non autorisé dans Firebase Authentication.",
  };
  return messages[code] || error?.message || String(error);
}

function buildUi() {
  const header = document.querySelector(".app-header");
  if (!header) return;
  button = document.createElement("button");
  button.type = "button";
  button.id = "syncButton";
  button.className = "sync-button";
  button.innerHTML = '<i aria-hidden="true"></i><span>Se connecter</span>';
  button.addEventListener("click", openDialog);
  header.append(button);

  dialog = document.createElement("dialog");
  dialog.className = "sync-dialog";
  dialog.innerHTML = `
    <form method="dialog" class="sync-dialog-body">
      <h2>Synchronisation</h2>
      <div data-signed-out>
        <p class="sync-hint">Connecte-toi pour retrouver ton planning sur tous tes appareils. Tes données locales sont sauvegardées avant la première synchronisation.</p>
        <button type="button" class="sync-primary" data-action="google">Continuer avec Google</button>
        <p class="sync-separator">ou</p>
        <label>E-mail<input type="email" name="email" autocomplete="username" inputmode="email"></label>
        <label>Mot de passe<input type="password" name="password" autocomplete="current-password" minlength="6"></label>
        <div class="sync-row">
          <button type="button" data-action="email-signin">Se connecter</button>
          <button type="button" data-action="email-signup">Créer un compte</button>
        </div>
      </div>
      <div data-signed-in hidden>
        <p class="sync-hint" data-account></p>
        <p class="sync-hint" data-status></p>
        <div class="sync-row">
          <button type="button" data-action="sync-now">Synchroniser maintenant</button>
          <button type="button" data-action="signout">Se déconnecter</button>
        </div>
      </div>
      <p class="sync-error" data-error hidden></p>
      <button type="submit" class="sync-close" value="close">Fermer</button>
    </form>`;
  document.body.append(dialog);
  dialog.addEventListener("click", onDialogClick);
}

function showError(message) {
  const node = dialog?.querySelector("[data-error]");
  if (!node) return;
  node.textContent = message || "";
  node.hidden = !message;
}

function openDialog() {
  if (!dialog) return;
  showError("");
  const signedIn = Boolean(session);
  dialog.querySelector("[data-signed-out]").hidden = signedIn;
  dialog.querySelector("[data-signed-in]").hidden = !signedIn;
  if (signedIn) {
    dialog.querySelector("[data-account]").textContent = `Connecté : ${session.email || session.uid}`;
    dialog.querySelector("[data-status]").textContent = `État : ${STATUS_LABELS[status.state] || status.state}${status.detail ? ` (${status.detail})` : ""}`;
  }
  if (typeof dialog.showModal === "function") dialog.showModal();
  else dialog.setAttribute("open", "");
}

async function signInGoogle() {
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });
  try {
    await signInWithPopup(auth, provider);
    dialog.close();
  } catch (error) {
    if (error?.code === "auth/popup-closed-by-user" || error?.code === "auth/cancelled-popup-request") return;
    // Installed PWAs (iOS standalone) and strict browsers block popups: fall back to a redirect.
    try {
      await signInWithRedirect(auth, provider);
    } catch (redirectError) {
      showError(authErrorMessage(redirectError));
    }
  }
}

async function signInEmail(create) {
  const form = dialog.querySelector("form");
  const email = form.elements.email.value.trim();
  const password = form.elements.password.value;
  if (!email || !password) {
    showError("Renseigne l'e-mail et le mot de passe.");
    return;
  }
  try {
    if (create) await createUserWithEmailAndPassword(auth, email, password);
    else await signInWithEmailAndPassword(auth, email, password);
    form.elements.password.value = "";
    dialog.close();
  } catch (error) {
    showError(authErrorMessage(error));
  }
}

async function onDialogClick(event) {
  const action = event.target?.closest?.("[data-action]")?.dataset.action;
  if (!action) return;
  showError("");
  if (action === "google") await signInGoogle();
  if (action === "email-signin") await signInEmail(false);
  if (action === "email-signup") await signInEmail(true);
  if (action === "sync-now") {
    await pushNow();
    openDialog();
  }
  if (action === "signout") {
    await pushNow();
    stopSession();
    await signOut(auth);
    dialog.close();
  }
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

buildUi();
setStatus("signed-out");

getRedirectResult(auth).catch((error) => {
  console.error("[sync] redirect sign-in failed", error);
  setStatus("error", authErrorMessage(error));
});

onAuthStateChanged(auth, (user) => {
  if (user) {
    if (session?.uid !== user.uid) startSession(user);
  } else {
    stopSession();
    setStatus("signed-out");
  }
});

window.addEventListener("online", () => schedulePush(200));
window.addEventListener("offline", () => session && setStatus("offline"));
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden" && session) pushNow();
});

window.mathPlannerSync = {
  notifyLocalChange: () => schedulePush(),
  pushNow,
  status: () => ({ ...status, uid: session?.uid || null, email: session?.email || null }),
  pendingCount: () => (shadow ? core.DOC_NAMES.reduce((sum, name) => sum + Object.keys(core.pendingPatch(shadow, name)).length, 0) : 0),
};
