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

## v2.7.0 — auto-triage on issue creation + scoring benchmark (6 Dec 2026)

Implements audit item #10 (auto-triage trigger, the stretch item) and the
audit §3 Implementation gap (no scoring latency benchmark). Built locally;
NOT deployed or pushed (deploy waits for a fresh Forge API token from
lokie — the previous one expired 30 Nov 2026).

### A. Auto-triage trigger

- `manifest.yml`: new `trigger` module `auto-triage-on-create` on
  `avi:jira:created:issue` (shape verified against the official Forge
  tutorial "Automate Jira using triggers") + function
  `autoTriageOnCreate` -> `index.autoTriageOnCreate`. No new scopes:
  the trigger needs `read:jira-work` (event + reads) and
  `write:jira-work` (add comment), both already declared; the KVS marker
  reuses `storage:app` from v2.6.0. The trigger is not a Rovo action
  and is not exposed via MCP (manifest test asserts both).
- `src/autotriage.js` (new): the whole decision path with injected side
  effects, so it is unit-testable without Forge.
  - `extractIssueKey` validates the event's issue key against
    `/^[A-Z0-9]+-\d+$/`; garbage payloads exit clean.
  - Scoring reuses `normalizeIssue`/`scoreIssue` unchanged (scoring
    model untouched — all 65 pre-existing tests pass byte-identical),
    duplicates reuse `findDuplicates` via the same same-project search
    as `find-duplicate`.
  - Threshold (documented in code + README): comment only when the
    final score (duplicate penalty applied) is >= 40 (Medium+) OR a
    duplicate candidate reaches similarity >= 0.55. Below that, no bot
    comment — trivial issues stay quiet.
  - The comment (ADF, REST v3 shape) carries score + band, the top 3
    scoring reasons, up to 3 duplicate candidates with similarity, and
    the explicit sentence that no field was changed and the final
    decision stays with the team (apply via apply-triage after
    confirmation).
  - HARD GATE by construction: `runAutoTriage` receives no
    field-update dependency at all; its only Jira write is
    `postComment`. `updateIssue` remains asUser-only behind
    apply-triage. Tests assert this three ways: source scan of
    autotriage.js, zero PUT calls in handler integration tests, and
    the manifest keeping the trigger out of actions/MCP.
  - Idempotency: KVS marker `triage:autotriage:<KEY>` claimed as
    "pending" BEFORE posting, updated to "commented" (with commentId)
    or "below-threshold" afterwards; removed (best effort) when the
    post fails so a redelivery can retry; no marker when the issue is
    unreadable. A redelivered event that sees a marker exits before
    any Jira read. Race stated honestly in code + README: KVS has no
    compare-and-swap, so two simultaneous deliveries could both pass
    the marker read — worst case one duplicate advisory comment, never
    a field change. If KVS reads fail, the trigger still comments and
    logs that the dedupe guarantee is gone (availability over strict
    dedupe for an advisory comment; documented).
  - Every failure path returns `{ commented: false, skipped, notes }`;
    the handler never throws (200-case payload fuzz + hostile issue
    bodies in tests).
- `src/jira.js`: `getIssue`/`searchIssues` refactored onto shared
  client-parameterized cores; new `getIssueAsApp`,
  `searchIssuesAsApp`, `addCommentAsApp` for the trigger (product
  triggers have no user session; `api.asApp()` verified in the
  installed @forge/api 8.4.0 types). Existing asUser behaviour is
  unchanged (handler tests pass unmodified).
- `src/index.js`: `duplicatesFor` gains an injectable search function
  (default `searchIssues`); new exported `autoTriageOnCreate` wires
  the AsApp helpers + KVS markers into `runAutoTriage` and logs one
  structured line per event.
- `prompts/agent-prompt.md`: one line so the agent can explain an
  auto-triage comment and offer to apply the agreed decision.

### B. Scoring benchmark

- `bench/scoring-bench.js` (new, `npm run bench`; deliberately outside
  `npm test` so timing noise can never fail the suite): seeded
  synthetic issues, warmup reps discarded, median/p95/min/max via
  `performance.now()` for `scoreIssue` per issue and for full
  normalize + score + rank at 100 and 1000 issues. Network excluded
  (the Jira fetch dominates live wall-clock; the action's own ms log
  covers that on a real site).
- Measured 6 Dec 2026 on the build VM (linux/x64, AMD EPYC 9D25
  126-Core, 4 logical cores visible, Node v24.22.1), 3 runs:
  - 100 issues: rank-all median 0.43–0.51 ms, min 0.38 ms (stable
    across runs); scoreIssue median 1.2–2.5 µs/issue.
  - 1000 issues: rank-all min 4.1–6.4 ms; median 12–56 ms and p95
    54–136 ms across runs — the spread tracks shared-VM CPU
    throttling (min is the stable estimator of compute cost;
    scoreIssue median 3.1–5.7 µs/issue). Even the throttled worst
    case is ~3 orders of magnitude under the ~20 s Rovo budget.
  - These numbers are quoted in README §Performance with the machine
    named; they are not a universal claim.

### Verification

- `npm test` **82/82 pass** (was 65/65; +17 new: 14 autotriage unit/
  fuzz/integration + 1 manifest trigger + 2 manifest updates counted
  within existing tests). New coverage: threshold boundaries (39/40,
  0.54/0.55), claim-before-post order, redelivery dedupe with zero
  Jira reads, below-threshold marker, duplicate-triggered comment at
  score 6 (16 − 10 penalty), comment-failure claim removal, KVS-outage
  degradation, duplicate-check failure degradation, 200-case payload
  fuzz + hostile issue bodies (null fields, 100k-char description,
  future dates, emoji summaries), handler integration asserting
  exactly one comment POST and zero PUTs, garbage events touching no
  Jira endpoint.
- `node --check` clean: src/autotriage.js, src/index.js, src/jira.js,
  bench/scoring-bench.js. Manifest parses; trigger module shape
  verified programmatically (1 trigger, 9 functions).
- One fixture fix during the build: the integration fixture initially
  carried `descriptionText` without an ADF `description`, so the real
  `getIssueAsApp` flattening (correctly) overwrote it and the issue
  scored 60 instead of 65. The fixture now carries a real ADF
  description, matching a live Jira response. No production code
  changed for this.
- Independent review: the free chain was used as specified — Groq
  `openai/gpt-oss-120b` failed first (VM egress proxy error reaching
  api.groq.com), Inferbase `moonshot-kimi-k2-7-code` was retired
  (HTTP 404 model_retired), so the review ran on Inferbase
  `deepseek-v4-flash` (free, $0). Verdict: **APPROVE WITH FINDINGS**
  (7 findings), adjudicated:
  1. "Non-Error throws render as misleading 'null'" — ACCEPTED, fixed:
     new `errText()` helper (`e?.message ?? e ?? "unknown error"`) now
     formats every error note in autotriage.js.
  2. "decideAutoTriage silently coerces a non-finite score to 0" —
     ACCEPTED in part: the coercion stays (the function is deliberately
     total), but `runAutoTriage` now adds an explicit note if the
     scorer ever returns a non-finite score, so the invariant break
     cannot hide. (scoreIssue is fuzz-proven finite; this is belt and
     braces.)
  3. "topReasons shallow-copy sort violates purity" — REJECTED: the
     sort runs on a `.slice()` copy and no breakdown object is ever
     mutated (only `.reason` is read), so the input array and its
     objects are untouched; a deep copy would change nothing.
  4. "ADF paragraph construction inconsistent" — REJECTED: the ADF is
     valid (bulletList > listItem > paragraph; the strong-marked lead
     paragraph is ordinary ADF). Cosmetic only, no rendering risk.
  5. "extractIssueKey whitespace behaviour undocumented" — REJECTED
     as a finding: the doc comment already states null for anything
     that is not a Jira key, which includes whitespace-only strings.
  6. "Stuck 'pending' marker could fail silently" — ACCEPTED: the
     handler's structured log now includes `markerOutcome`, so a
     redelivery suppressed by a stuck claim is visible in logs.
  7. "log() used without import" — WRONG, rejected: `log` is defined
     at the top of src/index.js; the review snippet started mid-file.
  After fixes 1/2/6: `npm test` still 82/82.
- Known limits (v2.7.0 additions): (a) the KVS claim race above —
  worst case one duplicate suggestion comment; (b) auto-triage reads
  as the app, so an issue in a project the app cannot read gets no
  comment (logged; no marker, redelivery can succeed); (c) the
  trigger's live behaviour (event delivery, comment rendering, marker
  persistence) is NOT yet verified on a real site — it needs the
  deploy that waits on lokie's fresh Forge token; local tests cover
  the handler end-to-end against stubbed Forge APIs only; (d) the
  benchmark's 1000-issue median/p95 on the shared build VM measure
  CPU throttling as much as compute — the min values are the stable
  cost estimate, and Forge's own runtime will differ.
- Suggested version: **v2.7.0** (minor bump — new capability, no score
  or response-shape change for existing actions). Not deployed or
  pushed by this build. NOTE FOR DEPLOY: no new scopes are added, so
  the upgrade needs no fresh admin scope approval; the trigger starts
  commenting on newly created issues as soon as the new version is
  installed/upgraded — expect suggestion comments on the demo site's
  next created issues.


## v2.7.1 — deterministic auto-triage clock + stale-comment cleanup (13 Dec 2026)

Weekly check found `npm test` at 78/82 (82/82 on 6 Dec): four
auto-triage tests drifted because their fixtures are fixed at
2026-12-06 while `runAutoTriage` scored age/staleness against the real
wall clock — `deps.now` existed but only stamped KVS markers;
`normalizeIssue(got.issue)` defaulted to `new Date()`. Hot 65->69,
cold 16->20, duplicate 6->10, handler hot 65->69. Test time-drift,
not a production scoring bug; the score model, weights, bands and
thresholds are untouched.

- Fix (smallest plumbing change): `runAutoTriage` now scores with
  `normalizeIssue(got.issue, now())`, so the injected clock drives
  BOTH age/staleness and marker timestamps. Production passes no
  clock and gets the real date, exactly as before.
  `autoTriageOnCreate(event, options)` forwards an optional
  function-valued `options.now`; Forge invokes triggers as
  `(event, context)` and a context object has no function-valued
  `now`, so production always falls back to the real clock.
- Regression tests (+3, suite 82 -> 85): hot/cold/duplicate fixtures
  shifted to 2028-12-06 with the clock injected at that date score
  identically (65/16/6, same comment decisions), at unit level and
  through the real handler; the unshifted 2026 hot fixture evaluated
  at the 2028 clock scores 90 (age +15 and staleness +10 caps),
  proving the injected clock actually drives scoring rather than
  being ignored. Existing handler tests now pin the clock explicitly
  (the cold fixture would otherwise cross the comment threshold as
  it ages). Verified the new tests catch the old bug: temporarily
  reverting the one-line fix makes 5 auto-triage tests fail
  (the original 4 plus the unit clock regression).
- `manifest.yml`: header comments corrected — `app.id` is the real
  registered id (not a placeholder), and the Devpost bonus entered
  is Best Agents only (single-choice field); `rovo:mcp` is a product
  feature. Comments only, zero module/scope changes. README bonus
  line, install note and test count corrected the same way.
- Independent review: Groq `openai/gpt-oss-120b` (free chain) —
  APPROVE WITH FINDINGS, adjudicated: (1) handler's second parameter
  now named `contextOrOptions` with the dual use documented (Forge
  context vs test `{ now }`); (2) single clock snapshot `nowIso`
  drives scoring and all marker stamps, so a midnight-crossing run
  cannot split days; (3) added a handler test invoking with a
  Forge-context-shaped object and non-function `now` values, proving
  the real-clock fallback; (4) `arguments.length` concern checked —
  no such usage in src/ or test/; (5) manifest-version finding
  rejected: Forge manifests carry no version field to bump, and the
  header comment already documents the change. The +3rd test above
  is finding (3).
- Verification: `npm test` **85/85 pass** (fuzz included),
  `node --check` clean for `src/autotriage.js` and `src/index.js`,
  manifest YAML parses. Not deployed or pushed by this build —
  parent verifies and pushes; deploy still waits on a fresh Forge
  token from lokie.

## v2.8.0 — issue panel + test hardening (20 Dec 2026, PENDING DEPLOY)

- Native UI Kit issue panel (`jira:issuePanel`, render: native):
  score + band lozenge + full breakdown + rank in the project backlog
  + duplicate candidates, with a two-step confirmed Apply
  (band-mapped priority + `triaged` label). Frontend
  `src/frontend/index.jsx` (@forge/react), resolver
  `src/resolvers/index.js` (@forge/resolver, re-exported as
  `index.panelHandler`), pure model + server-side confirmation gate
  in `src/panel.js` (`validatePanelApply` rejects any apply without
  `confirmed: true`, even from a direct resolver call). Applied
  decisions record into the same decision history as apply-triage.
  No new scopes: panel reads/writes reuse read/write:jira-work +
  storage:app. Panel is not an agent action and not an MCP tool.
- Dependencies pinned exact: react 18.3.1, @forge/react 12.6.2,
  @forge/bridge 7.5.1, @forge/resolver 2.0.2. Resolver import uses a
  CJS/ESM interop shim so unit tests can import src/index.js in plain
  Node (Forge bundler resolves the class directly).
- Tests 85 -> 144: test/panel.test.js (model, rank, apply gate) +
  test/edge.test.js (band boundaries, scoring caps/thresholds,
  classification, dedupe boosts, assignee caps/ties, history
  caps/corruption/clamps, auto-triage 39/40 + 0.54/0.55 boundaries,
  search pagination) + manifest panel wiring assertions.
  `npm test` **144/144 pass**. JSX parses; all UI Kit components used
  verified present in @forge/react 12.6.2 exports; Lozenge/Button
  props verified against installed type definitions.
- Manifest validated with the Forge CLI 16.0.0 bundled
  @forge/manifest full validator: the ONLY error is the pre-existing
  `app.rovo` additional-property (that validator predates app.rovo;
  deploy needs the latest Forge CLI, which lokie installs on the
  laptop). Zero panel/module/scope errors.
- NOT deployed here (no token): production deploy + demo-site upgrade
  + panel/auto-triage retest happen on lokie's laptop, then the
  Devpost text (marked PENDING-DEPLOY) is applied. Until then the
  live page must not claim the panel.

## v2.8.1 — production triage-backlog 400 fix (20 Dec 2026)

Live evidence: production v3.0.0 installed on one-atlas-hwlh; the issue
panel worked (MOBL-37, 71/100 High), but the production Rovo agent's
"Triage the backlog" and the "MOBL" follow-up both failed with a 400
from issue search. The ranking that succeeded came from the older dev
install. Root cause: v2.5.0's full-backlog pagination sent the legacy
`startAt` offset in the POST /rest/api/3/search/jql body. Enhanced
search has no `startAt` (and no `total`): pagination is the
`nextPageToken` continuation token, and the endpoint rejects the
unknown offset parameter with 400 — for every query, with or without a
project key. The unit-test stub accepted any body, so the suite stayed
green; the panel degraded silently (score without rank) instead of
failing visibly.

Fix: `searchIssues` sends only { jql, fields, maxResults } on the first
page and adds `nextPageToken` afterwards; `searchAllIssues` follows
the token (same 10-page/1000-issue cap, truncation now derived from a
remaining token); the all-projects JQL carries the bounded restriction
`project is not EMPTY AND statusCategory != Done`; search errors now
surface Jira's `errorMessages` instead of a bare "(400)".
Regression tests mimic the real endpoint (startAt -> 400, unbounded
JQL -> 400) for both the no-project-key and valid-project-key cases,
plus token pagination; re-adding `startAt` makes 4 handler tests fail.
`npm test` **147/147 pass**. No scope/module/bonus change. Deploy from
lokie's laptop (production), then retest "Triage the backlog" + "MOBL".
