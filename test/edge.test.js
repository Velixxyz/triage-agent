// Edge-case tests: scoring boundaries, dedupe boosts, assignee caps,
// history caps/corruption, auto-triage thresholds, search pagination.
// Real boundaries of the documented rules — no padding.
import test, { mock } from "node:test";
import assert from "node:assert/strict";

let jiraStub = () => ({ status: 404, ok: false, json: async () => ({}) });
const apiMock = {
  asUser: () => ({ requestJira: (url, opts) => jiraStub(String(url), opts || {}) }),
  asApp: () => ({ requestJira: (url, opts) => jiraStub(String(url), opts || {}) }),
};
const route = (strings, ...vals) =>
  strings.reduce((acc, s, i) => acc + s + (vals[i] !== undefined ? encodeURIComponent(vals[i]) : ""), "");
mock.module("@forge/api", { defaultExport: apiMock, namedExports: { route } });
const kvsMock = { get: async () => undefined, set: async () => {}, delete: async () => {} };
mock.module("@forge/kvs", { defaultExport: kvsMock, namedExports: { kvs: kvsMock } });

const {
  normalizeIssue, scoreIssue, bandFor, classifyIssue, findDuplicates,
  tokenize, jaccard, adfToText, compareIssueKeys,
} = await import("../src/scoring.js");
const { rankAssignees } = await import("../src/assignee.js");
const {
  buildDecisionRecord, recordDecision, listRecentDecisions, listIssueDecisions,
  HISTORY_MAX_RECENT, HISTORY_MAX_PER_ISSUE, RECENT_KEY, issueHistoryKey,
} = await import("../src/history.js");
const { decideAutoTriage, topReasons, extractIssueKey } = await import("../src/autotriage.js");
const { searchAllIssues, searchIssues } = await import("../src/jira.js");

const NOW = "2026-12-20T00:00:00.000Z";
const base = (over = {}) => ({
  key: "P-1", summary: "Something broken", type: "Task", status: "To Do",
  priority: "Medium", assignee: "Ada", labels: [], components: [],
  ageDays: 0, staleDays: 0, commentCount: 0, descriptionText: "",
  ...over,
});

// --- band boundaries -------------------------------------------------------
for (const [score, band] of [[100, "Critical"], [80, "Critical"], [79, "High"], [60, "High"],
  [59, "Medium"], [40, "Medium"], [39, "Low"], [20, "Low"], [19, "Backlog"], [0, "Backlog"]]) {
  test(`bandFor(${score}) is ${band}`, () => assert.equal(bandFor(score), band));
}

// --- scoring rule boundaries ----------------------------------------------
test("unknown priority scores the unset value, unknown type scores 6", () => {
  const r = scoreIssue(base({ priority: "P1-custom", type: "Initiative" }));
  assert.equal(r.breakdown.find((b) => b.rule === "priority").points, 10);
  assert.equal(r.breakdown.find((b) => b.rule === "type").points, 6);
});

test("age and staleness points cap at their weights", () => {
  const r = scoreIssue(base({ ageDays: 3650, staleDays: 3650 }));
  assert.equal(r.breakdown.find((b) => b.rule === "age").points, 15);
  assert.equal(r.breakdown.find((b) => b.rule === "staleness").points, 10);
});

test("age points step per full week, not per day", () => {
  const six = scoreIssue(base({ ageDays: 6 }));
  assert.equal(six.breakdown.find((b) => b.rule === "age"), undefined);
  const seven = scoreIssue(base({ ageDays: 7 }));
  assert.equal(seven.breakdown.find((b) => b.rule === "age").points, 2);
});

test("comment activity thresholds 0/1/3/6 comments", () => {
  const pts = (n) => scoreIssue(base({ commentCount: n })).breakdown.find((b) => b.rule === "activity")?.points || 0;
  assert.equal(pts(0), 0);
  assert.equal(pts(1), 3);
  assert.equal(pts(2), 3);
  assert.equal(pts(3), 6);
  assert.equal(pts(5), 6);
  assert.equal(pts(6), 8);
  assert.equal(pts(100), 8);
});

test("blocked status adds activity and urgency points", () => {
  const r = scoreIssue(base({ status: "Blocked", commentCount: 0 }));
  assert.equal(r.breakdown.find((b) => b.rule === "activity").points, 2);
  assert.equal(r.breakdown.find((b) => b.rule === "urgencyFlag").points, 10);
});

test("description points need 20 trimmed characters", () => {
  const short = scoreIssue(base({ descriptionText: "  " + "x".repeat(19) + "  " }));
  assert.equal(short.breakdown.find((b) => b.rule === "description"), undefined);
  const exact = scoreIssue(base({ descriptionText: "x".repeat(20) }));
  assert.equal(exact.breakdown.find((b) => b.rule === "description").points, 5);
});

test("duplicate penalty floors the score at 0, never negative", () => {
  const r = scoreIssue(base({ priority: "Lowest", type: "Epic" }), { likelyDuplicate: true });
  assert.ok(r.score >= 0);
  assert.equal(r.breakdown.at(-1).points, -10);
});

test("score never exceeds 100 even with every factor maxed", () => {
  const r = scoreIssue(base({
    priority: "Highest", type: "Bug", ageDays: 999, staleDays: 999,
    commentCount: 99, descriptionText: "x".repeat(50), assignee: null,
    labels: ["production", "blocked"], status: "Blocked",
  }));
  assert.equal(r.score, 100);
});

test("urgency labels match case-insensitively, substrings do not count", () => {
  assert.equal(scoreIssue(base({ labels: ["PRODUCTION"] })).breakdown.find((b) => b.rule === "urgencyFlag")?.points, 10);
  assert.equal(scoreIssue(base({ labels: ["production-ready"] })).breakdown.find((b) => b.rule === "urgencyFlag"), undefined);
});

// --- classification ---------------------------------------------------------
test("classifyIssue: type wins over keywords, keywords win over task", () => {
  assert.equal(classifyIssue(base({ type: "Bug", summary: "update docs" })), "bug");
  assert.equal(classifyIssue(base({ type: "Task", summary: "app crashes on login" })), "bug");
  assert.equal(classifyIssue(base({ type: "Task", summary: "write the readme guide" })), "docs");
  assert.equal(classifyIssue(base({ type: "Story", summary: "dark mode" })), "feature");
  assert.equal(classifyIssue(base({ type: "Epic", summary: "crash program" })), "epic");
  assert.equal(classifyIssue(base({ type: "Subtask", summary: "x" })), "sub-task");
});

// --- tokenize / jaccard / duplicates ---------------------------------------
test("tokenize drops stopwords, short words and punctuation", () => {
  const t = tokenize("The login-page is BROKEN, again!! a an of");
  assert.ok(t.has("login") && t.has("page") && t.has("broken"));
  assert.ok(!t.has("the") && !t.has("is") && !t.has("again"));
});

test("jaccard: identical 1, disjoint 0, empty 0, half-overlap exact", () => {
  assert.equal(jaccard(new Set(["a", "b"]), new Set(["a", "b"])), 1);
  assert.equal(jaccard(new Set(["a"]), new Set(["b"])), 0);
  assert.equal(jaccard(new Set(), new Set(["a"])), 0);
  assert.equal(jaccard(new Set(["a", "b", "c"]), new Set(["b", "c", "d"])), 0.5);
});

test("findDuplicates: component and label boosts can cross the list threshold", () => {
  const issue = base({ summary: "login crash submit button", components: ["auth"], labels: ["regression"] });
  const cand = [{ key: "P-2", summary: "login crash other words here", components: ["auth"], labels: ["regression"] }];
  const [m] = findDuplicates(issue, cand);
  assert.ok(m, "boosted candidate should be listed");
  assert.equal(m.sameComponent, true);
  assert.ok(m.similarity > 0.35);
});

test("findDuplicates skips self, nulls and below-threshold candidates", () => {
  const issue = base({ summary: "login crash submit" });
  const out = findDuplicates(issue, [
    { key: "P-1", summary: "login crash submit" },
    null,
    { key: "P-3", summary: "quarterly roadmap planning" },
  ]);
  assert.deepEqual(out, []);
});

test("findDuplicates sorts by similarity and caps shared tokens", () => {
  const issue = base({ summary: "alpha bravo charlie delta echo foxtrot golf hotel india juliet" });
  const out = findDuplicates(issue, [
    { key: "P-2", summary: "alpha bravo charlie delta echo" },
    { key: "P-3", summary: "alpha bravo charlie delta echo foxtrot golf hotel india juliet" },
  ]);
  assert.equal(out[0].key, "P-3");
  assert.ok(out[0].sharedTokens.length <= 8);
  assert.equal(out[0].likelyDuplicate, true);
});

// --- normalize / adf ---------------------------------------------------------
test("normalizeIssue survives a bare issue with no fields", () => {
  const n = normalizeIssue({ key: "P-9" }, NOW);
  assert.equal(n.key, "P-9");
  assert.equal(n.type, "Unknown");
  assert.equal(n.priority, null);
  assert.equal(n.ageDays, 0);
  assert.deepEqual(n.labels, []);
  const empty = normalizeIssue(null, NOW);
  assert.equal(empty.key, null);
});

test("normalizeIssue computes age/staleness against the injected clock", () => {
  const n = normalizeIssue({
    key: "P-1",
    fields: { created: "2026-12-06T00:00:00.000Z", updated: "2026-12-13T00:00:00.000Z", comment: { comments: [{}, {}] } },
  }, NOW);
  assert.equal(n.ageDays, 14);
  assert.equal(n.staleDays, 7);
  assert.equal(n.commentCount, 2);
});

test("adfToText: nested ADF, plain string, null, truncation", () => {
  const adf = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "hello" }, { type: "text", text: "world" }] }] };
  assert.equal(adfToText(adf), "hello world");
  assert.equal(adfToText("plain"), "plain");
  assert.equal(adfToText(null), "");
  assert.equal(adfToText("x".repeat(50), 10).length, 10);
});

test("compareIssueKeys: numeric, padding, cross-project, nulls", () => {
  assert.ok(compareIssueKeys("P-5", "P-37") < 0);
  assert.ok(compareIssueKeys("P-37", "P-5") > 0);
  assert.notEqual(compareIssueKeys("P-001", "P-1"), 0);
  assert.equal(compareIssueKeys("P-1", "P-1"), 0);
  assert.ok(compareIssueKeys(null, "P-1") < 0);
  assert.ok(compareIssueKeys("A-99", "B-1") < 0);
});

// --- assignee ranking ---------------------------------------------------------
test("rankAssignees caps comment points and workload penalty", () => {
  const [row] = rankAssignees([{ accountId: "a", name: "Ada", commentCount90d: 50, openAssignedCount: 99 }]);
  assert.equal(row.score, 15 - 10);
  assert.match(row.reasons.join(" "), /\(\+15\)/);
});

test("rankAssignees ties break by fewer open items, then name", () => {
  const rows = rankAssignees([
    { accountId: "b", name: "Bob", commentCount90d: 1, openAssignedCount: 3 },
    { accountId: "a", name: "Ada", commentCount90d: 1, openAssignedCount: 3 },
    { accountId: "c", name: "Cid", commentCount90d: 2, openAssignedCount: 6 },
  ]);
  // Bob/Ada: 3-3=0, Cid: 6-6=0 — all tie at 0; fewest open first, then name.
  assert.deepEqual(rows.map((r) => r.name), ["Ada", "Bob", "Cid"]);
});

test("rankAssignees continuity bonus distinguishes assignee vs reporter", () => {
  const rows = rankAssignees(
    [{ accountId: "cur", name: "Cur" }, { accountId: "rep", name: "Rep" }],
    { reporterAccountId: "rep", currentAssigneeAccountId: "cur" },
  );
  assert.match(rows.find((r) => r.name === "Cur").reasons.join(" "), /Current assignee/);
  assert.match(rows.find((r) => r.name === "Rep").reasons.join(" "), /Reporter/);
  assert.deepEqual(rankAssignees(null), []);
  assert.deepEqual(rankAssignees(undefined), []);
});

// --- decision history ---------------------------------------------------------
function fakeStore() {
  const map = new Map();
  return { map, get: async (k) => map.get(k), set: async (k, v) => map.set(k, v) };
}

test("buildDecisionRecord validates key and score, uppercases key", () => {
  assert.throws(() => buildDecisionRecord({ issueKey: "", score: 10 }));
  assert.throws(() => buildDecisionRecord({ issueKey: "P-1", score: NaN }));
  const r = buildDecisionRecord({ issueKey: " p-1 ", score: 42, band: "Medium", at: NOW });
  assert.equal(r.issueKey, "P-1");
  assert.equal(r.id, `${NOW}#P-1`);
  assert.equal(r.actorAccountId, null);
});

test("recordDecision caps recent and per-issue lists", async () => {
  const store = fakeStore();
  for (let i = 0; i < HISTORY_MAX_RECENT + 5; i++) {
    await recordDecision(store, {
      issueKey: "P-1", score: i, band: "Low",
      at: new Date(Date.parse(NOW) + i * 1000).toISOString(),
    });
  }
  assert.equal(store.map.get(RECENT_KEY).length, HISTORY_MAX_RECENT);
  assert.equal(store.map.get(issueHistoryKey("P-1")).length, HISTORY_MAX_PER_ISSUE);
  assert.equal(store.map.get(RECENT_KEY)[0].score, HISTORY_MAX_RECENT + 4); // newest first
});

test("recordDecision same-millisecond repeats get unique ids", async () => {
  const store = fakeStore();
  const a = await recordDecision(store, { issueKey: "P-1", score: 1, band: "Low", at: NOW });
  const b = await recordDecision(store, { issueKey: "P-1", score: 2, band: "Low", at: NOW });
  assert.notEqual(a.id, b.id);
  assert.match(b.id, /#2$/);
});

test("history reads tolerate corrupt stored values", async () => {
  const store = fakeStore();
  store.map.set(RECENT_KEY, "garbage");
  assert.deepEqual(await listRecentDecisions(store, 10), { decisions: [], total: 0 });
  store.map.set(RECENT_KEY, [{ nope: true }, { issueKey: "P-1", score: 1 }, null]);
  const out = await listRecentDecisions(store, 10);
  assert.equal(out.total, 1);
  assert.deepEqual(await listIssueDecisions(store, ""), { decisions: [], total: 0 });
});

test("listRecentDecisions clamps limit to 1..25", async () => {
  const store = fakeStore();
  store.map.set(RECENT_KEY, Array.from({ length: 30 }, (_, i) => ({ issueKey: `P-${i}`, score: i })));
  assert.equal((await listRecentDecisions(store, 0)).decisions.length, 1);
  assert.equal((await listRecentDecisions(store, 999)).decisions.length, 25);
  assert.equal((await listRecentDecisions(store, "junk")).decisions.length, 10);
});

// --- auto-triage thresholds ---------------------------------------------------
test("decideAutoTriage score boundary 39/40", () => {
  assert.equal(decideAutoTriage({ score: 39, duplicates: [] }).shouldComment, false);
  assert.equal(decideAutoTriage({ score: 40, duplicates: [] }).shouldComment, true);
});

test("decideAutoTriage duplicate boundary 0.54/0.55 with low score", () => {
  assert.equal(decideAutoTriage({ score: 10, duplicates: [{ similarity: 0.54 }] }).shouldComment, false);
  const hit = decideAutoTriage({ score: 10, duplicates: [{ similarity: 0.55 }] });
  assert.equal(hit.shouldComment, true);
  assert.equal(hit.dupHit, true);
  assert.equal(hit.scoreHit, false);
});

test("decideAutoTriage survives garbage input", () => {
  assert.equal(decideAutoTriage().shouldComment, false);
  assert.equal(decideAutoTriage({ score: "high", duplicates: "x" }).shouldComment, false);
  assert.equal(decideAutoTriage({ score: NaN, duplicates: [null, {}] }).topSimilarity, 0);
});

test("topReasons sorts by points, drops non-positive, caps count", () => {
  const reasons = topReasons([
    { points: 5, reason: "five" },
    { points: -10, reason: "penalty" },
    { points: 24, reason: "big" },
    { points: 10, reason: "ten" },
    { points: 15, reason: "fifteen" },
  ]);
  assert.deepEqual(reasons, ["big", "fifteen", "ten"]);
  assert.deepEqual(topReasons(null), []);
});

test("extractIssueKey accepts event shapes, rejects garbage", () => {
  assert.equal(extractIssueKey({ issue: { key: "mobl-37" } }), "MOBL-37");
  assert.equal(extractIssueKey({ context: { jira: { issueKey: "P-2" } } }), "P-2");
  assert.equal(extractIssueKey({ issue: { key: "not a key!" } }), null);
  assert.equal(extractIssueKey(null), null);
  assert.equal(extractIssueKey({ issue: { key: 42 } }), null);
});

// --- search pagination ---------------------------------------------------------
const page = (issues, isLast, nextPageToken) => ({
  status: 200, ok: true,
  json: async () => ({ issues, isLast, ...(nextPageToken ? { nextPageToken } : {}) }),
});
const rawIssue = (key) => ({ key, fields: { summary: key } });

test("searchAllIssues follows nextPageToken and stops on the last page", async () => {
  const seenTokens = [];
  jiraStub = (url, opts) => {
    const body = JSON.parse(opts.body);
    assert.ok(!("startAt" in body), "enhanced search rejects startAt (production 400 regression)");
    seenTokens.push(body.nextPageToken || null);
    const start = body.nextPageToken ? Number(body.nextPageToken) : 0;
    const count = Math.min(100, 150 - start);
    const end = start + count;
    return page(
      Array.from({ length: count }, (_, i) => rawIssue(`P-${start + i}`)),
      end >= 150,
      end >= 150 ? null : String(end),
    );
  };
  const r = await searchAllIssues("project = P");
  assert.deepEqual(seenTokens, [null, "100"]);
  assert.equal(r.issues.length, 150);
  assert.equal(r.truncated, false);
  assert.equal(r.pages, 2);
  assert.equal(r.total, null); // enhanced search reports no total
});

test("searchAllIssues empty backlog is ok, not truncated", async () => {
  jiraStub = () => page([], true);
  const r = await searchAllIssues("project = P");
  assert.deepEqual(r.issues, []);
  assert.equal(r.truncated, false);
});

test("searchAllIssues first-page failure returns error, no issues", async () => {
  jiraStub = () => ({ status: 500, ok: false, json: async () => ({}) });
  const r = await searchAllIssues("project = P");
  assert.equal(r.ok, false);
  assert.match(r.error, /500/);
});

test("searchIssues sends fields as an array (live 400 bug regression)", async () => {
  let sent = null;
  jiraStub = (url, opts) => { sent = JSON.parse(opts.body); return page([], true); };
  await searchIssues("project = P", { fields: "summary,labels", maxResults: 5 });
  assert.deepEqual(sent.fields, ["summary", "labels"]);
  assert.equal(sent.maxResults, 5);
});
