// Local manifest validator — the checks `forge lint` would run, minus the
// parts that need a Forge login (lint requires auth; this does not).
// Run via `npm test`.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { parse as parseYaml } from "yaml";

const root = new URL("..", import.meta.url).pathname;
const manifest = parseYaml(readFileSync(`${root}/manifest.yml`, "utf8"));
const indexSrc = readFileSync(`${root}/src/index.js`, "utf8");

const modules = manifest.modules || {};
const actions = Object.fromEntries((modules.action || []).map((a) => [a.key, a]));
const functions = Object.fromEntries((modules.function || []).map((f) => [f.key, f]));
const skills = Object.fromEntries((modules["rovo:skill"] || []).map((s) => [s.key, s]));
const agents = modules["rovo:agent"] || [];
const mcps = modules["rovo:mcp"] || [];
const triggers = modules.trigger || [];
const panels = modules["jira:issuePanel"] || [];

test("manifest parses and has app id + runtime", () => {
  assert.match(manifest.app.id, /^ari:cloud:ecosystem::app\/[0-9a-f-]{36}$/);
  assert.equal(manifest.app.runtime.name, "nodejs24.x");
});

test("all module keys match the required pattern", () => {
  const keys = [
    ...agents.map((a) => a.key),
    ...mcps.map((m) => m.key),
    ...triggers.map((t) => t.key),
    ...panels.map((t) => t.key),
    ...Object.keys(actions),
    ...Object.keys(functions),
    ...Object.keys(skills),
  ];
  for (const k of keys) assert.match(k, /^[a-zA-Z0-9_-]+$/, `bad key: ${k}`);
});

test("agent references resolve: actions, skills, prompt resource", () => {
  assert.equal(agents.length, 1);
  const agent = agents[0];
  assert.ok(agent.name.length <= 30, "agent name must be <= 30 chars");
  for (const key of agent.actions) assert.ok(actions[key], `agent action missing: ${key}`);
  for (const key of agent.skills) assert.ok(skills[key], `agent skill missing: ${key}`);
  const m = String(agent.prompt).match(/^resource:([^;]+);(.+)$/);
  assert.ok(m, "prompt must be a resource reference");
  const resKey = (manifest.resources || []).find((r) => r.key === m[1]);
  assert.ok(resKey, `prompt resource missing: ${m[1]}`);
  assert.ok(existsSync(`${root}/${resKey.path}/${m[2]}`), `prompt file missing: ${resKey.path}/${m[2]}`);
});

test("every action has a function with a matching exported handler", () => {
  for (const [key, a] of Object.entries(actions)) {
    assert.ok(functions[a.function], `action ${key} references missing function ${a.function}`);
    const handler = functions[a.function].handler;
    assert.match(handler, /^index\.[A-Za-z]+$/);
    const fnName = handler.split(".")[1];
    assert.ok(new RegExp(`export async function ${fnName}\\b`).test(indexSrc), `handler missing in src/index.js: ${fnName}`);
    assert.ok(["GET", "CREATE", "UPDATE", "DELETE", "TRIGGER"].includes(a.actionVerb), `bad actionVerb: ${a.actionVerb}`);
    assert.ok(typeof a.description === "string" && a.description.length > 0, `action ${key} needs a description`);
    assert.ok(a.inputs && typeof a.inputs === "object", `action ${key} needs inputs`);
    for (const [name, input] of Object.entries(a.inputs)) {
      assert.ok(input.title, `input ${key}.${name} needs title`);
      assert.ok(["string", "integer", "number", "boolean"].includes(input.type), `input ${key}.${name} bad type`);
      assert.equal(typeof input.required, "boolean", `input ${key}.${name} required must be boolean`);
      assert.ok(input.description, `input ${key}.${name} needs description`);
    }
  }
});

test("at most one rovo:mcp module; tools are existing read-only actions", () => {
  assert.ok(mcps.length <= 1, "an app can have at most one rovo:mcp module");
  if (mcps.length === 0) return;
  const mcp = mcps[0];
  assert.ok(mcp.name.length <= 30, "MCP name must be <= 30 chars");
  assert.ok(Array.isArray(mcp.tools) && mcp.tools.length > 0);
  for (const key of mcp.tools) {
    assert.ok(actions[key], `MCP tool missing: ${key}`);
    assert.notEqual(actions[key].actionVerb, "UPDATE", `write action ${key} must not be an MCP tool`);
    assert.ok(key.length < 64, "MCP tool key must be under 64 chars");
  }
  assert.ok(mcp.tools.length <= 50);
});

test("skills: source dir + SKILL.md frontmatter + tool dependencies resolve", () => {
  for (const [key, skill] of Object.entries(skills)) {
    const dir = skill.source?.dir;
    assert.ok(dir, `skill ${key} needs source.dir`);
    assert.ok(existsSync(`${root}/${dir}/SKILL.md`), `skill ${key} missing SKILL.md`);
    const raw = readFileSync(`${root}/${dir}/SKILL.md`, "utf8");
    const fm = raw.match(/^---\n([\s\S]*?)\n---\n/);
    assert.ok(fm, `skill ${key} SKILL.md needs YAML frontmatter`);
    const front = parseYaml(fm[1]);
    const dirName = dir.split("/").pop();
    assert.equal(front.name, dirName, `skill name must match directory: ${dirName}`);
    assert.match(front.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
    assert.ok(front.description && front.description.length >= 50 && front.description.length <= 1024, "skill description must be 50-1024 chars");
    const body = raw.slice(fm[0].length);
    assert.ok(body.split("\n").length <= 500, "SKILL.md body must be <= 500 lines");
    const deps = skill.dependencies?.tools || [];
    for (const tool of deps) assert.ok(actions[tool], `skill ${key} dependency missing: ${tool}`);
    if (front["allowed-tools"]) {
      const allowed = String(front["allowed-tools"]).split(/\s+/).filter(Boolean);
      for (const tool of deps) assert.ok(allowed.includes(tool), `allowed-tools must include dependency ${tool}`);
    }
  }
});

test("app.rovo metadata: tag <= 8 chars, description + keywords, skill names <= 55", () => {
  // Forge changelog 27 Nov 2026: app.rovo is required for apps with
  // rovo:skill / rovo:mcp; enforcement starts 5 Jan 2027.
  const rovo = manifest.app?.rovo;
  assert.ok(rovo, "app.rovo is required (rovo:skill + rovo:mcp are defined)");
  assert.match(rovo.tag, /^[a-z0-9]{1,8}$/, "rovo tag must be 1-8 lowercase alphanumerics");
  assert.ok(typeof rovo.description === "string" && rovo.description.length >= 20, "rovo description must be a real summary");
  assert.ok(rovo.description.length <= 100, `rovo description must be <= 100 chars (forge lint), got ${rovo.description.length}`);
  assert.ok(Array.isArray(rovo.keywords) && rovo.keywords.length > 0, "rovo keywords must be a non-empty list");
  const keywordChars = rovo.keywords.reduce((n, k) => n + String(k).length, 0);
  assert.ok(keywordChars <= 50, `rovo keywords combined must be <= 50 chars (forge lint), got ${keywordChars}`);
  for (const k of rovo.keywords) assert.ok(typeof k === "string" && k.length > 0, `bad keyword: ${k}`);
  for (const skill of Object.values(skills)) {
    assert.ok(skill.key.length <= 55, `skill name over the 55-char limit: ${skill.key}`);
  }
});

test("show-recent-decisions is a read-only MCP tool; apply-triage stays out of MCP", () => {
  const mcpTools = (mcps[0]?.tools || []);
  assert.ok(mcpTools.includes("show-recent-decisions"), "history read must be exposed via MCP");
  assert.ok(!mcpTools.includes("apply-triage"), "the write action must never be an MCP tool");
  assert.equal(actions["show-recent-decisions"].actionVerb, "GET");
});

test("scopes cover everything the actions call", () => {
  const scopes = new Set(manifest.permissions?.scopes || []);
  for (const s of ["read:jira-work", "read:jira-user", "write:jira-work"]) {
    assert.ok(scopes.has(s), `missing scope: ${s}`);
  }
  // storage:app is required by the decision history (@forge/kvs in
  // src/history.js); it is the only scope the history feature adds.
  assert.ok(scopes.has("storage:app"), "missing scope: storage:app (decision history)");
  for (const s of [
    "read:graph:issue:jira",
    "read:graph:issue-status:jira",
    "read:graph:issue-comment:jira",
    "read:graph:user:atlassian",
    "read:graph:team:atlassian",
  ]) {
    assert.ok(scopes.has(s), `missing Teamwork Graph scope: ${s}`);
  }
  assert.ok(scopes.size <= 50, "Forge caps an app at 50 scopes");
});

test("every function module key is used by an action, trigger or panel resolver", () => {
  const used = new Set([
    ...Object.values(actions).map((a) => a.function),
    ...triggers.map((t) => t.function),
    ...panels.map((t) => t.resolver?.function),
  ]);
  for (const key of Object.keys(functions)) assert.ok(used.has(key), `unused function: ${key}`);
});

test("auto-triage trigger: created-issue event wired to an exported handler", () => {
  assert.equal(triggers.length, 1, "exactly one product trigger (auto-triage)");
  const t = triggers[0];
  assert.equal(t.key, "auto-triage-on-create");
  assert.deepEqual(t.events, ["avi:jira:created:issue"]);
  assert.ok(functions[t.function], `trigger references missing function ${t.function}`);
  const handler = functions[t.function].handler;
  assert.equal(handler, "index.autoTriageOnCreate");
  assert.ok(/export async function autoTriageOnCreate\b/.test(indexSrc), "autoTriageOnCreate handler missing in src/index.js");
  // The trigger is not a Rovo action and must never surface as one:
  // it cannot be invoked from chat or MCP, only by the platform event.
  assert.ok(!actions["auto-triage-on-create"], "trigger must not be an action");
  assert.ok(!(mcps[0]?.tools || []).includes("auto-triage-on-create"), "trigger must not be an MCP tool");
  assert.ok(!agents[0].actions.includes("auto-triage-on-create"), "trigger must not be an agent action");
});

test("issue panel: UI Kit module wired to resource + resolver handler", () => {
  assert.equal(panels.length, 1, "exactly one jira:issuePanel");
  const panel = panels[0];
  assert.equal(panel.key, "triage-issue-panel");
  assert.equal(panel.render, "native", "UI Kit panels render native");
  assert.ok(panel.title && panel.title.length <= 30);
  const res = (manifest.resources || []).find((r) => r.key === panel.resource);
  assert.ok(res, `panel resource missing: ${panel.resource}`);
  assert.equal(res.path, "src/frontend/index.jsx");
  assert.ok(existsSync(`${root}/${res.path}`), "panel frontend file missing");
  const fn = functions[panel.resolver?.function];
  assert.ok(fn, "panel resolver function missing");
  assert.equal(fn.handler, "index.panelHandler");
  assert.ok(/export \{ handler as panelHandler \}/.test(indexSrc), "panelHandler re-export missing");
  const frontend = readFileSync(`${root}/${res.path}`, "utf8");
  assert.match(frontend, /from "@forge\/react"/);
  assert.match(frontend, /invoke\("getPanelData"\)/);
  assert.match(frontend, /invoke\("applyPanelTriage"/);
  assert.match(frontend, /confirmed: true/, "panel apply must send the confirmation flag");
  const resolverSrc = readFileSync(`${root}/src/resolvers/index.js`, "utf8");
  assert.match(resolverSrc, /define\("getPanelData"/);
  assert.match(resolverSrc, /define\("applyPanelTriage"/);
  assert.match(resolverSrc, /validatePanelApply/, "resolver must enforce confirmation server-side");
  // The panel is a UI surface, never an agent action or MCP tool.
  assert.ok(!actions["triage-issue-panel"]);
  assert.ok(!(mcps[0]?.tools || []).includes("triage-issue-panel"));
});

test("panel dependencies are pinned in package.json", () => {
  const pkg = JSON.parse(readFileSync(`${root}/package.json`, "utf8"));
  for (const dep of ["react", "@forge/react", "@forge/bridge", "@forge/resolver"]) {
    assert.ok(pkg.dependencies?.[dep], `missing dependency: ${dep}`);
    assert.match(pkg.dependencies[dep], /^\d+\.\d+\.\d+$/, `${dep} must be pinned exact, got ${pkg.dependencies[dep]}`);
  }
  assert.match(pkg.dependencies.react, /^18\./, "UI Kit expects react 18");
});
