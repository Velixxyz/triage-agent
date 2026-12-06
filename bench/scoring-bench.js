// Scoring latency benchmark (v2.7.0 — audit §3 Implementation gap:
// "no latency benchmark for scoring 100 issues").
//
// Measures, on THIS machine, with performance.now():
//   1. scoreIssue alone, per issue (normalized input, the hot path).
//   2. Full ranking: normalize + score + sort (compareTriageRows) for
//      100 and 1000 synthetic issues — what triage-backlog does after
//      the Jira fetch (network time is NOT included; it is measured
//      separately by the action's own ms log on a live site).
//
// Synthetic issues are generated with a seeded PRNG so runs are
// comparable. Each size gets warmup reps (discarded) then timed reps;
// median and p95 are reported. This script is NOT part of `npm test`
// and never fails CI — run it with `npm run bench`.
//
// Numbers are machine-specific: quote them with the machine + Node
// version printed below, never as a universal claim.

import { performance } from "node:perf_hooks";
import { cpus, platform, arch } from "node:os";
import { normalizeIssue, scoreIssue, compareTriageRows } from "../src/scoring.js";

function mulberry32(seed) {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TYPES = ["Bug", "Task", "Story", "Epic", "Sub-task"];
const PRIORITIES = ["Highest", "High", "Medium", "Low", "Lowest"];
const STATUSES = ["To Do", "In Progress", "Blocked", "In Review"];
const WORDS = ["login", "crash", "export", "payment", "timeout", "sync", "search", "billing", "upload", "cache"];

function syntheticRawIssues(n, seed) {
  const rnd = mulberry32(seed);
  const now = Date.now();
  return Array.from({ length: n }, (_, i) => {
    const createdDaysAgo = Math.floor(rnd() * 365);
    const updatedDaysAgo = Math.floor(rnd() * Math.max(1, createdDaysAgo));
    const summary = Array.from({ length: 3 + Math.floor(rnd() * 6) }, () => WORDS[Math.floor(rnd() * WORDS.length)]).join(" ");
    return {
      key: `BENCH-${i + 1}`,
      id: String(20000 + i),
      fields: {
        summary,
        issuetype: { name: TYPES[Math.floor(rnd() * TYPES.length)] },
        status: { name: STATUSES[Math.floor(rnd() * STATUSES.length)] },
        priority: { name: PRIORITIES[Math.floor(rnd() * PRIORITIES.length)] },
        assignee: rnd() > 0.4 ? { displayName: "Someone", accountId: "u1" } : null,
        reporter: { displayName: "Rep", accountId: "r1" },
        labels: rnd() > 0.7 ? ["production"] : [],
        components: rnd() > 0.5 ? [{ name: "core" }] : [],
        created: new Date(now - createdDaysAgo * 86400000).toISOString(),
        updated: new Date(now - updatedDaysAgo * 86400000).toISOString(),
        comment: { total: Math.floor(rnd() * 12), comments: [] },
        descriptionText: rnd() > 0.3 ? "A description long enough to count for the scoring rule." : "",
      },
    };
  });
}

function percentile(sorted, p) {
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

function stats(samplesMs) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  return {
    reps: sorted.length,
    median: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    min: sorted[0],
    max: sorted[sorted.length - 1],
  };
}

const fmt = (ms) => (ms < 0.01 ? `${(ms * 1000).toFixed(1)} µs` : `${ms.toFixed(2)} ms`);

function benchRanking(rawIssues, { warmup = 5, reps = 25 } = {}) {
  const run = () => {
    const rows = rawIssues.map((raw) => {
      const norm = normalizeIssue(raw);
      const s = scoreIssue(norm);
      return { key: norm.key, score: s.score, ageDays: norm.ageDays };
    });
    rows.sort(compareTriageRows);
    return rows;
  };
  for (let i = 0; i < warmup; i++) run();
  const samples = [];
  let top = null;
  for (let i = 0; i < reps; i++) {
    const t0 = performance.now();
    const rows = run();
    samples.push(performance.now() - t0);
    top = rows[0];
  }
  return { ...stats(samples), topKey: top.key, topScore: top.score };
}

function benchScoreOnly(normalized, { warmup = 5, reps = 25 } = {}) {
  const run = () => {
    let sum = 0;
    for (const n of normalized) sum += scoreIssue(n).score;
    return sum;
  };
  for (let i = 0; i < warmup; i++) run();
  const samples = [];
  for (let i = 0; i < reps; i++) {
    const t0 = performance.now();
    run();
    samples.push((performance.now() - t0) / normalized.length);
  }
  return stats(samples);
}

const cpu = cpus()[0];
console.log(`Scoring benchmark — Triage Agent`);
console.log(`Machine: ${platform()}/${arch()}, ${cpu ? cpu.model.trim() : "unknown CPU"} (${cpus().length} logical cores), Node ${process.version}`);
console.log(`Method: seeded synthetic issues; warmup reps discarded; median/p95 of timed reps. Network/Jira fetch excluded.`);
console.log("");

const results = {};
for (const n of [100, 1000]) {
  const raw = syntheticRawIssues(n, 20261206);
  const normalized = raw.map((r) => normalizeIssue(r));
  const reps = n === 100 ? 50 : 25;
  const scoreOnly = benchScoreOnly(normalized, { reps });
  const ranking = benchRanking(raw, { reps });
  results[n] = { scoreOnly, ranking };
  console.log(`${n} issues:`);
  console.log(`  scoreIssue per issue: median ${fmt(scoreOnly.median)}, p95 ${fmt(scoreOnly.p95)} (${scoreOnly.reps} reps)`);
  console.log(`  normalize + score + rank all ${n}: median ${fmt(ranking.median)}, p95 ${fmt(ranking.p95)}, min ${fmt(ranking.min)}, max ${fmt(ranking.max)} (${ranking.reps} reps; top: ${ranking.topKey} score ${ranking.topScore})`);
}

console.log("");
console.log("JSON:");
console.log(JSON.stringify({ node: process.version, platform: `${platform()}/${arch()}`, cpu: cpu ? cpu.model.trim() : null, results }, null, 2));
