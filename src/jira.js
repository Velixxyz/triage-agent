// Jira Cloud REST API helpers. Rovo action calls run as the user chatting
// with Rovo (asUser), so results are permission-filtered to what that
// person can already see. The auto-triage product trigger has no user
// session, so its three helpers run as the app (asApp) instead — see the
// AsApp variants at the bottom. Both variants share one implementation;
// only the Forge client differs.
import api, { route } from "@forge/api";
import { adfToText } from "./scoring.js";

export const ISSUE_FIELDS = [
  "summary",
  "issuetype",
  "status",
  "priority",
  "assignee",
  "reporter",
  "labels",
  "components",
  "created",
  "updated",
  "description",
  "comment",
].join(",");

async function getIssueWith(client, issueKey) {
  const res = await client.requestJira(route`/rest/api/3/issue/${issueKey}?fields=${ISSUE_FIELDS}`);
  if (res.status === 404) return { ok: false, error: `${issueKey} does not exist or you cannot see it.` };
  if (!res.ok) return { ok: false, error: `Could not read ${issueKey} (${res.status}).` };
  const issue = await res.json();
  // Flatten the ADF description once, so the scorer sees plain text.
  issue.fields.descriptionText = adfToText(issue.fields.description, 2000);
  return { ok: true, issue };
}

/** Read one issue by key (as the chatting user). Returns { ok, issue, error }. */
export async function getIssue(issueKey) {
  return getIssueWith(api.asUser(), issueKey);
}

/** Read one issue by key as the app (product triggers have no user session). */
export async function getIssueAsApp(issueKey) {
  return getIssueWith(api.asApp(), issueKey);
}

/**
 * Search issues with JQL (POST /rest/api/3/search/jql — the enhanced
 * search API; GET/POST /search was removed). Returns
 * { ok, issues, isLast, nextPageToken, error }.
 *
 * Pagination is by continuation token ONLY: pass the previous page's
 * `nextPageToken` back in; the last page has none. There is no `startAt`
 * and no `total` in this API — sending the old offset parameter is
 * rejected with 400 (live bug 20 Dec 2026: production v3.0.0 triage
 * backlog failed with "400" for every query, with and without a project
 * key, because v2.5.0 had added `startAt` for paging and the unit-test
 * stub accepted it; the older dev install without `startAt` worked).
 * The JQL must also be BOUNDED (a search restriction such as a project
 * clause) or the endpoint returns 400 "Unbounded JQL queries are not
 * allowed here" — callers ranking across projects must include a
 * restriction (see triageBacklog's `project is not EMPTY`).
 */
async function searchIssuesWith(client, jql, { fields = ISSUE_FIELDS, maxResults = 25, nextPageToken = null } = {}) {
  // POST /search/jql expects `fields` as an ARRAY of strings; a
  // comma-separated string is rejected with 400 (live bug found 23 Nov 2026:
  // every duplicate search failed until this was fixed).
  const fieldList = Array.isArray(fields)
    ? fields
    : String(fields).split(",").map((f) => f.trim()).filter(Boolean);
  const body = { jql, fields: fieldList, maxResults };
  // First page: omit the token entirely (a null/absent token is the
  // documented first-page form; never send legacy offset fields).
  if (nextPageToken) body.nextPageToken = nextPageToken;
  const res = await client.requestJira(route`/rest/api/3/search/jql`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    // Surface Jira's own errorMessages: a bare "(400)" hid the real cause
    // (unbounded JQL vs bad parameter) behind agent guesswork.
    let detail = "";
    try {
      const errBody = await res.json();
      const messages = Array.isArray(errBody?.errorMessages) ? errBody.errorMessages : [];
      const fieldErrors = errBody?.errors && typeof errBody.errors === "object"
        ? Object.entries(errBody.errors).map(([k, v]) => `${k}: ${v}`)
        : [];
      detail = [...messages, ...fieldErrors].filter(Boolean).join("; ");
    } catch {
      detail = "";
    }
    return { ok: false, issues: [], error: `Issue search failed (${res.status})${detail ? `: ${detail}` : ""}.` };
  }
  const data = await res.json();
  const issues = Array.isArray(data.issues) ? data.issues : [];
  for (const issue of issues) {
    issue.fields.descriptionText = adfToText(issue.fields.description, 500);
  }
  return {
    ok: true,
    issues,
    isLast: data.isLast !== false,
    nextPageToken: typeof data.nextPageToken === "string" && data.nextPageToken ? data.nextPageToken : null,
    // Enhanced search returns no total; keep the field null so callers
    // report truncation from the token/cap, never from a stale count.
    total: null,
  };
}

export async function searchIssues(jql, opts = {}) {
  return searchIssuesWith(api.asUser(), jql, opts);
}

/** Search issues as the app (auto-triage trigger duplicate check). */
export async function searchIssuesAsApp(jql, opts = {}) {
  return searchIssuesWith(api.asApp(), jql, opts);
}

// Safety cap for full-backlog fetches: 10 pages x 100 rows = 1000 issues.
// Rovo actions give up after ~20s, so an unbounded loop over a 10k-issue
// backlog would time out instead of ranking anything.
export const SEARCH_ALL_MAX_PAGES = 10;

/**
 * Fetch ALL issues matching a JQL, page by page (100 rows per request),
 * following the enhanced-search continuation token. Returns
 * { ok, issues, total, truncated, pages, partialError, error } where
 * `total` is always null (the API reports none). `truncated` means the
 * page cap stopped the walk while Jira still had a next page; the
 * caller must say so. A failed page AFTER the first does not throw the
 * ranking away: already-fetched issues are returned with `partialError`.
 */
export async function searchAllIssues(jql, { fields = ISSUE_FIELDS, pageSize = 100 } = {}) {
  const all = [];
  let pages = 0;
  let partialError = null;
  let nextPageToken = null;
  let morePages = false;
  for (let page = 0; page < SEARCH_ALL_MAX_PAGES; page++) {
    const r = await searchIssues(jql, { fields, maxResults: pageSize, nextPageToken });
    if (!r.ok) {
      if (pages === 0) return { ok: false, issues: [], error: r.error };
      partialError = r.error;
      break;
    }
    pages += 1;
    all.push(...r.issues);
    nextPageToken = r.nextPageToken;
    morePages = Boolean(nextPageToken) && !r.isLast && r.issues.length > 0;
    if (!morePages) break;
  }
  const truncated = !partialError && morePages && pages === SEARCH_ALL_MAX_PAGES;
  return { ok: true, issues: all, total: null, truncated, pages, partialError };
}

/** Recent comments on an issue, newest first. Returns { ok, comments, total, error }. */
export async function getRecentComments(issueKey, maxResults = 5) {
  const res = await api
    .asUser()
    .requestJira(route`/rest/api/3/issue/${issueKey}/comment?maxResults=${maxResults}&orderBy=-created`);
  if (!res.ok) return { ok: false, comments: [], total: 0, error: `Could not read comments (${res.status}).` };
  const data = await res.json();
  const comments = (Array.isArray(data.comments) ? data.comments : []).map((c) => ({
    author: c.author?.displayName || "Unknown",
    authorAccountId: c.author?.accountId || null,
    created: c.created,
    text: adfToText(c.body, 600),
  }));
  return { ok: true, comments, total: data.total ?? comments.length };
}

/** Resolve a Jira user by name or email. Returns { ok, accountId, name, error }. */
export async function findPerson(text) {
  const res = await api.asUser().requestJira(route`/rest/api/3/user/search?query=${text}&maxResults=5`);
  if (!res.ok) return { ok: false, error: `User search failed (${res.status}).` };
  const users = (await res.json()).filter((u) => u.accountType === "atlassian" && u.active);
  if (users.length === 0) return { ok: false, error: `No active person matches "${text}".` };
  if (users.length > 1) {
    return { ok: false, error: `"${text}" matches ${users.length} people: ${users.map((u) => u.displayName).join(", ")}. Ask which one.` };
  }
  return { ok: true, accountId: users[0].accountId, name: users[0].displayName };
}

export async function personName(accountId) {
  const res = await api.asUser().requestJira(route`/rest/api/3/user?accountId=${accountId}`);
  return res.ok ? (await res.json()).displayName : accountId;
}

/** Resolve a priority name (Highest/High/…) to its site-specific id. */
export async function priorityIdByName(name) {
  const res = await api.asUser().requestJira(route`/rest/api/3/priority`);
  if (!res.ok) return { ok: false, error: `Could not list priorities (${res.status}).` };
  const list = await res.json();
  const found = list.find((p) => p.name.toLowerCase() === String(name).toLowerCase());
  if (!found) return { ok: false, error: `No priority named "${name}". Available: ${list.map((p) => p.name).join(", ")}.` };
  return { ok: true, id: found.id, name: found.name };
}

/**
 * Apply field updates to an issue. `fields` is the Jira fields object
 * (e.g. { priority: { id }, assignee: { accountId }, labels: [...] }).
 */
export async function updateIssue(issueKey, fields) {
  const res = await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ fields }),
  });
  if (!res.ok) return { ok: false, error: `Could not update ${issueKey} (${res.status}).` };
  return { ok: true };
}

/**
 * Add a comment to an issue AS THE APP (auto-triage trigger; there is no
 * user session in a product trigger). `adf` is an ADF document (REST v3
 * requires ADF comment bodies). Returns { ok, commentId, error }.
 * This is the ONLY write the auto-triage path performs — it adds a
 * comment and can never change a field (updateIssue stays asUser-only
 * behind the apply-triage confirmation gate).
 */
export async function addCommentAsApp(issueKey, adf) {
  const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ body: adf }),
  });
  if (!res.ok) return { ok: false, error: `Could not add a comment to ${issueKey} (${res.status}).` };
  const data = await res.json().catch(() => ({}));
  return { ok: true, commentId: data?.id ? String(data.id) : null };
}
