// Auto-triage (v2.7.0) tests: unit tests drive runAutoTriage with fake
// injected deps; integration tests run the real exported handler
// (index.autoTriageOnCreate) against a stubbed @forge/api + @forge/kvs.
//
// The hard gate under test everywhere: the trigger path NEVER issues a
// field update (no PUT, no updateIssue) — its only Jira write is one
// suggestion comment, and only above the documented threshold.
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  runAutoTriage,
  decideAutoTriage,
  buildAutoTriageComment,
  extractIssueKey,
  AUTO_TRIAGE_MIN_SCORE,
  AUTO_TRIAGE_DUP_THRESHOLD,
} from "../src/autotriage.js";

const NOW = "2026-12-06T03:00:00.000Z";
// v2.7.1 regression anchor: the same fixtures shifted two years out,
// scored against a clock injected at that future date, must produce
// byte-identical scores/decisions (the pre-fix code scored fixed-date
// fixtures against the real wall clock and drifted: 65->69, 16->20,
// 6->10 within a week).
const FUTURE = "2028-12-06T03:00:00.000Z";
const shifted = (issue, iso) => ({
  ...issue,
  fields: { ...issue.fields, created: iso, updated: iso },
});

// Fresh issue fixtures (created == updated == now, so age/staleness = 0).
function rawIssue(overrides = {}) {
  const f = {
    summary: "Checkout payment fails with timeout",
    issuetype: { name: "Bug" },
    status: { name: "To Do" },
    priority: { name: "Highest" },
    assignee: null,
    reporter: { displayName: "Bob", accountId: "rep1" },
    labels: ["production"],
    components: [{ name: "billing" }],
    created: NOW,
    updated: NOW,
    // Real ADF description (the integration path flattens it to
    // descriptionText, exactly like a live Jira response).
    description: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "Customers cannot pay; checkout times out every time." }] }] },
    descriptionText: "Customers cannot pay; checkout times out every time.",
    comment: { total: 0, comments: [] },
    ...overrides,
  };
  return { key: "PROJ-42", id: "10042", fields: f };
}
// 30 priority + 15 bug + 5 description + 5 unassigned + 10 urgency = 65.
const HOT_ISSUE = rawIssue();
// 8 priority (Low) + 8 story = 16 (assigned, no usable description).
const COLD_ISSUE = rawIssue({
  summary: "Tidy the settings page spacing",
  issuetype: { name: "Story" },
  priority: { name: "Low" },
  assignee: { displayName: "Ada", accountId: "a1" },
  labels: [],
  components: [],
  descriptionText: "small",
});

function fakeDeps({ issue = HOT_ISSUE, duplicates = [], marker = null, postOk = true, markerReadFails = false, nowIso = NOW } = {}) {
  const calls = { postComment: [], setMarker: [], deleteMarker: [], getIssue: [] };
  const store = new Map();
  if (marker) store.set("PROJ-42", marker);
  const deps = {
    getIssue: async (key) => {
      calls.getIssue.push(key);
      return issue ? { ok: true, issue } : { ok: false, error: `${key} does not exist or you cannot see it.` };
    },
    findDuplicates: async () => duplicates,
    getMarker: async (key) => {
      if (markerReadFails) throw new Error("kvs down");
      return store.get(key) || null;
    },
    setMarker: async (key, value) => {
      calls.setMarker.push({ key, value });
      store.set(key, value);
    },
    deleteMarker: async (key) => {
      calls.deleteMarker.push(key);
      store.delete(key);
    },
    postComment: async (key, adf) => {
      calls.postComment.push({ key, adf });
      return postOk ? { ok: true, commentId: "9001" } : { ok: false, error: "Could not add a comment (403)." };
    },
    now: () => nowIso,
  };
  return { deps, calls, store };
}

const EVENT = { eventType: "avi:jira:created:issue", issue: { key: "PROJ-42", id: "10042" } };

test("extractIssueKey accepts real keys and rejects garbage", () => {
  assert.equal(extractIssueKey(EVENT), "PROJ-42");
  assert.equal(extractIssueKey({ issue: { key: "proj-7" } }), "PROJ-7");
  assert.equal(extractIssueKey({ issueKey: "AB1-9" }), "AB1-9");
  for (const bad of [null, undefined, {}, { issue: {} }, { issue: { key: 42 } }, { issue: { key: "not a key" } }, { issue: { key: "PROJ-" } }, "PROJ-1", 7]) {
    assert.equal(extractIssueKey(bad), null, `should reject: ${JSON.stringify(bad)}`);
  }
});

test("decideAutoTriage implements the documented threshold (score >= 40 OR dup >= 0.55)", () => {
  assert.equal(AUTO_TRIAGE_MIN_SCORE, 40);
  assert.equal(AUTO_TRIAGE_DUP_THRESHOLD, 0.55);
  assert.equal(decideAutoTriage({ score: 40, duplicates: [] }).shouldComment, true);
  assert.equal(decideAutoTriage({ score: 39, duplicates: [] }).shouldComment, false);
  assert.equal(decideAutoTriage({ score: 5, duplicates: [{ similarity: 0.55 }] }).shouldComment, true);
  assert.equal(decideAutoTriage({ score: 5, duplicates: [{ similarity: 0.54 }] }).shouldComment, false);
  assert.equal(decideAutoTriage({ score: Number.NaN, duplicates: null }).shouldComment, false);
  assert.equal(decideAutoTriage().shouldComment, false);
});

test("hot issue: posts one suggestion comment with score, band, reasons; marker claimed first", async () => {
  const { deps, calls, store } = fakeDeps();
  const out = await runAutoTriage(EVENT, deps);
  assert.equal(out.commented, true);
  assert.equal(out.score, 65);
  assert.equal(out.band, "High");
  assert.equal(calls.postComment.length, 1);
  assert.equal(calls.postComment[0].key, "PROJ-42");
  // Claim-first: the pending marker was written before the comment post.
  assert.equal(calls.setMarker[0].value.outcome, "pending");
  assert.equal(store.get("PROJ-42").outcome, "commented");
  assert.equal(store.get("PROJ-42").commentId, "9001");
  const adfText = JSON.stringify(calls.postComment[0].adf);
  assert.match(adfText, /score 65\/100 \(High\)/);
  assert.match(adfText, /Priority Highest/);
  assert.match(adfText, /no priority, assignee or label was changed/);
  assert.match(adfText, /final decision stays with the team/);
});

test("cold issue below threshold: no comment, evaluated marker recorded", async () => {
  const { deps, calls, store } = fakeDeps({ issue: COLD_ISSUE });
  const out = await runAutoTriage(EVENT, deps);
  assert.equal(out.commented, false);
  assert.equal(out.skipped, "below-threshold");
  assert.equal(out.score, 16);
  assert.equal(calls.postComment.length, 0);
  assert.equal(store.get("PROJ-42").outcome, "below-threshold");
});

test("likely duplicate triggers a comment even when the score is low", async () => {
  const duplicates = [{ key: "PROJ-7", summary: "Tidy the settings page spacing", similarity: 0.92, sharedTokens: ["tidy", "settings"], sameComponent: false, likelyDuplicate: true }];
  const { deps, calls } = fakeDeps({ issue: COLD_ISSUE, duplicates });
  const out = await runAutoTriage(EVENT, deps);
  assert.equal(out.commented, true);
  assert.equal(out.score, 6); // 16 - 10 duplicate penalty; dup rule still fires
  assert.equal(calls.postComment.length, 1);
  assert.match(JSON.stringify(calls.postComment[0].adf), /PROJ-7 \(92% similar\)/);
});

test("clock regression (v2.7.1): hot/cold/duplicate scores identical two years out", async () => {
  // Same relative fixture ages, injected clock at FUTURE: if scoring
  // ever reads the wall clock again instead of deps.now, these pinned
  // scores drift exactly like the 13 Dec 2026 failure (69/20/10).
  const hot = await runAutoTriage(EVENT, fakeDeps({ issue: shifted(HOT_ISSUE, FUTURE), nowIso: FUTURE }).deps);
  assert.equal(hot.commented, true);
  assert.equal(hot.score, 65);
  assert.equal(hot.band, "High");

  const cold = await runAutoTriage(EVENT, fakeDeps({ issue: shifted(COLD_ISSUE, FUTURE), nowIso: FUTURE }).deps);
  assert.equal(cold.commented, false);
  assert.equal(cold.skipped, "below-threshold");
  assert.equal(cold.score, 16);

  const duplicates = [{ key: "PROJ-7", summary: "Tidy the settings page spacing", similarity: 0.92, sharedTokens: ["tidy", "settings"], sameComponent: false, likelyDuplicate: true }];
  const dup = await runAutoTriage(EVENT, fakeDeps({ issue: shifted(COLD_ISSUE, FUTURE), duplicates, nowIso: FUTURE }).deps);
  assert.equal(dup.commented, true);
  assert.equal(dup.score, 6);

  // And the injected clock must actually DRIVE age/staleness: the
  // unshifted 2026 fixture evaluated at FUTURE is genuinely two years
  // old, so age (+15 cap) and staleness (+10 cap) max out: 65+25=90.
  // Wall-clock scoring would return whatever "today" happens to give.
  const aged = await runAutoTriage(EVENT, fakeDeps({ issue: HOT_ISSUE, nowIso: FUTURE }).deps);
  assert.equal(aged.score, 90);
  assert.equal(aged.band, "Critical");
});

test("idempotency: a redelivered event with an existing marker posts nothing", async () => {
  const { deps, calls } = fakeDeps({ marker: { outcome: "commented", score: 65, at: NOW } });
  const out = await runAutoTriage(EVENT, deps);
  assert.equal(out.commented, false);
  assert.equal(out.skipped, "already-handled");
  assert.equal(calls.postComment.length, 0);
  assert.equal(calls.getIssue.length, 0); // marker short-circuits before any Jira read
});

test("unreadable issue: clean exit, no marker (a redelivery may still succeed)", async () => {
  const { deps, calls, store } = fakeDeps({ issue: null });
  const out = await runAutoTriage(EVENT, deps);
  assert.equal(out.commented, false);
  assert.equal(out.skipped, "issue-unreadable");
  assert.equal(calls.postComment.length, 0);
  assert.equal(store.size, 0);
  assert.ok(out.notes.some((n) => n.includes("issue could not be read")));
});

test("failed comment post removes the claim so a redelivery can retry", async () => {
  const { deps, calls, store } = fakeDeps({ postOk: false });
  const out = await runAutoTriage(EVENT, deps);
  assert.equal(out.commented, false);
  assert.equal(out.skipped, "comment-failed");
  assert.deepEqual(calls.deleteMarker, ["PROJ-42"]);
  assert.equal(store.size, 0);
});

test("marker store outage: still comments, and says the dedupe guarantee is gone", async () => {
  const { deps, calls } = fakeDeps({ markerReadFails: true });
  const out = await runAutoTriage(EVENT, deps);
  assert.equal(out.commented, true);
  assert.equal(calls.postComment.length, 1);
  assert.ok(out.notes.some((n) => n.includes("without dedupe guarantee")));
});

test("duplicate-check failure degrades to score-only, never crashes", async () => {
  const { deps, calls } = fakeDeps();
  deps.findDuplicates = async () => {
    throw new Error("search exploded");
  };
  const out = await runAutoTriage(EVENT, deps);
  assert.equal(out.commented, true); // score 65 alone clears the bar
  assert.ok(out.notes.some((n) => n.includes("duplicate check failed")));
  assert.equal(calls.postComment.length, 1);
});

test("comment builder: ADF shape, top-3 reasons, duplicates capped, gate sentence present", () => {
  const { text, adf } = buildAutoTriageComment({
    key: "PROJ-42",
    score: 65,
    band: "High",
    breakdown: [
      { rule: "priority", points: 30, reason: "Priority Highest (+30)" },
      { rule: "type", points: 15, reason: "Type Bug (+15)" },
      { rule: "urgencyFlag", points: 10, reason: "Urgency label present (+10)" },
      { rule: "description", points: 5, reason: "Description present (+5)" },
      { rule: "duplicate", points: -10, reason: "Likely duplicate of another issue (-10)" },
    ],
    duplicates: [
      { key: "PROJ-7", similarity: 0.9 },
      { key: "PROJ-8", similarity: 0.7 },
      { key: "PROJ-9", similarity: 0.6 },
      { key: "PROJ-10", similarity: 0.55 },
    ],
  });
  assert.equal(adf.type, "doc");
  assert.equal(adf.version, 1);
  assert.match(text, /score 65\/100 \(High\)/);
  assert.match(text, /Priority Highest/);
  assert.ok(!text.includes("Description present"), "only the top 3 reasons are shown");
  assert.ok(!text.includes("PROJ-10"), "duplicates capped at 3");
  assert.match(text, /no priority, assignee or label was changed/);
  assert.match(text, /apply the agreed change with apply-triage after confirmation/);
});

test("hard gate by construction: autotriage module has no field-write path", () => {
  const src = readFileSync(new URL("../src/autotriage.js", import.meta.url), "utf8");
  assert.ok(!/updateIssue/.test(src), "autotriage must not reference updateIssue");
  assert.ok(!/method:\s*"PUT"/.test(src), "autotriage must not issue PUTs");
  assert.ok(!/fields\.(priority|assignee|labels)\s*=/.test(src), "autotriage must not assign issue fields");
});

test("fuzz: hostile trigger payloads never throw and never post to a bad key", async () => {
  let seed = 20261206;
  const rnd = () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const garbage = [null, undefined, 0, "x", [], {}, { issue: null }, { issue: { key: null } }, { issue: { key: "🚀-1" } }, { issue: { key: "A".repeat(5000) } }, { issue: { key: "PROJ-1; DROP" } }, { issue: { key: { toString: () => "PROJ-1" } } }, { issue: { key: "PROJ-42", fields: "nope" } }];
  for (let i = 0; i < 200; i++) {
    const pick = garbage[Math.floor(rnd() * garbage.length)];
    const event = rnd() > 0.5 ? pick : { issue: { key: ["PROJ-42", "bad key", "", "X-0"][Math.floor(rnd() * 4)] }, extra: pick };
    const { deps, calls } = fakeDeps({ issue: rnd() > 0.3 ? HOT_ISSUE : COLD_ISSUE });
    const out = await runAutoTriage(event, deps); // must not throw
    assert.equal(typeof out.commented, "boolean");
    assert.ok(Array.isArray(out.notes));
    for (const c of calls.postComment) assert.match(c.key, /^[A-Z0-9]+-\d+$/);
    if (out.commented) assert.equal(calls.postComment.length, 1);
  }
  // Hostile issue bodies behind a valid key: scoring must survive them.
  const hostileIssues = [
    { key: "PROJ-42", fields: null },
    { key: "PROJ-42", fields: { summary: null, labels: "x", components: 7, created: "garbage", updated: "2999-01-01T00:00:00.000Z", comment: "x", descriptionText: "y".repeat(100000) } },
    { key: "PROJ-42", fields: { summary: "🚀".repeat(2000), issuetype: null, priority: { name: "Highest" }, labels: [null, 5, "production"], created: NOW, updated: NOW, comment: { total: -3 } } },
  ];
  for (const issue of hostileIssues) {
    const { deps } = fakeDeps({ issue });
    const out = await runAutoTriage(EVENT, deps);
    assert.equal(typeof out.commented, "boolean");
    if (out.score !== undefined) assert.ok(out.score >= 0 && out.score <= 100);
  }
});

// --- Integration: the real handler against stubbed Forge APIs ---------------

function fakeResponse(status, json) {
  return { status, ok: status >= 200 && status < 300, json: async () => json };
}

let jiraStub = () => fakeResponse(404, {});
const seenCalls = [];
const clientStub = {
  requestJira: (url, opts) => {
    seenCalls.push({ url: String(url), method: opts?.method || "GET", body: opts?.body });
    return jiraStub(String(url), opts || {});
  },
  requestTeamworkGraph: async () => fakeResponse(200, { data: {} }),
};
const apiMock = { asUser: () => clientStub, asApp: () => clientStub };
const route = (strings, ...vals) =>
  strings.reduce((acc, s, i) => acc + s + (vals[i] !== undefined ? encodeURIComponent(vals[i]) : ""), "");
mock.module("@forge/api", { defaultExport: apiMock, namedExports: { route } });

const kvsStore = new Map();
const kvsMock = {
  get: async (k) => kvsStore.get(k),
  set: async (k, v) => {
    kvsStore.set(k, v);
  },
  delete: async (k) => {
    kvsStore.delete(k);
  },
};
mock.module("@forge/kvs", { defaultExport: kvsMock, namedExports: { kvs: kvsMock } });
const handlers = await import("../src/index.js");

function stubJiraFor(issue, searchIssues = []) {
  jiraStub = (url, opts) => {
    if (url.includes("/rest/api/3/search/jql")) return fakeResponse(200, { issues: searchIssues, isLast: true });
    if (url.includes("/comment") && (opts.method || "GET") === "POST") return fakeResponse(201, { id: "9001" });
    if (url.includes("/rest/api/3/issue/")) return fakeResponse(200, issue);
    return fakeResponse(404, {});
  };
}

test("handler: hot created issue gets exactly one comment and NO field update", async () => {
  kvsStore.clear();
  seenCalls.length = 0;
  stubJiraFor(HOT_ISSUE);
  const out = await handlers.autoTriageOnCreate(EVENT, { now: () => NOW });
  assert.equal(out.commented, true);
  assert.equal(out.score, 65);
  const posts = seenCalls.filter((c) => c.method === "POST" && c.url.includes("/comment"));
  assert.equal(posts.length, 1);
  const sent = JSON.parse(posts[0].body);
  assert.equal(sent.body.type, "doc");
  assert.match(JSON.stringify(sent.body), /score 65\/100 \(High\)/);
  // HARD GATE, observed on the wire: no PUT anywhere in the trigger path.
  assert.equal(seenCalls.filter((c) => c.method === "PUT").length, 0);
  assert.equal(kvsStore.get("triage:autotriage:PROJ-42").outcome, "commented");

  // Redelivery: marker exists -> no second comment, no extra Jira reads.
  seenCalls.length = 0;
  const again = await handlers.autoTriageOnCreate(EVENT, { now: () => NOW });
  assert.equal(again.commented, false);
  assert.equal(again.skipped, "already-handled");
  assert.equal(seenCalls.length, 0);
});

test("handler: cold created issue gets no comment and no PUT", async () => {
  kvsStore.clear();
  seenCalls.length = 0;
  stubJiraFor(COLD_ISSUE);
  const out = await handlers.autoTriageOnCreate(EVENT, { now: () => NOW });
  assert.equal(out.commented, false);
  assert.equal(out.skipped, "below-threshold");
  assert.equal(seenCalls.filter((c) => c.url.includes("/comment")).length, 0);
  assert.equal(seenCalls.filter((c) => c.method === "PUT").length, 0);
});

test("handler: garbage event exits clean without touching Jira", async () => {
  kvsStore.clear();
  seenCalls.length = 0;
  stubJiraFor(HOT_ISSUE);
  for (const bad of [null, {}, { issue: {} }, { issue: { key: "nope" } }]) {
    const out = await handlers.autoTriageOnCreate(bad);
    assert.equal(out.commented, false);
    assert.equal(out.skipped, "no-valid-issue-key");
  }
  assert.equal(seenCalls.length, 0);
});

test("handler clock regression (v2.7.1): hot issue still scores 65 two years out", async () => {
  kvsStore.clear();
  seenCalls.length = 0;
  stubJiraFor(shifted(HOT_ISSUE, FUTURE));
  const out = await handlers.autoTriageOnCreate(EVENT, { now: () => FUTURE });
  assert.equal(out.commented, true);
  assert.equal(out.score, 65);
  assert.equal(out.band, "High");
  const posts = seenCalls.filter((c) => c.method === "POST" && c.url.includes("/comment"));
  assert.equal(posts.length, 1);
  assert.match(JSON.stringify(JSON.parse(posts[0].body).body), /score 65\/100 \(High\)/);
  assert.equal(seenCalls.filter((c) => c.method === "PUT").length, 0);
  // Marker timestamp also comes from the injected clock.
  assert.equal(kvsStore.get("triage:autotriage:PROJ-42").at, FUTURE);

  // The handler clock drives scoring too: the unshifted 2026 fixture
  // evaluated at FUTURE maxes age+staleness caps (65+15+10=90).
  kvsStore.clear();
  stubJiraFor(HOT_ISSUE);
  const aged = await handlers.autoTriageOnCreate(EVENT, { now: () => FUTURE });
  assert.equal(aged.score, 90);
  assert.equal(aged.band, "Critical");
});

test("handler: Forge context object (no now) and non-function now fall back safely", async () => {
  // Production shape: Forge calls (event, context). The context has no
  // function-valued `now`, so the real clock is used — the hot fixture
  // only gains age/staleness points as it ages, so it stays commented
  // on any date; assert the decision, not an exact wall-clock score.
  for (const secondArg of [{ installationId: "x", environmentId: "y" }, { now: "2026-12-06" }, { now: null }, null, undefined]) {
    kvsStore.clear();
    seenCalls.length = 0;
    stubJiraFor(HOT_ISSUE);
    const out = await handlers.autoTriageOnCreate(EVENT, secondArg);
    assert.equal(out.commented, true);
    assert.ok(out.score >= 65 && out.score <= 90, `score ${out.score} in expected range`);
    assert.equal(seenCalls.filter((c) => c.method === "PUT").length, 0);
  }
});
