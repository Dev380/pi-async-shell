// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

/**
 * The feedback card: the only thing this package ever sends off the machine.
 *
 * The card is built by a deterministic serializer over an allowlist, not by a
 * model and not by redacting a transcript. Two properties come out of that:
 *
 * 1. A field the allowlist does not name cannot appear, because no code path
 *    copies an unknown field. `formatShape` walks a fixed field order and
 *    prints a value only when it matches a closed set or is a finite number.
 * 2. A value the allowlist rejects is dropped silently rather than printed, so
 *    a hand-edited spool file or a future caller cannot widen the card.
 *
 * The wording lives here, next to the shape of the card, because it is what a
 * maintainer and a person both read.
 */

import { formatDuration } from "../presentation.ts";
import {
  EXIT_SOURCE_VALUES,
  FEEDBACK_LABEL,
  FEEDBACK_REPOSITORY,
  FRICTION_KINDS,
  FRICTION_LABELS,
  SHAPE_ENUM_FIELDS,
  SHAPE_ORDER,
  STATUS_VALUES,
  TRACE_TOOL_NAMES,
  type FeedbackEnvironment,
  type FrictionEvent,
  type FrictionKind,
  type TraceEntry,
  type TraceResult,
  type TraceShape,
} from "./types.ts";

/** The first line of every card, so a maintainer can find one in an issue body. */
export const REPORT_MARKER = "<!-- pi-async-shell friction report -->";

/** Rows a card prints. The observer keeps more than a card shows. */
export const MAX_SIGNAL_ROWS = 16;
export const MAX_TRACE_ROWS = 40;

/** A GitHub issue URL is a GET; keep it inside what a browser and a proxy accept. */
export const MAX_URL_LENGTH = 7_000;

export interface FeedbackCardInput {
  frictions: readonly FrictionEvent[];
  trace: readonly TraceEntry[];
  environment: FeedbackEnvironment;
  /** Epoch milliseconds. Injected so a test can pin the text. */
  now: number;
  /** Where the signals came from: this session, or a headless run's local spool. */
  source?: "session" | "spool";
}

export interface IssueUrlOptions {
  repository?: string;
  label?: string;
  title?: string;
}

/** The signals present, in declaration order, with duplicates removed. */
export function signalLabels(frictions: readonly FrictionEvent[]): string[] {
  const present = new Set<FrictionKind>();
  for (const friction of frictions) {
    const kind = FRICTION_KINDS.find((candidate) => candidate === friction.kind);
    if (kind) present.add(kind);
  }
  return FRICTION_KINDS.filter((kind) => present.has(kind)).map((kind) => FRICTION_LABELS[kind]);
}

/** The issue title: one phrase per signal kind. */
export function frictionTitle(frictions: readonly FrictionEvent[]): string {
  const labels = signalLabels(frictions);
  return labels.length === 0
    ? "pi-async-shell friction report"
    : "pi-async-shell friction: " + labels.join(", ");
}

/** One line for `ctx.ui.confirm`. */
export function signalSummary(frictions: readonly FrictionEvent[]): string {
  const labels = signalLabels(frictions);
  if (labels.length === 0) return "No friction signal was recorded in this session.";
  const noun = frictions.length === 1 ? "signal" : "signals";
  return (
    frictions.length +
    " " +
    noun +
    " detected (" +
    labels.join(", ") +
    "). Build a zero-payload structural trace for you to review?"
  );
}

/**
 * The Markdown card.
 *
 * Every dynamic cell goes through `safeTool`, `formatShape`, `formatResult`,
 * `formatEvidence` or `scalar`, and each of those returns a value from a closed
 * set or a bounded number. Nothing is interpolated straight from an observation.
 */
export function renderFeedbackCard(input: FeedbackCardInput): string {
  const frictions = input.frictions.slice(0, MAX_SIGNAL_ROWS);
  const trace = input.trace.slice(-MAX_TRACE_ROWS);
  const labels = signalLabels(frictions);
  const source = input.source === "spool" ? "an earlier session (local spool)" : "this session";
  const lines: string[] = [];

  lines.push(REPORT_MARKER);
  lines.push(
    "<!-- Built by pi-async-shell from an allowlist of parameter shapes and result enums.",
    "     No command text, path, environment value, PTY input, regex, or output content is included. -->",
  );
  lines.push("");
  lines.push("## What the observer recorded");
  lines.push("");
  lines.push("| Field | Value |");
  lines.push("| --- | --- |");
  lines.push("| Signals | " + (labels.join(", ") || "none recorded") + " |");
  lines.push("| Recorded | " + timestamp(input.now) + " |");
  lines.push("| Source | " + source + " |");
  lines.push("");
  lines.push("## Environment");
  lines.push("");
  lines.push("| Field | Value |");
  lines.push("| --- | --- |");
  lines.push("| Extension | " + scalar("pi-async-shell " + input.environment.extensionVersion) + " |");
  lines.push("| Pi host | " + scalar(input.environment.piVersion) + " |");
  lines.push("| Node | " + scalar(input.environment.node) + " |");
  lines.push("| Platform | " + scalar(input.environment.platform + " " + input.environment.arch) + " |");
  lines.push("");
  lines.push("## Friction signals");
  lines.push("");
  if (frictions.length === 0) {
    lines.push("No signal was captured. The sections below describe the tool calls that ran.");
  } else {
    lines.push("| # | Signal | Tool | Turn | Evidence |");
    lines.push("| --- | --- | --- | --- | --- |");
    frictions.forEach((friction, index) => {
      lines.push(
        "| " +
          (index + 1) +
          " | " +
          label(friction.kind) +
          " | `" +
          safeTool(friction.tool) +
          "` | " +
          count(friction.turn) +
          " | " +
          formatEvidence(friction) +
          " |",
      );
    });
  }
  lines.push("");
  lines.push("## Structural trace");
  lines.push("");
  if (trace.length === 0) {
    lines.push("No tool call was observed in this session.");
  } else {
    lines.push("| # | Tool | Shape | Result | Duration |");
    lines.push("| --- | --- | --- | --- | --- |");
    for (const entry of trace) {
      lines.push(
        "| " +
          count(entry.index) +
          " | `" +
          safeTool(entry.tool) +
          "` | " +
          formatShape(entry.shape) +
          " | " +
          formatResult(entry.result) +
          " | " +
          formatDuration(duration(entry.durationMs)) +
          " |",
      );
    }
    lines.push("");
    lines.push("Shape flags are parameter names and enum values only. The trace is the tail of the run.");
  }
  lines.push("");
  lines.push("## Intent (optional)");
  lines.push("");
  lines.push(
    "Add whatever abstract context helps: what you were trying to do, and what you expected instead.",
  );
  lines.push(
    "Do not paste commands, paths, arguments, environment values, or output. A person reviews this card before it is sent.",
  );
  return lines.join("\n");
}

/** The pre-filled "new issue" URL the fallback path hands to a person. */
export function feedbackIssueUrl(card: string, options: IssueUrlOptions = {}): string {
  const repository = options.repository ?? FEEDBACK_REPOSITORY;
  const label = options.label ?? FEEDBACK_LABEL;
  const title = options.title ?? "pi-async-shell friction report";
  const build = (body: string): string =>
    "https://github.com/" +
    repository +
    "/issues/new?title=" +
    encodeURIComponent(title) +
    "&body=" +
    encodeURIComponent(body) +
    "&labels=" +
    encodeURIComponent(label);

  const url = build(card);
  if (url.length <= MAX_URL_LENGTH) return url;

  const marker =
    "\n\n_The card was shortened to fit this URL. The full card is in the local copy this report wrote._";
  let body = card;
  while (body.length > 0 && build(body + marker).length > MAX_URL_LENGTH) {
    body = body.slice(0, Math.max(0, body.length - 500));
  }
  return build(body + marker);
}

// ------------------------------------------------------------------- rendering

/** A parameter shape as `field=value` pairs, in a fixed order. */
export function formatShape(shape: TraceShape): string {
  if (!shape || typeof shape !== "object") return "—";
  const parts: string[] = [];
  for (const field of SHAPE_ORDER) {
    const value = (shape as Record<string, unknown>)[field];
    if (value === undefined) continue;
    const text = printShapeValue(field, value);
    if (text !== undefined) parts.push(field + "=" + text);
  }
  return parts.length === 0 ? "—" : parts.join(" ");
}

/** A result as enum names. A field the allowlist does not name is not printed. */
export function formatResult(result: TraceResult): string {
  if (!result || typeof result !== "object") return "—";
  const parts: string[] = [];
  if (result.isError === true) parts.push("error");
  if (typeof result.status === "string" && STATUS_VALUES.includes(result.status)) parts.push(result.status);
  if (
    typeof result.exitSource === "string" &&
    EXIT_SOURCE_VALUES.includes(result.exitSource)
  ) {
    parts.push("exitSource=" + result.exitSource);
  }
  if (result.truncated === true) parts.push("truncated");
  if (result.settled === true) parts.push("settled");
  if (result.settled === false) parts.push("no settle");
  return parts.length === 0 ? "—" : parts.join(" · ");
}

/** The countable facts behind a signal, in words a maintainer reads. */
export function formatEvidence(friction: FrictionEvent): string {
  const evidence = friction.evidence;
  if (!evidence || typeof evidence !== "object") return "—";
  const parts: string[] = [];
  if (typeof evidence.count === "number" && Number.isFinite(evidence.count) && evidence.count >= 0) {
    parts.push(count(evidence.count) + " observed");
  }
  if (evidence.after === "failure" || evidence.after === "cancelled") {
    parts.push("after " + evidence.after);
  }
  if (typeof evidence.gapMs === "number" && Number.isFinite(evidence.gapMs) && evidence.gapMs >= 0) {
    parts.push(formatDuration(duration(evidence.gapMs)) + " later");
  }
  if (evidence.screenChanged === false) parts.push("screen unchanged");
  // A manual report keeps what a prompt no longer interrupts for, so it says so.
  if (friction.resolved === true) parts.push("answered by the agent");
  return parts.length === 0 ? "—" : parts.join(", ");
}

/**
 * The one value printer for shape flags.
 *
 * An enum field prints only a value from its set. `hasRegex` prints only when it
 * is true. Any other field prints only a finite, non-negative number. A string
 * that is not in a set never becomes text.
 */
function printShapeValue(field: string, value: unknown): string | undefined {
  const allowed = SHAPE_ENUM_FIELDS[field];
  if (allowed) {
    return typeof value === "string" && allowed.includes(value) ? value : undefined;
  }
  if (field === "hasRegex") return value === true ? "true" : undefined;
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return String(Math.min(Math.round(value), 7 * 24 * 60 * 60 * 1000));
  }
  return undefined;
}

function safeTool(value: unknown): string {
  return typeof value === "string" && TRACE_TOOL_NAMES.includes(value) ? value : "other";
}

function label(kind: unknown): string {
  const known = FRICTION_KINDS.find((candidate) => candidate === kind);
  return known ? FRICTION_LABELS[known] : "unknown signal";
}

function count(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return "0";
  return String(Math.min(Math.round(value), 1_000_000));
}

function duration(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0;
  return Math.min(Math.round(value), 24 * 60 * 60 * 1000);
}

function timestamp(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "unknown";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "unknown" : date.toISOString();
}

/** A version or platform string, or "unknown" for anything that is not one. */
function scalar(value: unknown, max = 64): string {
  if (typeof value !== "string") return "unknown";
  const text = value.slice(0, max);
  return /^[A-Za-z0-9 ._+~()-]+$/.test(text) ? text : "unknown";
}
