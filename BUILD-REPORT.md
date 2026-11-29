# Build Report — Triage Agent (Codegeist 2026, Software Teams)

Built 23 Nov 2026 by the build subagent. No auth, deploy, install, submit or
external post was performed — local code + validation only. The main agent owns
deploy / install / demo video / Devpost submission.

## Files delivered

```
~/workspace/work/codegeist/triage-agent/
├── manifest.yml                  rovo:agent + rovo:mcp + 2 rovo:skill + 7 action + 7 function
├── package.json                  @forge/api 8.4.0, devDep yaml ^2.9.1, npm test
├── README.md                     install, usage, architecture, scoring model, demo script
├── BUILD-REPORT.md               this file
├── .gitignore
├── prompts/agent-prompt.md       Rovo agent prompt (deterministic rules, write gate)
├── skills/triage-playbook/       SKILL.md + references/scoring.md
├── skills/issue-analyst/         SKILL.md + references/duplicate-guide.md
├── src/
│   ├── index.js                  7 action handlers
│   ├── jira.js                   Jira REST helpers (POST /search/jql, issue, comments, priority, update)
│   ├── twg.js                    Teamwork Graph client (asUser, curated queries, retries, 200+errors check)
│   ├── scoring.js                normalizeIssue, scoreIssue, bandFor, classifyIssue, findDuplicates, adfToText
│   ├── assignee.js               rankAssignees
│   └── fixplan.js                buildFixPlan
└── test/
    ├── scoring.test.js           16 tests
    ├── assignee.test.js          4 tests
    ├── fixplan.test.js           4 tests
    ├── manifest.test.js          8 tests (local stand-in for forge lint)
    ├── fuzz.test.js              2 tests (300 random issues + hostile fixtures)
    └── handlers.test.js          7 tests (real handlers vs stubbed @forge/api)
```

## Verification results

| Check | Result |
| --- | --- |
| `npm test` | **41/41 pass** (16 scoring + 4 assignee + 4 fixplan + 8 manifest + 2 fuzz + 7 handlers) |
| `node --check src/*.js` | all 6 files OK |
| `forge lint` | **BLOCKED — needs login.** The CLI refuses to run lint without a logged-in session. The manifest parses (the two YAML errors found by the first lint runs were fixed: unquoted `:` in `followUpPrompt` and in the `priority` input description). The equivalent checks run offline in `test/manifest.test.js` and pass: YAML parses, app id is ARI-shaped, runtime `nodejs24.x`, every agent action/skill reference resolves, every action has a function with a matching `export async function` in `src/index.js`, at most one `rovo:mcp` module, its tools are existing read-only actions (no UPDATE action exposed), skill dirs + `SKILL.md` frontmatter valid (name = dir, description 50–1024 chars, body ≤500 lines, `allowed-tools` covers dependencies), scopes cover all called APIs, no unused function. |
| Fuzz (300 seeded random issues + 6 hostile fixtures) | Invariants hold: score always in [0,100], deterministic, breakdown sums to score, duplicates sorted, no crash on null/garbage/future dates/100k-char descriptions/stopword-only summaries |
| Handler wiring (mocked `@forge/api`) | Real handlers run end-to-end against a stub: backlog ranking order + exact score 79 for the fixture bug, triage-issue score/classification/breakdown, duplicate match + `likelyDuplicate` flag, summary open-question extraction, apply-triage PUT payload (priority id + merged labels) and the no-op guard (no PUT when nothing to apply) |

## Design decisions (with reasons)

- **No Forge LLM.** Zero free credits — every call is paid. Scoring is a pure
  function of issue fields, so any reviewer (and the judging panel) can recompute
  a score by hand. Groq free-tier is a stub comment only; no key is wired.
- **Write action is singular and gated.** `apply-triage` is the only UPDATE
  action; the agent prompt requires the user to confirm the exact change first,
  and it is deliberately excluded from `rovo:mcp`.
- **Teamwork Graph via `asUser` only.** `asApp` is not supported by
  `@forge/api` 8.4.0 — verified against the installed package's type definitions.
- **Operation names are `[company]_[operation]`** (`triage_*`), company ≥3 chars,
  operation ≥4 — the platform's naming rule, verified in the docs.
- **Scopes (8)** cover exactly what the actions call, including all five Graph
  scopes; a missing Graph scope silently drops rows, so this was checked twice.
- **Action inputs all carry `title`/`type`/`required`/`description`.**
  `issueKey` is optional on read actions so the agent can use the work item open
  on screen; it is required on `apply-triage`.
- **Manifest `app.id` is a placeholder UUID** (`00000000-0000-4000-8000-000000000000`).
  The real id must be filled in by the main agent from `forge create` /
  `forge register` before deploy. The placeholder is ARI-shaped so local
  validation passes.

## What is NOT yet tested (needs a live site)

1. `forge deploy` + `forge install --demo-site` (needs the main agent's login).
2. Rovo Chat end-to-end: conversation starters, agent picking the right action,
   follow-up prompt behaviour, response size under the ~1 MB practical cap.
3. Teamwork Graph against a real site: whether the curated queries return rows
   for the demo site's data (scopes, user permissions, Graph availability).
4. MCP endpoint live: `https://mcp.atlassian.com/forge/<appId>` from an external
   client, and the admin toggle that enables external exposure (default OFF).
5. `forge lint` itself (login-gated) — run it once after `forge register`
   replaces the placeholder app id.
6. Demo video (<5 min, public YouTube) and Devpost submission (deadline
   **23 Dec 2026 03:00 WIB**).

## Fixes applied during this build

- `forge lint` YAML errors: quoted `followUpPrompt` and the `priority`
  description (unquoted `:` inside a plain scalar).
- `test/handlers.test.js`: `t.mock.module` is not available without the
  `--experimental-test-module-mocks` flag on Node 24 — the test script now sets
  the flag, and the file uses one module mock + a mutable stub variable (a
  per-test re-mock would not re-bind the already-cached `src/index.js`).
- One wrong test expectation (fixture bug scores 79 = High, not Critical) —
  the engine was right, the test was fixed and now asserts the exact score.

## Security / hygiene

- No Atlassian API token was used, copied, printed or stored anywhere in this
  build (no `forge login` / deploy / install / tunnel / register was run).
- No credentials of any kind exist in the repository. `node_modules/` is
  gitignored; the only secret-adjacent file is none.

## v2.5.0 — full-backlog pagination + deterministic tie-break (23 Nov 2026)

Implements the first two "What's next" items from the Devpost draft.

- `src/jira.js`: `searchIssues` gains `startAt` + returns `total`; new
  `searchAllIssues` pages through the whole backlog (100 rows/request,
  `SEARCH_ALL_MAX_PAGES = 10` → max 1000 issues, so a giant backlog cannot
  blow the ~20s Rovo budget). A failed page after the first returns the
  issues fetched so far with `partialError`; `truncated` is set when more
  issues exist than were fetched.
- `src/scoring.js`: new `compareTriageRows` (score desc, then older issue
  first, then smaller key) and `compareIssueKeys` (numeric-aware:
  PROJ-5 < PROJ-37; lexical fallback for zero-padded equals). Scoring
  functions themselves untouched — scores are byte-identical to v2.4.0.
- `src/index.js`: `triageBacklog` uses `searchAllIssues` + `compareTriageRows`
  and reports in `notes` when ties were broken, when ranking is partial,
  or when the backlog was truncated.
- Verification: `npm test` 50/50 (was 41/41; +9 new: 3 comparator unit,
  4 handler incl. 250-issue/3-page mock + truncation + partial failure,
  2 ranking fuzz). Fuzz: 300 seeded random issues — ranking identical
  from two different shuffles, total-order invariants hold, Top-10 score
  multiset identical to the old score-only order (0 score mismatch).
- Independent review: Groq `openai/gpt-oss-120b` (free chain) — verdict
  APPROVE WITH NITS; both functional nits applied (null key → "" instead
  of "null"; zero-padded equal numbers get a lexical fallback). Third nit
  (tie counting) is cosmetic only; the note text is already accurate.
- Suggested version: **v2.5.0** (minor bump — new capability, no breaking
  change to scores or response shape). Not deployed or pushed by this build.

## v2.6.0 — app.rovo metadata + README architecture/extensibility + triage decision history (29 Nov 2026)

Implements audit #9 (README diagram + extensibility), audit #7 (decision
history), and the Forge changelog item of 27 Nov 2026 (`app.rovo`).

- `manifest.yml`:
  - New `app.rovo` block (tag `triage`, description, 5 keywords), format taken
    verbatim from the official Forge changelog entry of 27 Nov 2026
    (developer.atlassian.com/platform/forge/changelog, read 29 Nov). Tag is 6
    chars (limit 8); skill names `triage-playbook` / `issue-analyst` are
    already under the 55-char limit. Enforcement starts 5 Jan 2027.
  - New scope `storage:app` — required by the decision history (see below).
    It is the ONLY new scope this version adds; no Jira/Graph scope changed.
  - New read-only action `show-recent-decisions` (function
    `showRecentDecisions`, GET, optional integer `limit` 1–25, default 10),
    added to the agent's actions and to the `rovo:mcp` tools. `apply-triage`
    (UPDATE) stays out of MCP, unchanged.
- `src/history.js` (new): decision history on Forge Key-Value Store.
  `recordDecision` writes one record per applied decision (issueKey, score +
  band at decision time, applied/previous values, actor accountId, ISO
  timestamp) to `triage:decisions:recent` (last 50, newest first) and
  `triage:decisions:issue:<KEY>` (last 10 per issue). `listRecentDecisions` /
  `listIssueDecisions` read them back; malformed stored values read as empty.
  - Storage API found by checking the installed packages, not by guessing:
    `@forge/api` 8.4.0 exports NO `storage` (removed in 8.0.0 — "Remove
    \"storage\" module from \"@forge/api\"", verified in its CHANGELOG and by
    `node -e require('@forge/api')`). The current documented API is `kvs`
    from `@forge/kvs` (installed 2.1.3; `kvs.get/set/delete/query` verified
    in its type definitions). The intermediate `@forge/storage` 2.0.3 was
    installed, inspected (no ready singleton — only `GlobalStorage` /
    `getStorageInstanceWithQuery`), and uninstalled again.
- `src/index.js`: `applyTriage` records the decision after a successful
  `updateIssue`, scoring the issue in its PRE-apply state (the number the team
  argued about). A storage failure never fails the Jira write: the apply
  stands, `decisionRecorded: false`, and the reason goes into `notes`. New
  handler `showRecentDecisions`. The write gate is untouched (apply-triage
  still only runs after explicit user confirmation); `src/scoring.js` is
  byte-identical — no score changed.
- `prompts/agent-prompt.md`: one line per new capability (when to call
  show-recent-decisions; applied decisions are recorded).
- `README.md`: action table + architecture diagram updated (8 actions, 7 MCP
  tools, `src/history.js` + KVS), new "Extending Triage Agent" section (add a
  scoring factor / custom rule / new action / read the history keys), demo
  script gains the history step, test count 41 → 65.
- Tests: `npm test` 65/65 (was 50/50; +15 new: 8 history unit, 5 handler
  incl. apply-records-decision, apply-survives-kvs-outage,
  show-recent-decisions ordering/limit/empty/failure, 2 manifest incl.
  `app.rovo` shape + `storage:app` scope). `node --check` clean for
  `src/history.js` and `src/index.js`. No fuzz rerun: ranking/scoring code
  was not touched.
- Incidental fix found by the new tests: the pre-existing backlog test pinned
  score 79 for the ISSUE_1 fixture, written 23 Nov when its age/staleness
  points were lower; by 29 Nov the same fixture scored 82 (calendar drift —
  age 14→15, staleness 0→2). Fixed by moving the fixture's dates to 2024
  (age + staleness both capped, score stable at 90) and pinning 90 with the
  full breakdown in the comment. No production code changed for this.
- Independent review: Groq `openai/gpt-oss-120b` (free chain) — verdict
  APPROVE WITH 3 FINDINGS, adjudicated as follows:
  1. "Race / lost-update in recordDecision" — VALID in principle, fix NOT
     applied: the proposed retry loop cannot work (KVS `set` has no
     compare-and-swap, so a concurrent overwrite never throws to trigger a
     retry). Documented as a known limit in `src/history.js` + README
     instead: applies are human-gated so simultaneous applies are rare, the
     Jira issue is never lost, Jira is the source of truth. A per-record-key
     + query redesign would remove the race but its ordering semantics cannot
     be verified without a live Forge deploy, so it is deferred, not guessed.
  2. "Hash the actor accountId (privacy)" — CONSIDERED AND REJECTED: the
     audit requirement is to record WHO applied a decision, and account IDs
     are already exposed by `suggest-assignee` and by `apply-triage`'s own
     input; hashing would destroy the audit value. Visibility is documented
     (per-installation history, same trust boundary as Jira activity).
  3. "`app.rovo` must be top-level, move it out of permissions" — WRONG,
     rejected: the block IS under the top-level `app:` key, in the exact
     shape of the changelog example (YAML key order is insignificant, and the
     pre-existing `app:` block already sat at the end of the file). The
     manifest test asserts `manifest.app?.rovo` directly.
- Suggested version: **v2.6.0** (minor bump — new capability, no breaking
  change to scores, response shapes only gain fields). Not deployed or pushed
  by this build. NOTE FOR DEPLOY: the install will now ask the site admin to
  approve the new `storage:app` scope on upgrade, and the Forge API token
  expires 30 Nov 2026 — deploy needs a fresh token from lokie.
