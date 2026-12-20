// Issue-panel model + apply gate tests (pure logic, no Forge).
import test from "node:test";
import assert from "node:assert/strict";
import {
  suggestedPriorityForBand,
  rankInBacklog,
  buildPanelModel,
  sanitizeLabels,
  validatePanelApply,
} from "../src/panel.js";

const norm = (over = {}) => ({
  key: "PROJ-1",
  summary: "Login crashes",
  status: "To Do",
  priority: "High",
  assignee: null,
  labels: [],
  ...over,
});
const scored = (over = {}) => ({
  score: 90,
  band: "Critical",
  classification: "bug",
  breakdown: [{ rule: "priority", points: 24, reason: "Priority High (+24)" }],
  ...over,
});

test("band maps to suggested priority for every band", () => {
  assert.equal(suggestedPriorityForBand("Critical"), "Highest");
  assert.equal(suggestedPriorityForBand("High"), "High");
  assert.equal(suggestedPriorityForBand("Medium"), "Medium");
  assert.equal(suggestedPriorityForBand("Low"), "Low");
  assert.equal(suggestedPriorityForBand("Backlog"), "Lowest");
  assert.equal(suggestedPriorityForBand("nonsense"), "Medium");
});

test("rankInBacklog is 1-based and uses score/age/key order", () => {
  const rows = [
    { key: "P-2", score: 50, ageDays: 10 },
    { key: "P-1", score: 90, ageDays: 1 },
    { key: "P-3", score: 50, ageDays: 30 },
  ];
  assert.deepEqual(rankInBacklog(rows, "P-1"), { rank: 1, total: 3 });
  assert.deepEqual(rankInBacklog(rows, "P-3"), { rank: 2, total: 3 }); // tie: older first
  assert.deepEqual(rankInBacklog(rows, "P-2"), { rank: 3, total: 3 });
});

test("rankInBacklog returns null rank when issue is not in the open backlog", () => {
  assert.deepEqual(rankInBacklog([{ key: "P-1", score: 1, ageDays: 0 }], "P-9"), { rank: null, total: 1 });
  assert.deepEqual(rankInBacklog(null, "P-1"), { rank: null, total: 0 });
  assert.deepEqual(rankInBacklog(undefined, null), { rank: null, total: 0 });
});

test("buildPanelModel carries score, breakdown, rank and suggestion", () => {
  const m = buildPanelModel({
    norm: norm(),
    scoreResult: scored(),
    backlogRows: [
      { key: "PROJ-2", score: 95, ageDays: 5 },
      { key: "PROJ-1", score: 90, ageDays: 5 },
    ],
    duplicates: [{ key: "PROJ-7", summary: "same crash", similarity: 0.8, likelyDuplicate: true }],
  });
  assert.equal(m.score, 90);
  assert.equal(m.band, "Critical");
  assert.equal(m.rank, 2);
  assert.equal(m.backlogConsidered, 2);
  assert.equal(m.suggestedPriority, "Highest");
  assert.equal(m.applyNeeded, true);
  assert.equal(m.duplicates[0].likelyDuplicate, true);
  assert.match(m.confirmText, /Set priority to Highest and add label "triaged" on PROJ-1/);
});

test("buildPanelModel disables apply when already matching + labelled", () => {
  const m = buildPanelModel({
    norm: norm({ priority: "Highest", labels: ["Triaged"] }),
    scoreResult: scored(),
    backlogRows: [{ key: "PROJ-1", score: 90, ageDays: 5 }],
    duplicates: [],
  });
  assert.equal(m.alreadyTriaged, true);
  assert.equal(m.applyNeeded, false);
  assert.doesNotMatch(m.confirmText, /add label/);
});

test("buildPanelModel notes truncation and missing rank honestly", () => {
  const truncated = buildPanelModel({
    norm: norm(), scoreResult: scored(),
    backlogRows: [{ key: "PROJ-1", score: 90, ageDays: 1 }],
    duplicates: [], truncated: true, backlogTotal: 1500,
  });
  assert.match(truncated.rankNote, /first 1 open issues/);
  assert.equal(truncated.backlogTotal, 1500);
  const missing = buildPanelModel({
    norm: norm({ status: "Done" }), scoreResult: scored(),
    backlogRows: [], duplicates: [],
  });
  assert.equal(missing.rank, null);
  assert.match(missing.rankNote, /Not in the open backlog/);
});

test("buildPanelModel caps duplicates at 3 and survives empty input", () => {
  const dups = Array.from({ length: 6 }, (_, i) => ({ key: `P-${i}`, summary: "x", similarity: 0.5 }));
  const m = buildPanelModel({ norm: norm(), scoreResult: scored(), backlogRows: [], duplicates: dups });
  assert.equal(m.duplicates.length, 3);
  const empty = buildPanelModel();
  assert.equal(empty.score, 0);
  assert.equal(empty.band, "Backlog");
  assert.deepEqual(empty.breakdown, []);
});

test("sanitizeLabels lowercases, strips junk, dedupes", () => {
  assert.deepEqual(sanitizeLabels(" Triaged, ready!, TRIAGED, a b, ok_label "), ["triaged", "ready", "ab", "ok_label"]);
  assert.deepEqual(sanitizeLabels(""), []);
  assert.deepEqual(sanitizeLabels(null), []);
});

test("validatePanelApply rejects without explicit confirmation", () => {
  const v = validatePanelApply({ issueKey: "PROJ-1", priority: "Highest", addLabels: "triaged" });
  assert.equal(v.ok, false);
  assert.match(v.error, /Confirmation required/);
  assert.equal(validatePanelApply({ issueKey: "PROJ-1", priority: "Highest", confirmed: "yes" }).ok, false);
});

test("validatePanelApply accepts a confirmed, well-formed request", () => {
  const v = validatePanelApply({ issueKey: " proj-1 ", priority: "Highest", addLabels: "Triaged", confirmed: true });
  assert.deepEqual(v, { ok: true, issueKey: "PROJ-1", priority: "Highest", labels: ["triaged"] });
});

test("validatePanelApply rejects bad keys, priorities and empty applies", () => {
  assert.equal(validatePanelApply({ issueKey: "nope", priority: "High", confirmed: true }).ok, false);
  assert.equal(validatePanelApply({ issueKey: "PROJ-1", priority: "Urgent", confirmed: true }).ok, false);
  assert.equal(validatePanelApply({ issueKey: "PROJ-1", confirmed: true }).ok, false);
  assert.equal(validatePanelApply(null).ok, false);
});
