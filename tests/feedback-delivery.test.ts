import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  deliverFeedback,
  spawnCommand,
  type CommandOutcome,
  type CommandRunner,
} from "../src/feedback/delivery.ts";
import { tempCwd } from "./helpers.ts";

/**
 * The delivery ladder, including the process call it rests on.
 *
 * `gh` is faked here; the runner that actually spawns a process is exercised
 * against `node` itself, because the interesting failure is the one that used
 * to reject — a missing binary in a settled handler must resolve, not throw.
 */

function runner(outcomes: CommandOutcome[]): { run: CommandRunner; calls: { command: string; args: string[]; input?: string }[] } {
  const calls: { command: string; args: string[]; input?: string }[] = [];
  return {
    calls,
    async run(command, args, options) {
      calls.push({ command, args, input: options?.input });
      const outcome = outcomes.shift();
      if (!outcome) throw new Error("unexpected command: " + command + " " + args.join(" "));
      return outcome;
    },
  };
}

test("spawnCommand feeds stdin and returns what the process wrote", async () => {
  const outcome = await spawnCommand(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], {
    input: "hello from a card",
  });
  assert.equal(outcome.exitCode, 0);
  assert.equal(outcome.stdout, "hello from a card");
});

test("spawnCommand resolves for a binary that does not exist", async () => {
  const outcome = await spawnCommand("pas-definitely-missing-binary-xyz", []);
  assert.equal(outcome.exitCode, -1);
  assert.match(outcome.stderr, /ENOENT|spawn/i);
});

test("a filed issue reports the URL gh printed", async () => {
  const fake = runner([
    { exitCode: 0, stdout: "Creating issue in Zhuocheng-Lang/pi-async-shell\nhttps://github.com/Zhuocheng-Lang/pi-async-shell/issues/12\n", stderr: "" },
  ]);
  const result = await deliverFeedback("card", { runCommand: fake.run });
  assert.deepEqual(result, {
    kind: "issue",
    url: "https://github.com/Zhuocheng-Lang/pi-async-shell/issues/12",
    attempts: 1,
  });
  assert.deepEqual(fake.calls[0]?.args, [
    "issue",
    "create",
    "--repo",
    "Zhuocheng-Lang/pi-async-shell",
    "--title",
    "pi-async-shell friction report",
    "--body-file",
    "-",
    "--label",
    "feedback/friction",
  ]);
  assert.equal(fake.calls[0]?.input, "card");
});

test("a successful gh call with no URL still points somewhere useful", async () => {
  const fake = runner([{ exitCode: 0, stdout: "", stderr: "" }]);
  const result = await deliverFeedback("card", { runCommand: fake.run });
  assert.equal(result.kind, "issue");
  assert.equal((result as { url: string }).url, "https://github.com/Zhuocheng-Lang/pi-async-shell/issues");
});

test("a missing label retries once without it", async () => {
  const fake = runner([
    { exitCode: 1, stdout: "", stderr: "could not add label: 'feedback/friction' not found" },
    { exitCode: 0, stdout: "https://github.com/Zhuocheng-Lang/pi-async-shell/issues/13", stderr: "" },
  ]);
  const result = await deliverFeedback("card", { runCommand: fake.run });
  assert.equal(result.kind, "issue");
  assert.equal((result as { attempts: number }).attempts, 2);
  assert.equal(fake.calls[1]?.args.includes("--label"), false);
});

test("a failed unlabelled retry falls back after exactly two attempts", async () => {
  const fake = runner([
    { exitCode: 1, stdout: "", stderr: "label feedback/friction not found" },
    { exitCode: 1, stdout: "", stderr: "authentication required" },
  ]);
  const result = await deliverFeedback("reviewed", { runCommand: fake.run });
  assert.equal(fake.calls.length, 2);
  assert.equal(result.kind, "fallback");
});

test("spawnCommand reports a non-zero exit and stderr without rejecting", async () => {
  const outcome = await spawnCommand(process.execPath, ["-e", "process.stderr.write('failed deliberately'); process.exit(7)"]);
  assert.equal(outcome.exitCode, 7);
  assert.equal(outcome.stderr, "failed deliberately");
});

test("a network failure does not retry and falls back", async () => {
  const dir = tempCwd("pas-delivery-");
  const reportPath = join(dir, "last-report.md");
  const fake = runner([{ exitCode: 1, stdout: "", stderr: "dial tcp: connection refused" }]);
  const result = await deliverFeedback("reviewed card", { runCommand: fake.run, reportPath });
  assert.equal(fake.calls.length, 1, "a failure that is not about the label is not worth a second call");
  assert.equal(result.kind, "fallback");
  const fallback = result as { url: string; path: string };
  assert.match(fallback.url, /^https:\/\/github\.com\/Zhuocheng-Lang\/pi-async-shell\/issues\/new\?title=/);
  assert.equal(fallback.path, reportPath);
  assert.equal(existsSync(reportPath), true);
  assert.equal(readFileSync(reportPath, "utf8"), "reviewed card\n");
});

test("a fallback rewrite restores private permissions on an existing report", async () => {
  const dir = tempCwd("pas-delivery-");
  const reportPath = join(dir, "last-report.md");
  writeFileSync(reportPath, "old", { mode: 0o644 });
  chmodSync(reportPath, 0o644);
  const fake = runner([{ exitCode: 1, stdout: "", stderr: "offline" }]);
  const result = await deliverFeedback("new reviewed card", { runCommand: fake.run, reportPath });
  assert.equal(result.kind, "fallback");
  assert.equal(statSync(reportPath).mode & 0o777, 0o600);
  assert.equal(readFileSync(reportPath, "utf8"), "new reviewed card\n");
});

test("a fallback without a report path still returns the URL", async () => {
  const fake = runner([{ exitCode: -1, stdout: "", stderr: "spawn gh ENOENT" }]);
  const result = await deliverFeedback("card", { runCommand: fake.run });
  assert.equal(result.kind, "fallback");
  assert.equal((result as { path: string }).path, "");
});
