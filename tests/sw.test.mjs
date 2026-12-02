// Run: node --test tests/sw.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync(new URL("../sw.js", import.meta.url), "utf8");

function loadWorker() {
  const listeners = {};
  const context = {
    URL,
    Promise,
    self: {
      location: new URL("https://jamessiiii.github.io/math-study-planner/sw.js"),
      addEventListener: (type, fn) => { listeners[type] = fn; },
      skipWaiting: () => {},
      clients: { claim: () => {} },
    },
    caches: { open: async () => ({ put: () => {}, addAll: async () => {} }), match: async () => undefined, keys: async () => [] },
    fetch: async () => ({ clone: () => ({}) }),
  };
  vm.createContext(context);
  vm.runInContext(`${source}\nthis.CACHE_NAME = CACHE_NAME; this.ASSETS = ASSETS;`, context);
  return { listeners, context };
}

function fetchEvent(url, method = "GET") {
  const event = { request: { url, method }, responded: false, respondWith() { this.responded = true; } };
  return event;
}

test("cache is v47 and lists the sync modules", () => {
  const { context } = loadWorker();
  assert.equal(context.CACHE_NAME, "math-study-planner-v47");
  for (const asset of ["./app.js?v=20261202-2", "./sync.js?v=20261202-1", "./sync-core.js", "./firebase-config.js"]) {
    assert.ok(context.ASSETS.includes(asset), asset);
  }
});

test("Firebase, Google and gstatic requests are not intercepted", () => {
  const { listeners } = loadWorker();
  for (const url of [
    "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js",
    "https://firestore.googleapis.com/google.firestore.v1.Firestore/Listen/channel",
    "https://identitytoolkit.googleapis.com/v1/accounts:lookup",
    "https://securetoken.googleapis.com/v1/token",
    "https://math-planner-lhwe.firebaseapp.com/__/auth/handler",
    "https://accounts.google.com/o/oauth2/auth",
  ]) {
    const event = fetchEvent(url);
    listeners.fetch(event);
    assert.equal(event.responded, false, url);
  }
});

test("same-origin app files are still served network-first with cache fallback", () => {
  const { listeners } = loadWorker();
  const event = fetchEvent("https://jamessiiii.github.io/math-study-planner/app.js?v=20261201-1");
  listeners.fetch(event);
  assert.equal(event.responded, true);
  const post = fetchEvent("https://jamessiiii.github.io/math-study-planner/x", "POST");
  listeners.fetch(post);
  assert.equal(post.responded, false);
});
