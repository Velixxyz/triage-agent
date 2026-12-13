// Auto-triage on issue creation (v2.7.0, audit item #10; v2.7.1 clock fix).
//
// A Forge product trigger (avi:jira:created:issue) scores every newly
// created issue with the SAME deterministic model as the Rovo actions
// (src/scoring.js — untouched) and checks for duplicates in the same
// project. When the issue looks worth a human's attention it posts ONE
// suggestion comment: score, band, top reasons, duplicate candidates.
//
// HARD GATE — suggestion only: this module has no code path that changes
// an issue field. It never sets priority, assignee or labels; the only
// Jira write it can perform is adding a comment (injected as
// `postComment`). Applying a decision still requires a human to confirm
// the exact change in Rovo Chat via apply-triage, exactly as before.
//
// Comment threshold (documented, deliberate): comment only when the
// final score is >= 40 (Medium band or above) OR a duplicate candidate
// reaches similarity >= 0.55 (the same "likely duplicate" bar the rest
// of the app uses). Trivial issues get no bot comment — a suggestion on
// every issue would train the team to ignore the bot.
//
// Idempotency: a Forge KVS marker per issue key
// (triage:autotriage:<KEY>) records the outcome of the first delivery
// ("commented" / "below-threshold" / "pending"). A redelivered trigger
// that sees a marker exits without commenting again. The marker is
// claimed ("pending") BEFORE the comment is posted and removed again
// (best effort) if the post fails, so a later redelivery can retry.
//
// Known race, stated honestly: KVS has no compare-and-swap, so two
// deliveries running at the same instant can both observe "no marker"
// before either claim lands, and both could post. The claim-first order
// keeps that window to the milliseconds between the marker read and the
// claim write; the worst case is one duplicate ADVISORY comment — never
// a field change, because this module cannot write fields at all.
// Forge delivers product events at-least-once in practice but does not
// run the same event concurrently in normal operation, so the window is
// theoretical; it is documented rather than papered over.
//
// Hostile/malformed payloads never throw: every failure path returns a
// { commented: false, skipped, notes } result and logs one line.

import { normalizeIssue, scoreIssue } from "./scoring.js";

export const AUTO_TRIAGE_MIN_SCORE = 40;
export const AUTO_TRIAGE_DUP_THRESHOLD = 0.55;
export const autoTriageMarkerKey = (issueKey) => `triage:autotriage:${issueKey}`;

// Error text for notes/logs that survives non-Error throws (a thrown
// null/undefined/string must not render as the misleading "null").
const errText = (e) => String(e?.message ?? e ?? "unknown error");

const ISSUE_KEY_RE = /^[A-Z0-9]+-\d+$/;

/**
 * Pull a validated issue key out of a Forge product-trigger event.
 * The created-issue event carries the issue at event.issue.key; the
 * fallbacks cover context-shaped payloads. Returns null for anything
 * that does not look like a Jira key (garbage in, clean exit out).
 */
export function extractIssueKey(event) {
  const candidates = [
    event?.issue?.key,
    event?.issueKey,
    event?.context?.jira?.issueKey,
    event?.key,
  ];
  for (const c of candidates) {
    if (typeof c !== "string") continue;
    const key = c.trim().toUpperCase();
    if (ISSUE_KEY_RE.test(key)) return key;
  }
  return null;
}

/**
 * Decide whether an auto-triage suggestion is worth posting.
 * `score` is the final deterministic score (duplicate penalty already
 * applied by the caller when a likely duplicate exists); `duplicates`
 * is the findDuplicates() result. Pure and total: bad input decides
 * "no comment" instead of throwing.
 */
export function decideAutoTriage({ score, duplicates } = {}) {
  const s = Number.isFinite(score) ? score : 0;
  const dups = Array.isArray(duplicates) ? duplicates : [];
  const topSimilarity = dups.reduce((m, d) => Math.max(m, Number(d?.similarity) || 0), 0);
  const scoreHit = s >= AUTO_TRIAGE_MIN_SCORE;
  const dupHit = topSimilarity >= AUTO_TRIAGE_DUP_THRESHOLD;
  return {
    shouldComment: scoreHit || dupHit,
    scoreHit,
    dupHit,
    topSimilarity,
    reason: scoreHit && dupHit
      ? `score ${s} >= ${AUTO_TRIAGE_MIN_SCORE} and duplicate similarity ${topSimilarity} >= ${AUTO_TRIAGE_DUP_THRESHOLD}`
      : scoreHit
        ? `score ${s} >= ${AUTO_TRIAGE_MIN_SCORE}`
        : dupHit
          ? `duplicate similarity ${topSimilarity} >= ${AUTO_TRIAGE_DUP_THRESHOLD}`
          : `score ${s} < ${AUTO_TRIAGE_MIN_SCORE} and no duplicate >= ${AUTO_TRIAGE_DUP_THRESHOLD}`,
  };
}

/** Top 2-3 positive scoring reasons, strongest first (deterministic). */
export function topReasons(breakdown, max = 3) {
  return (Array.isArray(breakdown) ? breakdown : [])
    .filter((b) => b && Number(b.points) > 0 && typeof b.reason === "string")
    .slice()
    .sort((a, b) => b.points - a.points)
    .slice(0, max)
    .map((b) => b.reason);
}

/**
 * Build the suggestion comment as plain text lines + an ADF document
 * (Jira REST v3 requires ADF for comment bodies). Pure: the same input
 * always builds the same comment. The text states plainly that no
 * field was changed and the final decision stays with the team.
 */
export function buildAutoTriageComment({ key, score, band, breakdown, duplicates } = {}) {
  const reasons = topReasons(breakdown, 3);
  const dups = (Array.isArray(duplicates) ? duplicates : []).slice(0, 3);
  const lines = [
    `Auto-triage suggestion for ${key}: score ${score}/100 (${band}).`,
  ];
  if (reasons.length > 0) lines.push(`Top reasons: ${reasons.join("; ")}.`);
  if (dups.length > 0) {
    const list = dups
      .map((d) => `${d.key} (${Math.round((Number(d.similarity) || 0) * 100)}% similar)`)
      .join(", ");
    lines.push(`Possible duplicates in this project: ${list}. Please check before starting work.`);
  }
  lines.push(
    "This is a suggestion only — no priority, assignee or label was changed. " +
      "The final decision stays with the team: discuss it in Rovo Chat and apply the agreed change with apply-triage after confirmation.",
  );
  lines.push(
    `Posted by Triage Agent because the score reached ${AUTO_TRIAGE_MIN_SCORE} or a likely duplicate (>= ${Math.round(AUTO_TRIAGE_DUP_THRESHOLD * 100)}% similar) was found.`,
  );

  const para = (text) => ({
    type: "paragraph",
    content: [{ type: "text", text }],
  });
  const adf = {
    type: "doc",
    version: 1,
    content: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: `Auto-triage suggestion for ${key}: ` },
          { type: "text", text: `score ${score}/100 (${band})`, marks: [{ type: "strong" }] },
          { type: "text", text: "." },
        ],
      },
      ...(reasons.length > 0
        ? [{
            type: "bulletList",
            content: reasons.map((r) => ({
              type: "listItem",
              content: [para(r)],
            })),
          }]
        : []),
      ...lines.slice(reasons.length > 0 ? 2 : 1).map(para),
    ],
  };
  return { text: lines.join("\n"), adf };
}

/**
 * Run auto-triage for one trigger event. All side effects are injected
 * so tests drive this without Forge:
 *   deps.getIssue(key)        -> { ok, issue, error }   (asApp read)
 *   deps.findDuplicates(issue)-> Promise<duplicates[]>  (same-project)
 *   deps.getMarker(key)       -> Promise<marker|null>   (KVS)
 *   deps.setMarker(key, val)  -> Promise<void>          (KVS)
 *   deps.deleteMarker(key)    -> Promise<void>          (KVS, best effort)
 *   deps.postComment(key, adf)-> { ok, commentId, error }
 *   deps.now()                -> ISO string (optional clock; drives BOTH the
 *                                age/staleness scoring and marker timestamps,
 *                                so tests can pin "today" — v2.7.1)
 * There is deliberately NO update-issue dependency: the hard gate
 * (never change a field) holds by construction, not by discipline.
 * Never throws; returns { commented, skipped, key, score, band, notes }.
 */
export async function runAutoTriage(event, deps = {}) {
  const notes = [];
  const now = typeof deps.now === "function" ? deps.now : () => new Date().toISOString();
  try {
    const key = extractIssueKey(event);
    if (!key) return { commented: false, skipped: "no-valid-issue-key", key: null, notes };

    // Idempotency: any existing marker means this issue was already
    // handled (commented, evaluated below threshold, or claimed).
    let marker = null;
    try {
      marker = await deps.getMarker(key);
    } catch (e) {
      notes.push(`marker read failed, continuing without dedupe guarantee: ${errText(e)}`);
    }
    if (marker) {
      return { commented: false, skipped: "already-handled", key, notes, markerOutcome: marker.outcome || null };
    }

    const got = await deps.getIssue(key);
    if (!got?.ok || !got.issue) {
      // Issue deleted, not yet visible, or unreadable as the app:
      // exit clean WITHOUT a marker, so a redelivery can still succeed.
      notes.push(`issue could not be read: ${got?.error || "unknown error"}`);
      return { commented: false, skipped: "issue-unreadable", key, notes };
    }

    // v2.7.1: score against the injected clock, not the wall clock.
    // Before this, deps.now only stamped markers while normalizeIssue
    // defaulted to the real date, so fixed-date fixtures drifted as
    // they aged (82/82 on 6 Dec 2026, 78/82 a week later). Production
    // passes no clock and gets the real date, exactly as before. One
    // snapshot (nowIso) drives scoring AND every marker stamp below,
    // so a run crossing midnight cannot score on one day and stamp
    // the marker on the next.
    const nowIso = now();
    const norm = normalizeIssue(got.issue, nowIso);
    let duplicates = [];
    try {
      duplicates = (await deps.findDuplicates(got.issue)) || [];
    } catch (e) {
      notes.push(`duplicate check failed, scoring without it: ${errText(e)}`);
      duplicates = [];
    }
    const likelyDuplicate = duplicates.some((d) => d?.likelyDuplicate);
    const s = scoreIssue(norm, { likelyDuplicate });
    // scoreIssue is fuzz-proven to always return a finite 0-100 score;
    // if that invariant ever breaks, say so in the notes instead of
    // letting decideAutoTriage's defensive coercion hide it.
    if (!Number.isFinite(s.score)) notes.push(`scorer returned a non-finite score (${s.score}); treated as below threshold`);
    const decision = decideAutoTriage({ score: s.score, duplicates });

    if (!decision.shouldComment) {
      try {
        await deps.setMarker(key, { outcome: "below-threshold", score: s.score, band: s.band, at: nowIso });
      } catch (e) {
        notes.push(`marker write failed: ${errText(e)}`);
      }
      return { commented: false, skipped: "below-threshold", key, score: s.score, band: s.band, notes, reason: decision.reason };
    }

    // Claim before posting (see race note in the file header).
    try {
      await deps.setMarker(key, { outcome: "pending", score: s.score, band: s.band, at: nowIso });
    } catch (e) {
      notes.push(`marker claim failed, posting without dedupe guarantee: ${errText(e)}`);
    }

    const comment = buildAutoTriageComment({ key, score: s.score, band: s.band, breakdown: s.breakdown, duplicates });
    const posted = await deps.postComment(key, comment.adf);
    if (!posted?.ok) {
      notes.push(`comment could not be posted: ${posted?.error || "unknown error"}`);
      try {
        await deps.deleteMarker(key);
      } catch {
        // Best effort only: a stuck "pending" marker suppresses a retry,
        // which is the safe direction (no duplicate comment).
      }
      return { commented: false, skipped: "comment-failed", key, score: s.score, band: s.band, notes };
    }

    try {
      await deps.setMarker(key, { outcome: "commented", score: s.score, band: s.band, commentId: posted.commentId || null, at: nowIso });
    } catch (e) {
      notes.push(`marker update failed after posting: ${errText(e)}`);
    }
    return {
      commented: true,
      skipped: null,
      key,
      score: s.score,
      band: s.band,
      commentId: posted.commentId || null,
      duplicates: duplicates.slice(0, 3),
      notes,
      reason: decision.reason,
    };
  } catch (e) {
    // Last-resort guard: a trigger handler must never crash the platform
    // invocation or, worse, retry-loop on a poison payload.
    notes.push(`auto-triage failed safely: ${errText(e)}`);
    return { commented: false, skipped: "error", key: extractIssueKey(event), notes };
  }
}
