# Triage Agent

A Forge **Rovo agent** that triages Jira issues with a **deterministic, explainable
priority score** — no LLM calls, no hidden model, every point of the score has a
reason you can read. Built for **Atlassian Codegeist 2026** (Software Teams),
entered for the **Best Agents (Rovo)** bonus (the Devpost bonus field is
single-choice). The `rovo:mcp` module is a product feature, not a second bonus.

Ask it in Rovo Chat: *"Triage the backlog"*, *"How urgent is PROJ-123?"*,
*"Who should work on this?"* — or call the same logic from any MCP client
(Claude, Cursor, VS Code) through the exposed MCP endpoint.

## What it does

| Action | What you get |
| --- | --- |
| `triage-backlog` | Ranked backlog (top 25) with score, band, classification and reasons per issue |
| `triage-issue` | Score + full reason breakdown + duplicate check + assignee suggestion for one issue |
| `summarize-issue` | Status, age, participants, last 5 comments, open questions |
| `find-duplicate` | Jaccard-similarity ranking of likely duplicates in the same project |
| `draft-fix-plan` | Numbered fix plan: reproduce → dedupe → root-cause fix → verify → close, with owner hint and response-time target |
| `suggest-assignee` | Ranked owner candidates from Teamwork Graph (commenters, teammates, workload) |
| `apply-triage` | The only write action: set priority / assignee / labels — **only after you confirm the exact change** |
| `show-recent-decisions` | The last applied triage decisions: issue, score + band, what changed, who applied it, when |

`rovo:mcp` exposes the seven read-only actions as MCP tools. `apply-triage` is
deliberately **not** an MCP tool: an external client can read and recommend, but
only a human confirming in Rovo Chat can change an issue. Applied decisions are
recorded in Forge storage (Key-Value Store, `storage:app` scope) and readable
through `show-recent-decisions` — so the team can audit who changed what, when.

**Auto-triage on creation (v2.7.0, clock fix v2.7.1):** a Forge product trigger
(`avi:jira:created:issue`) scores every newly created issue with the same
deterministic model and checks it for duplicates in its project. When the
score reaches **40** (Medium or above) or a duplicate candidate reaches
**0.55** similarity, the app posts **one suggestion comment** — score, band,
top reasons, duplicate candidates — and states that the final decision stays
with the team. The trigger **never changes a field**: priority, assignee and
labels still change only through `apply-triage` after a human confirms the
exact change. Trivial issues (score < 40, no likely duplicate) get no bot
comment. A per-issue KVS marker (`triage:autotriage:<KEY>`) makes redelivered
events idempotent, so an issue is never commented twice.

## The scoring model (deterministic, total 100)

| Factor | Points | Rule |
| --- | --- | --- |
| Priority | 30 | Highest 30, High 24, Medium 15, Low 8, Lowest 4, unset 10 |
| Age | 15 | +2 per week since created, capped at 15 |
| Staleness | 10 | +2 per week since last updated, capped at 10 |
| Type | 15 | Bug 15, Task/Story 8, Epic 5, Sub-task 5, other 6 |
| Activity | 10 | Comments 0–8 (+2 per comment) + 2 if blocked |
| Description | 5 | 5 if the description is at least 20 characters |
| Unassigned | 5 | 5 if nobody owns it yet |
| Urgency flag | 10 | 10 if a label or the status says blocked / customer / sev1 / production / urgent / p0 / critical / outage |
| Duplicate penalty | −10 | −10 when the issue is a likely duplicate of another (floor 0) |

Bands: **≥80 Critical, 60–79 High, 40–59 Medium, 20–39 Low, <20 Backlog.**
Classification is type-first (a Bug is a bug), then keyword fallback
(crash/error/fail/exception/broken/regression → bug, doc → docs).

Why deterministic instead of an LLM? Forge LLM has **zero free credits** — every
call is paid. A scoring function that any reviewer can recompute by hand is also
exactly what a triage meeting needs: the number is a claim the team can argue
with, not a black box. (A Groq free-tier call is noted as a future option in
`src/index.js` — it is a stub, no key is wired in.)

## Architecture

```
Rovo Chat ──► rovo:agent (prompt + 2 skills + 8 actions)
                    │  actions resolve in src/index.js
                    ├─► src/jira.js      Jira REST (search JQL, issue, comments, priority, update)
                    ├─► src/scoring.js   normalizeIssue / scoreIssue / findDuplicates (pure, tested)
                    ├─► src/assignee.js  rankAssignees (pure, tested)
                    ├─► src/fixplan.js   buildFixPlan (pure, tested)
                    ├─► src/twg.js       Teamwork Graph client (asUser, curated queries, retries)
                    ├─► src/history.js   triage decision history (Forge KVS: last 50 decisions
                    │                      + last 10 per issue; written by apply-triage, read by
                    │                      show-recent-decisions)
                    └─► src/autotriage.js auto-triage on creation (pure decision/comment
                                          builders + injected-deps runner, tested)
Jira issue created ─► trigger avi:jira:created:issue ─► autoTriageOnCreate (asApp:
                      read issue + duplicate search + ONE suggestion comment;
                      KVS marker triage:autotriage:<KEY> for idempotency;
                      NEVER writes a field)
MCP client ─► rovo:mcp ──► same 7 read-only actions
Jira issue ─► jira:issuePanel (UI Kit, v2.8.0) ─► src/resolvers/index.js
                      score + breakdown + backlog rank + duplicates;
                      two-step confirmed apply (band priority + "triaged"
                      label), confirmation re-checked server-side in
                      src/panel.js; recorded in the same decision history
```

The app also declares `app.rovo` metadata in `manifest.yml` (tag `triage`,
description, keywords) — introduced in the Forge changelog of 27 Nov 2026 —
so Rovo Chat and the main Rovo MCP server can discover the app's skills and
tools. Enforcement starts 5 Jan 2027; skill names are already under the
55-character limit.

- **Jira REST** uses `POST /rest/api/3/search/jql` (the GET `/search` endpoint is
  deprecated), `GET /rest/api/3/issue/{key}`, comments, user search and priorities.
- **Teamwork Graph** uses `api.asUser().requestTeamworkGraph` only (`asApp` is not
  supported by `@forge/api` 8.4.0). Curated queries only — raw Cypher is rejected
  by the platform. Max 25 rows per page; transient errors (429/502/503/504)
  retry up to 3× with backoff. The Graph sometimes answers HTTP 200 with an
  `errors` array — the client always checks it. A missing scope silently drops
  rows, so every object type used is declared in `manifest.yml`.
- **Rovo limits respected:** ~20 s per action, ~1 MB practical response size
  (backlog capped at 25 issues, comments at 5, search pages at 20 candidates).
- **Decision history** lives in Forge Key-Value Store (`@forge/kvs`, scope
  `storage:app`): one record per applied decision, newest-first, capped at the
  last 50 decisions overall and the last 10 per issue. A storage failure never
  fails the Jira write it records — `apply-triage` reports it in `notes` and
  the issue change still stands. Records hold only what the user could already
  see in Jira (issue key, score, change, account ID); no secrets, no tokens.
  History is per site installation and readable by anyone who can invoke
  `show-recent-decisions` — the same visibility as Jira's own activity, and
  the point of the audit trail is knowing *who* applied a decision, so the
  actor's account ID is stored as-is (it is already exposed by
  `suggest-assignee` and by `apply-triage`'s own input). Known limit: two
  applies landing at the same instant can lose one history record
  (read-modify-write, no compare-and-swap in KVS) — the Jira issue itself is
  always correct and is the source of truth.

## Extending Triage Agent

- **Add or re-weight a scoring factor:** edit the factor table in
  `src/scoring.js` (`scoreIssue` — each factor is one commented block that
  returns `{ points, reason }`), keep the total at 100, and add a case to
  `test/scoring.test.js` pinning the exact score of a fixture issue. Scores
  are a contract: `triage-backlog` asserts byte-identical scores for known
  fixtures, so a weight change must be deliberate, with the tests updated to
  match — never silently.
- **Add a custom score rule:** same file, same pattern — a new factor block in
  `scoreIssue` plus a fixture test. Keep every rule explainable in one
  sentence: the breakdown shown to the user is the rule's `reason` string.
- **Add a new action:** (1) add the action + function entries in
  `manifest.yml`; (2) export an `async function` handler from `src/index.js`
  that returns plain JSON and never throws; (3) add one line to
  `prompts/agent-prompt.md` saying when the agent should call it; (4) if the
  action only reads, add its key to the `rovo:mcp` tools list so MCP clients
  get it too — write actions stay out of MCP by design; (5) add a handler
  test in `test/handlers.test.js` and a manifest assertion if the action
  needs a new scope.
- **Read the decision history from another tool:** the history lists are plain
  KVS keys — `triage:decisions:recent` (last 50, newest first) and
  `triage:decisions:issue:<KEY>` (last 10 for one issue). Reuse
  `listRecentDecisions` / `listIssueDecisions` from `src/history.js` rather
  than reading the keys directly.

## Install (for the person deploying)

Prerequisites: Node 20+ and the Forge CLI (`npm install -g @forge/cli`).

```bash
# 1. manifest.yml already carries the real registered app.id.
#    (Forking this? Run `forge register` and replace app.id with yours.)

# 2. Install dependencies and validate locally (no login needed)
npm install
npm test            # 144 tests: scoring, assignee, fixplan, manifest, fuzz, handlers, history, autotriage, panel, edge
npm run bench       # scoring latency benchmark (not part of npm test)

# 3. Deploy and install on a free 90-day Forge demo site
#    (a developer Free-plan site does NOT show Rovo Chat)
forge site provision
forge deploy
forge install --demo-site
```

`forge lint` needs a Forge login; the same checks run offline via
`npm test` (see `test/manifest.test.js` — manifest cross-references, skill
frontmatter, scope coverage, handler exports).

## Try it (demo script, ~3 minutes)

1. Open Rovo Chat on the demo site, say **"Triage the backlog"** — the agent
   lists the top issues ranked, each with its band and the top 3 reasons.
2. Pick the top one: **"How urgent is PROJ-123?"** — full score breakdown,
   duplicate verdict, suggested owner.
3. **"Is PROJ-123 a duplicate?"** — the similarity-ranked list with the
   likely-duplicate threshold (≥0.55) called out.
4. **"Draft a fix plan for PROJ-123"** — numbered plan with owner and
   response-time target.
5. **"Who should work on it?"** — candidates with reasons and open workload.
6. **"Apply it"** — the agent shows the exact change (priority/assignee/labels)
   and waits for your yes before writing anything.
7. Open any issue and click **Triage Agent** in the issue panel — score,
   band, full breakdown, rank in the project backlog, duplicate candidates,
   and an **Apply suggestion** button that asks for confirmation before it
   sets the band-mapped priority and the `triaged` label.
8. **"What did we change recently?"** — the recorded decisions: issue, score
   and band at the time, what changed, who applied it, when.
9. From an MCP client (Claude Desktop / Cursor), connect
   `https://mcp.atlassian.com/forge/<appId>` and call `triage-backlog` — the
   same ranking, outside Jira. (MCP exposure is off by default; a site admin
   enables it.)

## Performance

Scoring is a pure function, so ranking is compute-cheap; the Jira fetch
dominates wall-clock time. Measured with `npm run bench` on the build VM
(linux/x64, AMD EPYC 9D25, Node v24.22.1; seeded synthetic issues, warmup
discarded, network excluded): **normalize + score + rank 100 issues —
median 0.43–0.51 ms, min 0.38 ms; 1000 issues — min 4.1–6.4 ms** (the
1000-issue median/p95 on that shared VM, 12–56 ms / 54–136 ms across runs,
tracks CPU throttling, not the algorithm; `scoreIssue` alone medians
1.2–5.7 µs per issue). Even the throttled worst case is three orders of
magnitude under the ~20 s Rovo action budget. Re-run `npm run bench` on
your own hardware before quoting the numbers elsewhere.

## Project layout

```
manifest.yml                  rovo:agent + rovo:mcp + 2 skills + 8 actions + 1 trigger + functions
src/index.js                  action handlers + auto-triage trigger handler (Forge APIs)
src/history.js                decision history (Forge KVS; pure record/list helpers, tested)
src/autotriage.js             auto-triage decision/comment/runner (injected deps, tested)
src/jira.js                   Jira REST helpers (asUser actions + asApp trigger reads/comment)
src/twg.js                    Teamwork Graph client
src/scoring.js                deterministic scoring + duplicate detection
src/assignee.js               assignee ranking
src/fixplan.js                fix-plan builder
bench/scoring-bench.js        scoring latency benchmark (npm run bench)
prompts/agent-prompt.md       the Rovo agent prompt
skills/triage-playbook/       SKILL.md + references/scoring.md
skills/issue-analyst/         SKILL.md + references/duplicate-guide.md
test/                         scoring / assignee / fixplan / manifest / fuzz / handlers / history / autotriage
```

## Known limits

- Auto-triage idempotency rests on a KVS marker claimed before posting.
  KVS has no compare-and-swap, so two deliveries running at the exact same
  instant could in theory both post — the worst case is one duplicate
  suggestion comment, never a field change. If the comment post fails, the
  claim is removed so a redelivery can retry; if KVS itself is down, the
  trigger still comments and logs that the dedupe guarantee is gone.
- Auto-triage reads as the app, so it sees what the app can see; an issue
  in a project the app cannot read gets no comment (the failure is logged,
  and no marker is written, so a later redelivery can still succeed).
- Teamwork Graph data is only as complete as the site's scopes and the user's
  permissions; missing rows are reported as notes, never silently invented.
- Duplicate detection is token-overlap (Jaccard), not semantic — it catches
  reworded reports only when they share vocabulary.
- The agent answers in the language of the conversation; issue text is read
  as-is (ADF flattened to plain text).
- `forge lint` and deploy/install need a logged-in Forge CLI; local validation
  (`npm test`) covers everything that can be checked without a site.
