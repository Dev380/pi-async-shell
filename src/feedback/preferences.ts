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

/** Rows an unanchored legacy signal is pointed at, from the end of its incident. */
export const LEGACY_ANCHOR_ROWS = 12;

export interface SpoolEntry {
  /** Epoch milliseconds. */
  recordedAt: number;
  /**
   * The session the snapshot came from.
   *
   * A headless run appends a snapshot of its whole trace each turn, so several
   * entries can describe one run and share rows. Optional: a spool written
   * before this field existed holds no proof either way, and each such entry
   * stays its own incident.
   */
  session?: string;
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
    const session = sessionOf(entry.session);
    // SAFETY: the two arrays are re-validated field by field where they are
    // read; the card renderer accepts no value it does not recognise.
    entries.push({
      recordedAt,
      session,
      signals: entry.signals as FrictionEvent[],
      trace: entry.trace as TraceEntry[],
    });
  }
  return entries;
}

/**
 * Combine stored and live incidents into the material one card prints.
 *
 * Every incident numbers its trace rows from its own session, so combining the
 * signals of several entries with one entry's trace produced anchors that named
 * rows belonging to a different run. Entries of one session are grouped first,
 * their rows united by `TraceEntry.index` — a headless run appends a snapshot of
 * its whole trace each turn, so the later ones repeat rows the earlier ones had.
 *
 * Rows are then numbered once across the card, and each signal's anchors are
 * remapped through the row it actually names rather than through an offset: a
 * ring that dropped the first rows would otherwise shift a signal onto another
 * call's evidence. A signal from a version that carried no anchors is pointed at
 * the end of its own incident, which is what such a report printed.
 */
export function mergeIncidents(incidents: readonly SpoolEntry[]): {
  signals: FrictionEvent[];
  trace: TraceEntry[];
} {
  const signals: FrictionEvent[] = [];
  const trace: TraceEntry[] = [];
  for (const group of groupIncidents(incidents)) {
    const positionOf = new Map<number, number>();
    for (const row of group.trace) {
      positionOf.set(row.index, trace.length + 1);
      trace.push({ ...row, index: trace.length + 1 });
    }
    const tail = group.trace
      .slice(-LEGACY_ANCHOR_ROWS)
      .map((row) => positionOf.get(row.index))
      .filter((value): value is number => value !== undefined);
    for (const signal of group.signals) {
      const anchors = Array.isArray(signal.trace) ? signal.trace : [];
      const remapped =
        anchors.length === 0
          ? tail
          : anchors
              .filter((value) => typeof value === "number" && Number.isFinite(value))
              // A group's own `positionOf` is the isolation: a value it
              // returns is a row of this incident, numbered after the rows
              // already emitted. A cross-incident comparison here would be a
              // guard that can never reject.
              .map((value) => positionOf.get(value))
              .filter((value): value is number => value !== undefined);
      signals.push({ ...signal, trace: [...new Set(remapped)].sort((left, right) => left - right) });
    }
  }
  return { signals, trace };
}

/** A session id from an untrusted value, or undefined. */
function sessionOf(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * Group the entries that describe one session, oldest first.
 *
 * An entry without a session id is its own incident: a spool written before the
 * id existed cannot be shown to be a snapshot of another entry.
 */
function groupIncidents(incidents: readonly SpoolEntry[]): SpoolEntry[] {
  const groups: SpoolEntry[] = [];
  const bySession = new Map<string, SpoolEntry>();
  for (const incident of incidents) {
    const session = sessionOf(incident.session);
    const existing = session === undefined ? undefined : bySession.get(session);
    if (!existing) {
      const copy: SpoolEntry = {
        recordedAt: incident.recordedAt,
        signals: [...incident.signals],
        trace: [...incident.trace],
      };
      if (session !== undefined) {
        copy.session = session;
        bySession.set(session, copy);
      }
      groups.push(copy);
      continue;
    }
    const seenRows = new Set(existing.trace.map((row) => row.index));
    for (const row of incident.trace) {
      if (seenRows.has(row.index)) continue;
      seenRows.add(row.index);
      existing.trace.push(row);
    }
    existing.trace.sort((left, right) => left.index - right.index);
    existing.recordedAt = incident.recordedAt;
    const signalPosition = new Map(existing.signals.map((signal, index) => [signal.id, index]));
    for (const signal of incident.signals) {
      const position = signalPosition.get(signal.id);
      if (position === undefined) {
        signalPosition.set(signal.id, existing.signals.length);
        existing.signals.push(signal);
        continue;
      }
      // A snapshot contains the signal's current state. The later one may have
      // a new errorKind, another anchor, or a recovery the first one did not.
      existing.signals[position] = signal;
    }
  }
  return groups;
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
