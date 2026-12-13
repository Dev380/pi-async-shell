// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

/**
 * Delivery: one reviewed card, three ways out of the machine.
 *
 * The primary path is `gh issue create` with the friction label and one
 * namespaced label per signal, followed by `gh issue close --reason "not planned"`.
 * Closed reports stay searchable without filling the open backlog. A repository
 * that has not created the labels yet gets one unlabelled creation retry before
 * the close. When creation fails — no `gh`, no authentication, no network — the
 * card is still not lost: this writes it to a private local file and hands the
 * person a pre-filled issue URL.
 *
 * There is deliberately no clipboard step. `wl-copy` stays resident to serve the
 * selection, so a fallback that pasted would hold the settled turn open until
 * the person pasted something. The pre-filled URL already carries the whole
 * card, and the local file carries what the person edited, so the two together
 * do everything a clipboard copy would.
 *
 * Every process call is injectable, so the degradation ladder is a unit test
 * rather than a machine that happens to lack a GitHub CLI.
 */

import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { feedbackIssueUrl } from "./card.ts";
import { FEEDBACK_LABEL, FEEDBACK_REPOSITORY, FEEDBACK_TITLE } from "./types.ts";

/** A finished process call: no throw, no partial state, just what it said. */
export interface CommandOutcome {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** `args`, `input` and `timeoutMs` are passed through; a missing binary resolves, never rejects. */
export type CommandRunner = (
  command: string,
  args: string[],
  options?: { input?: string; timeoutMs?: number },
) => Promise<CommandOutcome>;

export interface DeliveryOptions {
  runCommand?: CommandRunner;
  /** Where the fallback writes the reviewed card. */
  reportPath?: string;
  repository?: string;
  labels?: readonly string[];
  title?: string;
}

export interface DeliveryIssue {
  kind: "issue";
  url: string;
  /** Whether the new issue was closed. A close failure never repeats creation. */
  closed: boolean;
  /** How many `gh` create and close calls ran. */
  attempts: number;
}

export interface DeliveryFallback {
  kind: "fallback";
  url: string;
  /** The local copy of the reviewed card, or "" when no path was configured. */
  path: string;
}

export type DeliveryResult = DeliveryIssue | DeliveryFallback;

/** A `gh` call that hangs must not hold the settled turn open. */
export const COMMAND_TIMEOUT_MS = 20_000;

/**
 * Closing costs one API call against an issue that already exists, so it gets a
 * shorter deadline: a hung close would otherwise add a second full timeout to
 * the settled turn, and the report is already filed by then.
 */
export const CLOSE_TIMEOUT_MS = 5_000;

/**
 * Spawn, collect, and resolve.
 *
 * A missing binary emits `error` and `close`; resolving twice is harmless, and
 * the second resolve is the one that sees the final streams.
 */
export const spawnCommand: CommandRunner = (command, args, options = {}) =>
  new Promise<CommandOutcome>((resolve) => {
    let stdout = "";
    let stderr = "";
    let child;
    try {
      child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    } catch (error) {
      resolve({ exitCode: -1, stdout: "", stderr: String(error) });
      return;
    }
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, options.timeoutMs ?? COMMAND_TIMEOUT_MS);
    timer.unref?.();
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ exitCode: -1, stdout, stderr: stderr + String(error) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? -1, stdout, stderr });
    });
    child.stdin?.end(options.input ?? "");
  });

/**
 * File the card.
 *
 * `approved` is what a person submitted from `ctx.ui.editor`; this module never
 * decides that the card may leave.
 */
export async function deliverFeedback(
  approved: string,
  options: DeliveryOptions = {},
): Promise<DeliveryResult> {
  const run = options.runCommand ?? spawnCommand;
  const repository = options.repository ?? FEEDBACK_REPOSITORY;
  const labels = options.labels ?? [FEEDBACK_LABEL];
  const title = options.title ?? FEEDBACK_TITLE;
  const base = ["issue", "create", "--repo", repository, "--title", title, "--body-file", "-"];
  const labelledArgs = [...base];
  for (const label of labels) labelledArgs.push("--label", label);

  let attempts = 0;
  const labelled = await run("gh", labelledArgs, { input: approved });
  attempts += 1;
  if (labelled.exitCode === 0) return finishIssue(run, labelled.stdout, repository, attempts);

  // A label this repository does not have yet refuses the whole issue. The card
  // is complete without it, so the second attempt is the same issue, unlabelled.
  if (/label/i.test(labelled.stderr)) {
    const unlabelled = await run("gh", base, { input: approved });
    attempts += 1;
    if (unlabelled.exitCode === 0) return finishIssue(run, unlabelled.stdout, repository, attempts);
  }

  const path = options.reportPath ? writeReport(approved, options.reportPath) : "";
  const url = feedbackIssueUrl(approved, { repository, labels, title });
  return { kind: "fallback", url, path };
}

/** Close a newly created issue without ever creating a duplicate on close failure. */
async function finishIssue(
  run: CommandRunner,
  stdout: string,
  repository: string,
  attempts: number,
): Promise<DeliveryIssue> {
  const url = issueUrl(stdout, repository);
  // A successful but unparsable gh response names no issue we can safely close.
  const parts = url.split("/");
  const issueNumber = parts.at(-1) ?? "";
  if (parts.at(-2) !== "issues" || !/^[0-9]+$/.test(issueNumber)) {
    return { kind: "issue", url, closed: false, attempts };
  }
  const closed = await run("gh", ["issue", "close", url, "--reason", "not planned"], {
    timeoutMs: CLOSE_TIMEOUT_MS,
  });
  return { kind: "issue", url, closed: closed.exitCode === 0, attempts: attempts + 1 };
}

/** `gh` prints the new issue's URL; keep only that, and only a github.com one. */
function issueUrl(stdout: string, repository: string): string {
  const match = /https:\/\/github\.com\/\S+/.exec(stdout);
  return match ? match[0].replace(/[.,)]+$/, "") : "https://github.com/" + repository + "/issues";
}

/** A private file under the extension's own directory. */
function writeReport(text: string, path: string): string {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  try {
    chmodSync(directory, 0o700);
  } catch {
    /* a filesystem without POSIX modes still holds the file */
  }
  const temporary = path + "." + process.pid + ".tmp";
  writeFileSync(temporary, text.endsWith("\n") ? text : text + "\n", { mode: 0o600 });
  renameSync(temporary, path);
  return path;
}
