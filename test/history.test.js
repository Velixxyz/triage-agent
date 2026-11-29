// Decision-history unit tests: record/list against an in-memory fake KVS
// (same get/set shape as @forge/kvs). No network, no Forge runtime.
import test from "node:test";
import assert from "node:assert/strict";
import {
  recordDecision,
  listRecentDecisions,
  listIssueDecisions,
  buildDecisionRecord,
  HISTORY_MAX_RECENT,
  HISTORY_MAX_PER_ISSUE,
  RECENT_KEY,
  issueHistoryKey,
} from "../src/history.js";

function fakeStore() {
  const map = new Map();
  return {
    map,
    get: async (k) => map.get(k),
    set: async (k, v) => {
      map.set(k, v);
    },
  };
}

function decision(overrides = {}) {
  return {
    issueKey: "PROJ-1",
    score: 79,
    band: "High",
    applied: { priority: "Highest" },
    previous: { priority: "High" },
    actorAccountId: "user-1",
    at: "2026-11-29T10:00:00.000Z",
    ...overrides,
  };
}

test("recordDecision stores the record in recent + per-issue lists", async () => {
  const store = fakeStore();
  const rec = await recordDecision(store, decision());
  assert.equal(rec.issueKey, "PROJ-1");
  assert.equal(rec.score, 79);
  assert.equal(rec.band, "High");
  assert.equal(rec.actorAccountId, "user-1");
  assert.deepEqual(rec.applied, { priority: "Highest" });
  assert.deepEqual(rec.previous, { priority: "High" });
  const recent = await listRecentDecisions(store);
  assert.equal(recent.total, 1);
  assert.equal(recent.decisions[0].id, rec.id);
  const perIssue = await listIssueDecisions(store, "PROJ-1");
  assert.equal(perIssue.total, 1);
  assert.equal(perIssue.decisions[0].id, rec.id);
  // Other issues do not leak into the per-issue list.
  assert.equal((await listIssueDecisions(store, "PROJ-2")).total, 0);
});

test("recent list is newest-first and caps at HISTORY_MAX_RECENT", async () => {
  const store = fakeStore();
  for (let i = 0; i < HISTORY_MAX_RECENT + 5; i++) {
    await recordDecision(store, decision({ issueKey: `P-${i}`, at: `2026-11-29T10:${String(i % 60).padStart(2, "0")}:00.000Z` }));
  }
  const { decisions, total } = await listRecentDecisions(store, 25);
  assert.equal(total, HISTORY_MAX_RECENT);
  assert.equal(decisions.length, 25);
  assert.equal(decisions[0].issueKey, `P-${HISTORY_MAX_RECENT + 4}`); // newest first
  assert.equal(decisions[24].issueKey, `P-${HISTORY_MAX_RECENT + 4 - 24}`);
  const all = await listRecentDecisions(store, 25);
  assert.ok(!all.decisions.some((d) => d.issueKey === "P-0"), "oldest records are dropped");
});

test("per-issue list caps at HISTORY_MAX_PER_ISSUE", async () => {
  const store = fakeStore();
  for (let i = 0; i < HISTORY_MAX_PER_ISSUE + 3; i++) {
    await recordDecision(store, decision({ at: `2026-11-29T11:${String(i).padStart(2, "0")}:00.000Z` }));
  }
  const { decisions, total } = await listIssueDecisions(store, "PROJ-1");
  assert.equal(total, HISTORY_MAX_PER_ISSUE);
  assert.equal(decisions.length, HISTORY_MAX_PER_ISSUE);
  assert.equal(decisions[0].at, "2026-11-29T11:12:00.000Z"); // newest first
});

test("listRecentDecisions clamps limit to 1..25 and reads empty store as []", async () => {
  const store = fakeStore();
  assert.deepEqual(await listRecentDecisions(store), { decisions: [], total: 0 });
  await recordDecision(store, decision());
  await recordDecision(store, decision({ issueKey: "PROJ-2", at: "2026-11-29T10:01:00.000Z" }));
  assert.equal((await listRecentDecisions(store, 0)).decisions.length, 1); // clamp to 1
  assert.equal((await listRecentDecisions(store, 99)).decisions.length, 2); // clamp to 25
  assert.equal((await listRecentDecisions(store, "bogus")).decisions.length, 2); // default 10
});

test("malformed stored values are treated as empty, never crash", async () => {
  const store = fakeStore();
  store.map.set(RECENT_KEY, "not-an-array");
  store.map.set(issueHistoryKey("PROJ-1"), [{ nope: true }, null, "x"]);
  assert.deepEqual(await listRecentDecisions(store), { decisions: [], total: 0 });
  assert.deepEqual(await listIssueDecisions(store, "PROJ-1"), { decisions: [], total: 0 });
  // Recording on top of a corrupt list repairs it.
  const rec = await recordDecision(store, decision());
  assert.equal((await listRecentDecisions(store)).total, 1);
  assert.equal((await listRecentDecisions(store)).decisions[0].id, rec.id);
});

test("same-millisecond repeats for one issue get unique ids", async () => {
  const store = fakeStore();
  const a = await recordDecision(store, decision());
  const b = await recordDecision(store, decision());
  assert.notEqual(a.id, b.id);
  assert.equal((await listRecentDecisions(store)).total, 2);
});

test("buildDecisionRecord validates input and normalizes the key", () => {
  assert.throws(() => buildDecisionRecord(decision({ issueKey: "  " })), /issueKey is required/);
  assert.throws(() => buildDecisionRecord(decision({ score: Number.NaN })), /score must be a finite number/);
  const rec = buildDecisionRecord(decision({ issueKey: "proj-9", actorAccountId: null }));
  assert.equal(rec.issueKey, "PROJ-9");
  assert.equal(rec.actorAccountId, null);
});

test("recordDecision propagates store failures (handler catches them)", async () => {
  const broken = {
    get: async () => {
      throw new Error("kvs down");
    },
    set: async () => {
      throw new Error("kvs down");
    },
  };
  await assert.rejects(() => recordDecision(broken, decision()), /kvs down/);
  await assert.rejects(() => listRecentDecisions(broken), /kvs down/);
});
