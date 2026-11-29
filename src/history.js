// Triage decision history — Forge Key-Value Store (@forge/kvs).
//
// Every successful apply-triage writes one record: which issue, the
// deterministic score + band it had when the decision was made, what changed
// (priority / assignee / labels added), who applied it, and when. Two lists
// are kept, both newest-first and capped so one key never grows unbounded:
//
//   triage:decisions:recent        last HISTORY_MAX_RECENT decisions, all issues
//   triage:decisions:issue:<KEY>   last HISTORY_MAX_PER_ISSUE decisions for one issue
//
// The store is injectable (first argument) so tests can pass an in-memory
// fake; production callers pass nothing and get the real `kvs` singleton.
//
// Known limit: recordDecision is read-modify-write on two keys, and KVS has
// no compare-and-swap, so two applies landing at the same instant can lose
// one history record. That is accepted: applies are human-gated (one
// confirmation per apply in chat), the Jira issue itself is never lost, and
// Jira remains the source of truth. A per-record-key + query redesign would
// remove the race but its ordering semantics cannot be verified without a
// live Forge deploy, so it is deferred, not guessed at here.
//
// Privacy: records are per site installation and readable by anyone who can
// invoke show-recent-decisions. The actor's account ID is stored as-is on
// purpose — the audit trail must say WHO applied a decision, and account IDs
// are already exposed by suggest-assignee and by apply-triage's own input.
// No secret is ever stored here — only issue keys, scores and account IDs
// the user could already see in Jira.

import { kvs } from "@forge/kvs";

export const HISTORY_MAX_RECENT = 50;
export const HISTORY_MAX_PER_ISSUE = 10;
export const RECENT_KEY = "triage:decisions:recent";
export const issueHistoryKey = (issueKey) => `triage:decisions:issue:${issueKey}`;

// A stored list is only trusted when it is an array of plain objects;
// anything else (never written, corrupt, or written by an older version)
// reads as "no decisions yet" instead of crashing the action.
function asRecordList(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((r) => r && typeof r === "object" && typeof r.issueKey === "string");
}

/**
 * Build one decision record. Pure: no I/O, so tests can pin the timestamp.
 * `at` defaults to now (ISO 8601); `id` is unique per issue + millisecond,
 * with a numeric suffix if the same issue is decided twice in one ms.
 */
export function buildDecisionRecord({ issueKey, score, band, applied, previous, actorAccountId, at }) {
  const key = String(issueKey || "").trim().toUpperCase();
  if (!key) throw new Error("issueKey is required to record a triage decision");
  if (typeof score !== "number" || !Number.isFinite(score)) {
    throw new Error("score must be a finite number to record a triage decision");
  }
  const when = at || new Date().toISOString();
  return {
    id: `${when}#${key}`,
    issueKey: key,
    score,
    band: String(band || ""),
    applied: applied && typeof applied === "object" ? { ...applied } : {},
    previous: previous && typeof previous === "object" ? { ...previous } : {},
    actorAccountId: actorAccountId ? String(actorAccountId) : null,
    at: when,
  };
}

/**
 * Append a decision to the recent list and the per-issue list, trimming
 * both to their caps. Returns the stored record. Throws when the store
 * fails — callers (apply-triage) catch that so a history failure never
 * fails the Jira write it records.
 */
export async function recordDecision(store, input) {
  const db = store || kvs;
  const record = buildDecisionRecord(input);
  const recent = asRecordList(await db.get(RECENT_KEY));
  const perIssue = asRecordList(await db.get(issueHistoryKey(record.issueKey)));
  // Same-millisecond repeat for one issue: keep ids unique.
  let id = record.id;
  let n = 2;
  while (recent.some((r) => r.id === id) || perIssue.some((r) => r.id === id)) {
    id = `${record.id}#${n}`;
    n += 1;
  }
  const stored = { ...record, id };
  await db.set(RECENT_KEY, [stored, ...recent].slice(0, HISTORY_MAX_RECENT));
  await db.set(issueHistoryKey(record.issueKey), [stored, ...perIssue].slice(0, HISTORY_MAX_PER_ISSUE));
  return stored;
}

/**
 * Read the N most recent decisions (newest first). `limit` clamps to 1..25.
 * Returns { decisions, total } — total is the number kept in storage
 * (capped at HISTORY_MAX_RECENT), not the number returned.
 */
export async function listRecentDecisions(store, limit = 10) {
  const db = store || kvs;
  const raw = Number(limit);
  const n = Number.isFinite(raw) ? Math.max(1, Math.min(25, Math.trunc(raw))) : 10;
  const recent = asRecordList(await db.get(RECENT_KEY));
  return { decisions: recent.slice(0, n), total: recent.length };
}

/** Read the decisions recorded for one issue (newest first, capped). */
export async function listIssueDecisions(store, issueKey) {
  const db = store || kvs;
  const key = String(issueKey || "").trim().toUpperCase();
  if (!key) return { decisions: [], total: 0 };
  const list = asRecordList(await db.get(issueHistoryKey(key)));
  return { decisions: list, total: list.length };
}
