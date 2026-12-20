// Issue-panel resolver (UI Kit). Two definitions only:
//   getPanelData      read: score + breakdown + backlog rank + duplicates
//   applyPanelTriage  write: band-mapped priority + "triaged" label,
//                     rejected unless the panel sent confirmed: true
//                     (validatePanelApply in src/panel.js — the gate is
//                     enforced here, not only in the UI).
// Runs as the viewing user (the jira.js helpers are asUser), so the panel
// only ever shows and changes what that person could already see/do.
// Every applied decision is recorded in the same history as apply-triage.

import ResolverModule from "@forge/resolver";

// CJS/ESM interop: the Forge bundler resolves the default export to the
// Resolver class; plain Node ESM (unit tests importing src/index.js)
// gets the CommonJS exports object with the class on .default.
const Resolver = ResolverModule.default || ResolverModule;
import { getIssue, searchIssues, searchAllIssues, priorityIdByName, updateIssue } from "../jira.js";
import { normalizeIssue, scoreIssue, findDuplicates, tokenize } from "../scoring.js";
import { buildPanelModel, validatePanelApply } from "../panel.js";
import { recordDecision } from "../history.js";

const resolver = new Resolver();

function issueKeyFrom(req) {
  const raw = req?.payload?.issueKey || req?.context?.extension?.issue?.key || "";
  const key = String(raw).trim().toUpperCase();
  return /^[A-Z0-9]+-\d+$/.test(key) ? key : null;
}

async function duplicatesFor(issue) {
  const norm = normalizeIssue(issue);
  const tokens = [...tokenize(`${norm.summary} ${norm.descriptionText}`)].slice(0, 6);
  if (tokens.length === 0) return [];
  const project = (issue.key || "").split("-")[0];
  const clauses = tokens.map((t) => `summary ~ "${t}"`).join(" OR ");
  const r = await searchIssues(`project = ${project} AND (${clauses})`, {
    fields: "summary,labels,components",
    maxResults: 20,
  });
  if (!r.ok) return [];
  const candidates = r.issues.map((i) => ({
    key: i.key,
    summary: i.fields.summary,
    descriptionText: "",
    components: (i.fields.components || []).map((c) => c.name),
    labels: i.fields.labels || [],
  }));
  return findDuplicates(norm, candidates);
}

resolver.define("getPanelData", async (req) => {
  try {
    const key = issueKeyFrom(req);
    if (!key) return { error: "No issue key in panel context." };
    const got = await getIssue(key);
    if (!got.ok) return { error: got.error };
    const norm = normalizeIssue(got.issue);
    const duplicates = await duplicatesFor(got.issue).catch(() => []);
    const likelyDuplicate = duplicates.some((d) => d.likelyDuplicate);
    const scoreResult = scoreIssue(norm, { likelyDuplicate });

    // Rank inside the project's open backlog (same fetch + order as the
    // triage-backlog action, capped at 1,000 issues). A failed backlog
    // fetch degrades to "rank unavailable", never a broken panel.
    let backlogRows = [];
    let truncated = false;
    let backlogTotal = null;
    const project = key.split("-")[0];
    const backlog = await searchAllIssues(`project = ${project} AND statusCategory != Done`).catch(() => null);
    if (backlog?.ok) {
      backlogRows = backlog.issues.map((raw) => {
        const n = normalizeIssue(raw);
        return { key: n.key, score: scoreIssue(n).score, ageDays: n.ageDays };
      });
      truncated = Boolean(backlog.truncated || backlog.partialError);
      backlogTotal = backlog.total;
    }
    return buildPanelModel({ norm, scoreResult, backlogRows, duplicates, truncated, backlogTotal });
  } catch (e) {
    return { error: `Panel failed: ${String(e?.message || e)}` };
  }
});

resolver.define("applyPanelTriage", async (req) => {
  try {
    const v = validatePanelApply(req?.payload);
    if (!v.ok) return { error: v.error };
    const got = await getIssue(v.issueKey);
    if (!got.ok) return { error: got.error };
    const norm = normalizeIssue(got.issue);
    const fields = {};
    const applied = {};
    const previous = {};
    if (v.priority) {
      const p = await priorityIdByName(v.priority);
      if (!p.ok) return { error: p.error };
      fields.priority = { id: p.id };
      applied.priority = p.name;
      previous.priority = norm.priority;
    }
    if (v.labels.length > 0) {
      const merged = [...new Set([...(norm.labels || []).map((l) => l.toLowerCase()), ...v.labels])];
      fields.labels = merged;
      applied.labelsAdded = v.labels;
      previous.labels = norm.labels;
    }
    const updated = await updateIssue(v.issueKey, fields);
    if (!updated.ok) return { error: updated.error };
    const s = scoreIssue(norm);
    let decisionRecorded = false;
    try {
      await recordDecision(null, {
        issueKey: v.issueKey,
        score: s.score,
        band: s.band,
        applied,
        previous,
        actorAccountId: req?.context?.accountId || null,
      });
      decisionRecorded = true;
    } catch {
      // History failure never fails the Jira write it records.
    }
    return { ok: true, key: v.issueKey, applied, previous, score: s.score, band: s.band, decisionRecorded };
  } catch (e) {
    return { error: `Apply failed: ${String(e?.message || e)}` };
  }
});

export const handler = resolver.getDefinitions();
