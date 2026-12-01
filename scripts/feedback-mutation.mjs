// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

/**
 * Focused mutation testing for the feedback subsystem.
 *
 * Every mutant is applied to a disposable copy of src/ and tests/. The real
 * working copy is never edited. A mutant passes this harness only when the
 * focused Node tests exit non-zero; a surviving mutant or a broken harness
 * makes the command fail.
 */

import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const observer = "tests/feedback-observer.test.ts";
const card = "tests/feedback-card.test.ts";
const controller = "tests/feedback-controller.test.ts";
const delivery = "tests/feedback-delivery.test.ts";
const mount = "tests/feedback-mount.test.ts";
const preferences = "tests/feedback-preferences.test.ts";

/**
 * Each replacement is deliberately small and syntactically valid.
 * The test field limits execution to the file that owns the contract.
 */
const mutations = [
  {
    name: "polling fires below its threshold",
    file: "src/feedback/observer.ts",
    from: "if (state.polls < POLL_THRESHOLD || state.pollTurn === this.turnValue) return;",
    to: "if (state.polls <= POLL_THRESHOLD || state.pollTurn === this.turnValue) return;",
    tests: [observer],
  },
  {
    name: "shell_send no longer resets polling",
    file: "src/feedback/observer.ts",
    from: "if (call.tool === \"shell_await\" || call.tool === \"shell_send\" || call.tool === \"shell_cancel\") {",
    to: "if (call.tool === \"shell_await\" || call.tool === \"shell_cancel\") {",
    tests: [observer],
  },
  {
    name: "offset reads no longer reset polling",
    file: "src/feedback/observer.ts",
    from: "if (tool === \"shell_read\" && isPaging(input)) {",
    to: "if (tool === \"shell_read\" && false) {",
    tests: [observer],
  },
  {
    name: "fallback excludes its exact time boundary",
    file: "src/feedback/observer.ts",
    from: "if (gapMs < 0 || gapMs > FALLBACK_WINDOW_MS) return;",
    to: "if (gapMs < 0 || gapMs >= FALLBACK_WINDOW_MS) return;",
    tests: [observer],
  },
  {
    name: "fallback marker is not consumed",
    file: "src/feedback/observer.ts",
    from: "const marker = this.fallback;\n    if (!marker) return;\n    this.fallback = undefined;",
    to: "const marker = this.fallback;\n    if (!marker) return;",
    tests: [observer],
  },
  {
    name: "one unchanged send is enough for pty blindness",
    file: "src/feedback/observer.ts",
    from: "state.unchanged >= PTY_BLIND_SENDS - 1",
    to: "state.unchanged > PTY_BLIND_SENDS - 1",
    tests: [observer],
  },
  {
    name: "pty evidence counts historical sends",
    file: "src/feedback/observer.ts",
    from: "{ count, screenChanged: false }",
    to: "{ count: state.sends, screenChanged: false }",
    tests: [observer],
  },
  {
    name: "pty digest survives cancellation",
    file: "src/feedback/observer.ts",
    from: "state.digest = undefined;",
    to: "",
    tests: [observer],
  },
  {
    name: "pattern waits lose their regex shape flag",
    file: "src/feedback/observer.ts",
    from: "if (kind === \"pattern\" && typeof until?.regex === \"string\") shape.hasRegex = true;",
    to: "if (kind === \"pattern\" && false) shape.hasRegex = true;",
    tests: [observer],
  },
  {
    name: "a failed user command becomes a hard failure",
    file: "src/feedback/observer.ts",
    from: "if (result.isError) {",
    to: "if (result.isError || data?.status === \"failed\") {",
    tests: [observer],
  },
  {
    name: "the trace ring stops overwriting its oldest slot",
    file: "src/feedback/observer.ts",
    from: "else this.start = (this.start + 1) % this.capacity;",
    to: "",
    tests: [observer],
  },
  {
    name: "numeric shape values are no longer clamped",
    file: "src/feedback/observer.ts",
    from: "return Math.min(Math.round(value), max, MAX_NUMBER);",
    to: "return Math.round(value);",
    tests: [observer],
  },
  {
    name: "an unsuccessful await loses its result flag",
    file: "src/feedback/observer.ts",
    from: "if (tool === \"shell_await\" && typeof data?.settled === \"boolean\") {",
    to: "if (tool === \"shell_await\" && data?.settled === true) {",
    tests: [observer],
  },
  {
    name: "unknown tool names reach the card",
    file: "src/feedback/card.ts",
    from: "return typeof value === \"string\" && TRACE_TOOL_NAMES.includes(value) ? value : \"other\";",
    to: "return String(value);",
    tests: [card],
  },
  {
    name: "environment scalars bypass their character allowlist",
    file: "src/feedback/card.ts",
    from: "return /^[A-Za-z0-9 ._+~()-]+$/.test(text) ? text : \"unknown\";",
    to: "return text;",
    tests: [card],
  },
  {
    name: "the card no longer caps signal rows",
    file: "src/feedback/card.ts",
    from: "const frictions = input.frictions.slice(0, MAX_SIGNAL_ROWS);",
    to: "const frictions = input.frictions.slice(0);",
    tests: [card],
  },
  {
    name: "the card no longer caps trace rows",
    file: "src/feedback/card.ts",
    from: "const trace = input.trace.slice(-MAX_TRACE_ROWS);",
    to: "const trace = input.trace.slice(0);",
    tests: [card],
  },
  {
    name: "oversized issue URLs are not shortened",
    file: "src/feedback/card.ts",
    from: "while (body.length > 0 && build(body + marker).length > MAX_URL_LENGTH) {",
    to: "while (false) {",
    tests: [card],
  },
  {
    name: "the per-session prompt guard is disabled",
    file: "src/feedback/preferences.ts",
    from: "if (preferences.lastPromptSessionId !== undefined && preferences.lastPromptSessionId === sessionId) {",
    to: "if (false) {",
    tests: [preferences, controller],
  },
  {
    name: "the cooldown excludes its exact boundary",
    file: "src/feedback/preferences.ts",
    from: "return now - preferences.lastPromptAt >= cooldownMs;",
    to: "return now - preferences.lastPromptAt > cooldownMs;",
    tests: [preferences],
  },
  {
    name: "the spool keeps entries beyond its capacity",
    file: "src/feedback/preferences.ts",
    from: "const entries = [...loadSpool(path), entry].slice(-Math.max(1, Math.trunc(capacity)));",
    to: "const entries = [...loadSpool(path), entry].slice(Math.max(1, Math.trunc(capacity)));",
    tests: [preferences],
  },
  {
    name: "spool replacement no longer repairs permissions",
    file: "src/feedback/preferences.ts",
    from: "writeJsonAtomic(path, payload);",
    to: "writeFileSync(path, JSON.stringify(payload, null, 2) + \"\\n\", { mode: 0o600 });",
    tests: [preferences],
  },
  {
    name: "spool cleanup errors escape the lifecycle",
    file: "src/feedback/preferences.ts",
    from: "export function clearSpool(path: string): void {\n  try {\n    rmSync(path, { force: true });\n  } catch {\n    // Cleanup must not turn a filed issue or a preference change into a failed\n    // lifecycle hook. A later manual report can still show the stale entry.\n  }\n}",
    to: "export function clearSpool(path: string): void {\n  rmSync(path, { force: true });\n}",
    tests: [controller],
  },
  {
    name: "a failed cooldown write still prompts",
    file: "src/feedback/controller.ts",
    from: "if (!this.persist(recordPrompt(preferences, this.now(), this.sessionId))) return;",
    to: "this.persist(recordPrompt(preferences, this.now(), this.sessionId));",
    tests: [controller],
  },
  {
    name: "headless settlement skips the spool",
    file: "src/feedback/controller.ts",
    from: "if (!this.hasUI || !this.ui) {",
    to: "if (false) {",
    tests: [controller, mount],
  },
  {
    name: "a missing issue label is not retried",
    file: "src/feedback/delivery.ts",
    from: "if (/label/i.test(labelled.stderr)) {",
    to: "if (false) {",
    tests: [delivery, controller],
  },
  {
    name: "the reviewed report is never renamed into place",
    file: "src/feedback/delivery.ts",
    from: "renameSync(temporary, path);",
    to: "",
    tests: [delivery],
  },
  {
    name: "reload shutdown drops the observer",
    file: "src/feedback/mount.ts",
    from: "if (event.reason !== \"reload\") controller = undefined;",
    to: "controller = undefined;",
    tests: [mount],
  },
];

const work = mkdtempSync(join(tmpdir(), "pas-feedback-mutation-"));

/**
 * Run Node tests in the disposable copy.
 * @param {string[]} tests
 * @returns {import("node:child_process").SpawnSyncReturns<string>}
 */
function runTests(tests) {
  return spawnSync(process.execPath, ["--test", "--test-concurrency=1", ...tests], {
    cwd: work,
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, NO_COLOR: "1" },
  });
}

/**
 * Print enough output to diagnose a survivor or an invalid harness.
 * @param {import("node:child_process").SpawnSyncReturns<string>} result
 */
function printOutput(result) {
  const output = [result.stdout, result.stderr].filter(Boolean).join("\n");
  console.error(output.slice(-8_000));
}

try {
  for (const entry of ["src", "tests"]) {
    cpSync(join(root, entry), join(work, entry), { recursive: true });
  }
  cpSync(join(root, "package.json"), join(work, "package.json"));
  symlinkSync(join(root, "node_modules"), join(work, "node_modules"), "dir");

  const testFiles = readdirSync(join(work, "tests"))
    .filter((name) => /^feedback-.*[.]test[.]ts$/.test(name))
    .map((name) => "tests/" + name)
    .sort();
  const baseline = runTests(testFiles);
  if (baseline.status !== 0) {
    console.error("Mutation baseline failed before any source was changed.");
    printOutput(baseline);
    process.exitCode = 1;
  } else {
    console.log("Baseline: " + testFiles.length + " feedback test files passed.");
    let killed = 0;
    let failed = 0;
    for (const [index, mutant] of mutations.entries()) {
      const path = join(work, mutant.file);
      const original = readFileSync(path, "utf8");
      const occurrences = original.split(mutant.from).length - 1;
      if (occurrences !== 1) {
        console.error("ERROR " + mutant.name + ": expected one mutation site, found " + occurrences);
        failed += 1;
        continue;
      }
      writeFileSync(path, original.replace(mutant.from, mutant.to));
      const result = runTests(mutant.tests);
      writeFileSync(path, original);
      const label = String(index + 1).padStart(2, "0") + "/" + mutations.length;
      if (result.status === 1 && !result.error) {
        killed += 1;
        console.log("KILLED " + label + " " + mutant.name);
      } else if (result.status === 0) {
        failed += 1;
        console.error("SURVIVED " + label + " " + mutant.name);
        printOutput(result);
      } else {
        failed += 1;
        console.error("ERROR " + label + " " + mutant.name + ": mutant did not produce an ordinary test failure");
        printOutput(result);
      }
    }
    const score = (killed / mutations.length) * 100;
    console.log("Mutation score: " + killed + "/" + mutations.length + " (" + score.toFixed(1) + "%)");
    if (failed > 0) process.exitCode = 1;
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
