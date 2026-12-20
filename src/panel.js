// Issue-panel view model + apply-request validation (pure, no Forge I/O).
//
// The panel (src/frontend/index.jsx) renders exactly this model and the
// resolver (src/resolvers/index.js) builds it from live Jira data. Keeping
// the shape + the write gate here means both are unit-tested without a
// site: the panel can only ever propose the band-mapped priority plus the
// "triaged" label, and apply is rejected unless the user confirmed the
// exact change in the panel (two-step confirm in the UI).

import { compareTriageRows } from "./scoring.js";

export const PANEL_LABEL = "triaged";

const BAND_PRIORITY = {
  Critical: "Highest",
  High: "High",
  Medium: "Medium",
  Low: "Low",
  Backlog: "Lowest",
};

export function suggestedPriorityForBand(band) {
  return BAND_PRIORITY[band] || "Medium";
}

/**
 * 1-based rank of `issueKey` among backlog rows { key, score, ageDays },
 * using the same total order as triage-backlog. Returns
 * { rank, total } with rank null when the issue is not in the open
 * backlog (e.g. it is Done, or beyond the fetch cap).
 */
export function rankInBacklog(rows, issueKey) {
  const list = Array.isArray(rows) ? rows.slice() : [];
  list.sort(compareTriageRows);
  const idx = list.findIndex((r) => r && r.key === issueKey);
  return { rank: idx === -1 ? null : idx + 1, total: list.length };
}

/**
 * Build the panel model from already-fetched facts.
 *   norm         normalizeIssue() output for the open issue
 *   scoreResult  scoreIssue() output (duplicate penalty already applied)
 *   backlogRows  [{ key, score, ageDays }] for the project's open issues
 *   duplicates   findDuplicates() output (may be [])
 *   truncated    true when the backlog fetch hit its cap
 *   backlogTotal site-reported open-issue total, when known
 */
export function buildPanelModel({ norm, scoreResult, backlogRows, duplicates, truncated, backlogTotal } = {}) {
  const { rank, total } = rankInBacklog(backlogRows, norm?.key);
  const suggestedPriority = suggestedPriorityForBand(scoreResult?.band);
  const alreadyTriaged = (norm?.labels || []).some((l) => String(l).toLowerCase() === PANEL_LABEL);
  const priorityMatches = norm?.priority === suggestedPriority;
  return {
    key: norm?.key || null,
    summary: norm?.summary || "",
    status: norm?.status || "Unknown",
    currentPriority: norm?.priority || null,
    assignee: norm?.assignee || null,
    score: scoreResult?.score ?? 0,
    band: scoreResult?.band || "Backlog",
    classification: scoreResult?.classification || "task",
    breakdown: (scoreResult?.breakdown || []).map((b) => ({ rule: b.rule, points: b.points, reason: b.reason })),
    rank,
    backlogConsidered: total,
    backlogTotal: typeof backlogTotal === "number" ? backlogTotal : null,
    rankNote: rank === null
      ? "Not in the open backlog ranking (Done, or beyond the fetch cap)."
      : truncated
        ? `Ranked among the first ${total} open issues fetched; the project has more.`
        : `Ranked among ${total} open issue(s) in this project.`,
    duplicates: (Array.isArray(duplicates) ? duplicates : []).slice(0, 3).map((d) => ({
      key: d.key,
      summary: d.summary || "",
      similarity: d.similarity,
      likelyDuplicate: Boolean(d.likelyDuplicate),
    })),
    suggestedPriority,
    suggestedLabel: PANEL_LABEL,
    alreadyTriaged,
    // Nothing to change when priority already matches AND the label is on:
    // the UI disables Apply instead of offering a no-op write.
    applyNeeded: !(priorityMatches && alreadyTriaged),
    confirmText: `Set priority to ${suggestedPriority}${alreadyTriaged ? "" : ` and add label "${PANEL_LABEL}"`} on ${norm?.key || "this issue"}? Nothing else changes.`,
  };
}

const ISSUE_KEY_RE = /^[A-Z0-9]+-\d+$/;
const PRIORITIES = new Set(["Highest", "High", "Medium", "Low", "Lowest"]);

/** Sanitize a comma-separated label string the same way apply-triage does. */
export function sanitizeLabels(raw) {
  return [...new Set(
    String(raw || "")
      .split(",")
      .map((l) => l.trim().toLowerCase().replace(/[^a-z0-9-_]/g, ""))
      .filter(Boolean),
  )];
}

/**
 * Validate a panel apply request. The confirmation gate lives here, not
 * only in the UI: a request without `confirmed: true` is rejected even
 * if a client calls the resolver directly.
 */
export function validatePanelApply(payload) {
  const issueKey = String(payload?.issueKey || "").trim().toUpperCase();
  if (!ISSUE_KEY_RE.test(issueKey)) return { ok: false, error: "A valid issue key is required." };
  if (payload?.confirmed !== true) {
    return { ok: false, error: "Confirmation required: review the exact change in the panel first." };
  }
  const priority = payload?.priority ? String(payload.priority) : null;
  if (priority !== null && !PRIORITIES.has(priority)) {
    return { ok: false, error: `Unknown priority "${priority}".` };
  }
  const labels = sanitizeLabels(payload?.addLabels);
  if (!priority && labels.length === 0) {
    return { ok: false, error: "Nothing to apply: give a priority or labels to add." };
  }
  return { ok: true, issueKey, priority, labels };
}
