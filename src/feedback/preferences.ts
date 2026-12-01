// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

/**
 * The preference that gates proactive prompts, and the local spool a headless
 * run leaves behind.
 *
 * Both files live outside the workspace under the Pi agent directory, both are
 * created `0600` inside a `0700` directory, and both are read with a parser that
 * returns "absent" for anything it does not recognise: a hand-edited or
 * half-written file disables prompting rather than raising inside a hook.
 *
 * Nothing here imports the Pi runtime, so the policy is testable on its own.
 */

import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { FrictionEvent, TraceEntry } from "./types.ts";

export type FeedbackMode = "prompt" | "manual" | "off";

export const FEEDBACK_MODES: readonly FeedbackMode[] = ["prompt", "manual", "off"];

/** One preference file, versioned so a later shape can be recognised. */
export interface FeedbackPreferences {
  version: 1;
  mode: FeedbackMode;
  /** When a proactive prompt was last shown, in epoch milliseconds. */
  lastPromptAt?: number;
  /** The session a proactive prompt was last shown in. */
  lastPromptSessionId?: string;
}

/** At most one proactive prompt per 24 hours, and at most one per session. */
export const PROMPT_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/** How many headless traces stay on disk before the oldest is dropped. */
export const SPOOL_CAPACITY = 20;

export interface SpoolEntry {
  recordedAt: number;
  signals: FrictionEvent[];
  trace: TraceEntry[];
}

/** The phrase a person reads for a stored mode. */
export function describeMode(mode: FeedbackMode): string {
  if (mode === "prompt") return "prompt after a turn when friction is detected";
  if (mode === "manual") return "manual only (/async-shell-feedback)";
  return "disabled";
}

/** Read a preference file's contents, or undefined for anything unrecognised. */
export function parsePreferences(value: unknown): FeedbackPreferences | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.version !== 1) return undefined;
  const mode = FEEDBACK_MODES.find((candidate) => candidate === record.mode);
  if (!mode) return undefined;
  const preferences: FeedbackPreferences = { version: 1, mode };
  if (typeof record.lastPromptAt === "number" && Number.isFinite(record.lastPromptAt)) {
    preferences.lastPromptAt = record.lastPromptAt;
  }
  if (typeof record.lastPromptSessionId === "string" && record.lastPromptSessionId !== "") {
    preferences.lastPromptSessionId = record.lastPromptSessionId;
  }
  return preferences;
}

/** Undefined means "not decided yet", which is what triggers the deferred opt-in. */
export function loadPreferences(path: string): FeedbackPreferences | undefined {
  try {
    return parsePreferences(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return undefined;
  }
}

/**
 * Write through a temporary file in the same directory, so a concurrent reader
 * sees the old content or the new one and never half of either.
 */
export function savePreferences(path: string, preferences: FeedbackPreferences): void {
  writeJsonAtomic(path, preferences);
}

/** Write JSON through a private sibling, then atomically replace the target. */
function writeJsonAtomic(
  path: string,
  value: FeedbackPreferences | { version: 1; traces: SpoolEntry[] },
): void {
  ensurePrivateDir(dirname(path));
  const temporary = path + "." + process.pid + ".tmp";
  writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  renameSync(temporary, path);
}

/** A directory only this local user can enter. */
function ensurePrivateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  try {
    chmodSync(path, 0o700);
  } catch {
    /* a filesystem without POSIX modes still holds the file */
  }
}

/**
 * The stricter of two limits: a new session may not re-prompt for the same
 * signal, and no session may prompt twice in a day. A clock that moved backwards
 * counts as "not elapsed", which fails toward silence rather than nagging.
 */
export function promptAllowed(
  preferences: FeedbackPreferences,
  sessionId: string,
  now: number,
  cooldownMs = PROMPT_COOLDOWN_MS,
): boolean {
  if (preferences.mode !== "prompt") return false;
  if (preferences.lastPromptSessionId !== undefined && preferences.lastPromptSessionId === sessionId) {
    return false;
  }
  if (preferences.lastPromptAt === undefined) return true;
  return now - preferences.lastPromptAt >= cooldownMs;
}

/** Record that a prompt was shown, before it is shown. */
export function recordPrompt(
  preferences: FeedbackPreferences,
  now: number,
  sessionId: string,
): FeedbackPreferences {
  return { ...preferences, lastPromptAt: now, lastPromptSessionId: sessionId };
}

/** What is on disk, oldest first. A malformed entry is dropped, not repaired. */
export function loadSpool(path: string): SpoolEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const record = parsed as Record<string, unknown>;
  if (record.version !== 1 || !Array.isArray(record.traces)) return [];
  const entries: SpoolEntry[] = [];
  for (const candidate of record.traces) {
    if (!candidate || typeof candidate !== "object") continue;
    const entry = candidate as Record<string, unknown>;
    if (!Array.isArray(entry.signals) || !Array.isArray(entry.trace)) continue;
    const recordedAt =
      typeof entry.recordedAt === "number" && Number.isFinite(entry.recordedAt) ? entry.recordedAt : 0;
    // SAFETY: the two arrays are re-validated field by field where they are
    // read; the card renderer accepts no value it does not recognise.
    entries.push({
      recordedAt,
      signals: entry.signals as FrictionEvent[],
      trace: entry.trace as TraceEntry[],
    });
  }
  return entries;
}

/** Append one trace, keeping the newest `capacity` entries. */
export function appendSpool(
  path: string,
  entry: SpoolEntry,
  capacity = SPOOL_CAPACITY,
): SpoolEntry[] {
  const entries = [...loadSpool(path), entry].slice(-Math.max(1, Math.trunc(capacity)));
  const payload = { version: 1 as const, traces: entries };
  writeJsonAtomic(path, payload);
  return entries;
}

/** Drop every spooled trace. Called once a report has left the machine. */
export function clearSpool(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // Cleanup must not turn a filed issue or a preference change into a failed
    // lifecycle hook. A later manual report can still show the stale entry.
  }
}
