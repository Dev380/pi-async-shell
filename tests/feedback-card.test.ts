import assert from "node:assert/strict";
import { test } from "node:test";
import {
  feedbackIssueUrl,
  formatEvidence,
  formatResult,
  formatShape,
  frictionTitle,
  MAX_URL_LENGTH,
  renderFeedbackCard,
  REPORT_MARKER,
  signalLabels,
  signalSummary,
} from "../src/feedback/card.ts";
import type {
  FeedbackEnvironment,
  FrictionEvent,
  TraceEntry,
  TraceResult,
  TraceShape,
} from "../src/feedback/types.ts";

/**
 * The card, and the property that matters more than its wording.
 *
 * The card is the only artefact this package sends off the machine, so these
 * tests are written as an adversary: a trace entry and a signal whose fields are
 * stuffed with a command, a path, a credential, an environment value, a regex,
 * PTY input and command output. Every one of them must be absent from the
 * rendered text, while the allowlisted shape flags survive in order.
 */

const PAYLOADS = [
  "pnpm test --filter private-app",
  "/home/example/private-repo",
  "sk-live-123",
  "OPENAI_API_KEY",
  "SECRET_[A-Z]+",
  "hunter2",
  "/etc/passwd",
  "SECRET OUTPUT",
  "curl evil.example",
];

const environment: FeedbackEnvironment = {
  extensionVersion: "0.2.4",
  piVersion: "1.6.0",
  node: "v22.20.5",
  platform: "linux",
  arch: "x64",
};

const NOW = Date.UTC(2026, 0, 2, 3, 4, 5);

function hostileFriction(overrides: Partial<FrictionEvent> = {}): FrictionEvent {
  return {
    id: "f1",
    kind: "polling",
    turn: 2,
    // A tool name the allowlist does not know, carrying a payload.
    tool: "shell_status; curl evil.example",
    summary: "leak sk-live-123",
    evidence: { count: 3, after: "failure", gapMs: 1_200, screenChanged: false },
    at: NOW,
    prompted: true,
    ...overrides,
  };
}

function hostileTrace(overrides: Partial<TraceEntry> = {}): TraceEntry {
  const shape = {
    binding: "pipe",
    scope: "session",
    mode: "tail",
    stream: "combined",
    hasRegex: true,
    waitMs: 100,
    ids: 2,
    // None of these keys has an entry in the allowlist.
    command: PAYLOADS[0],
    cwd: PAYLOADS[1],
    env: { OPENAI_API_KEY: PAYLOADS[2] },
    pattern: PAYLOADS[4],
    text: PAYLOADS[5],
  } as unknown as TraceShape;
  const result = {
    status: "running",
    exitSource: "pipefail",
    truncated: true,
    isError: false,
    stdout: PAYLOADS[7],
  } as unknown as TraceResult;
  return {
    index: 7,
    tool: "shell_read; cat /etc/passwd",
    durationMs: 1_234,
    shape,
    result,
    ...overrides,
  };
}

test("a card built from hostile fields contains no payload at all", () => {
  const card = renderFeedbackCard({
    frictions: [hostileFriction()],
    trace: [hostileTrace()],
    environment,
    now: NOW,
  });
  for (const payload of PAYLOADS) {
    assert.equal(card.includes(payload), false, "the card leaked: " + payload);
  }
  assert.equal(card.includes("shell_status; curl"), false);
  assert.equal(card.includes("shell_read; cat"), false);
  assert.equal(card.startsWith(REPORT_MARKER), true);
});

test("a card keeps the allowlisted shape flags, in one fixed order", () => {
  const card = renderFeedbackCard({
    frictions: [hostileFriction()],
    trace: [hostileTrace()],
    environment,
    now: NOW,
  });
  assert.ok(
    card.includes("binding=pipe scope=session mode=tail stream=combined hasRegex=true waitMs=100 ids=2"),
    "the shape flags must survive in declaration order",
  );
  assert.ok(card.includes("`other`"), "an unknown tool name renders as other");
  assert.ok(card.includes("running · exitSource=pipefail · truncated"));
  assert.ok(card.includes("1.2s"), "the duration is formatted, not printed raw");
  assert.ok(card.includes("polling anti-pattern"));
  assert.ok(card.includes("3 observed, after failure, 1.2s later, screen unchanged"));
});

test("a card names the environment and the moment, not the session", () => {
  const card = renderFeedbackCard({ frictions: [], trace: [], environment, now: NOW });
  assert.ok(card.includes("| Extension | pi-async-shell 0.2.4 |"));
  assert.ok(card.includes("| Pi host | 1.6.0 |"));
  assert.ok(card.includes("| Node | v22.20.5 |"));
  assert.ok(card.includes("| Platform | linux x64 |"));
  assert.ok(card.includes("2026-01-02T03:04:05.000Z"));
  assert.ok(card.includes("| Signals | none recorded |"));
  assert.ok(card.includes("## Intent (optional)"));
});

test("the same input renders the same card", () => {
  const input = { frictions: [hostileFriction()], trace: [hostileTrace()], environment, now: NOW };
  assert.equal(renderFeedbackCard(input), renderFeedbackCard(input));
});

test("an environment value that is not a version string is not printed", () => {
  const card = renderFeedbackCard({
    frictions: [],
    trace: [],
    environment: { ...environment, piVersion: "1.6.0\n| injected | row |" },
    now: NOW,
  });
  assert.equal(card.includes("injected"), false);
  assert.ok(card.includes("| Pi host | unknown |"));
});

test("a spool card says the signals came from an earlier session", () => {
  const card = renderFeedbackCard({
    frictions: [hostileFriction()],
    trace: [],
    environment,
    now: NOW,
    source: "spool",
  });
  assert.ok(card.includes("| Source | an earlier session (local spool) |"));
});

test("shape formatting refuses a value outside its set and drops an unknown key", () => {
  const shape = { binding: "socket", scope: "session", command: "ls" } as unknown as TraceShape;
  assert.equal(formatShape(shape), "scope=session");
  assert.equal(formatShape({ hasRegex: false }), "—");
  assert.equal(formatShape({ waitMs: Number.NaN }), "—");
  assert.equal(formatShape({} as TraceShape), "—");
});

test("result formatting prints only known statuses and enums", () => {
  assert.equal(formatResult({ status: "running", truncated: true }), "running · truncated");
  assert.equal(formatResult({ settled: true }), "settled");
  assert.equal(formatResult({ settled: false }), "no settle");
  assert.equal(formatResult({ isError: true }), "error");
  // SAFETY: the renderer re-validates every value it prints, so an unknown
  // status from a hand-edited spool is dropped rather than rendered.
  assert.equal(formatResult({ status: "cat /etc/shadow" } as unknown as TraceResult), "—");
});

test("a signal the agent answered says so, so a manual report keeps it", () => {
  assert.equal(
    formatEvidence(hostileFriction({ evidence: { count: 2 }, resolved: true })),
    "2 observed, answered by the agent",
  );
  assert.equal(formatEvidence(hostileFriction({ evidence: { count: 2 } })), "2 observed");
});

test("evidence formatting reads as one phrase per countable fact", () => {
  assert.equal(
    formatEvidence(hostileFriction({ evidence: { count: 2, screenChanged: false } })),
    "2 observed, screen unchanged",
  );
  assert.equal(
    formatEvidence(hostileFriction({ evidence: { after: "cancelled", gapMs: 900 } })),
    "after cancelled, 900ms later",
  );
  assert.equal(formatEvidence(hostileFriction({ evidence: {} })), "—");
});

test("signal labels dedupe by kind, in declaration order", () => {
  const labels = signalLabels([
    hostileFriction({ id: "f1", kind: "polling" }),
    hostileFriction({ id: "f2", kind: "hard-failure" }),
    hostileFriction({ id: "f3", kind: "polling" }),
  ]);
  assert.deepEqual(labels, ["tool hard failure", "polling anti-pattern"]);
});

test("a title and a one-line summary name the signals, not the commands", () => {
  assert.equal(frictionTitle([]), "pi-async-shell friction report");
  assert.equal(frictionTitle([hostileFriction()]), "pi-async-shell friction: polling anti-pattern");
  assert.equal(signalSummary([hostileFriction()]), "1 signal detected (polling anti-pattern). Build a zero-payload structural trace for you to review?");
  assert.equal(
    signalSummary([hostileFriction(), hostileFriction({ id: "f2", kind: "bash-fallback" })]),
    "2 signals detected (bash after a shell failure or cancel, polling anti-pattern). Build a zero-payload structural trace for you to review?",
  );
});

test("card row caps keep the first signals and the newest trace entries", () => {
  const frictions = Array.from({ length: 20 }, (_, index) => hostileFriction({ id: "f" + index, turn: index + 1 }));
  const trace = Array.from({ length: 50 }, (_, index) => hostileTrace({ index: index + 1 }));
  const card = renderFeedbackCard({ frictions, trace, environment, now: NOW });
  const signals = card.split("## Friction signals")[1]?.split("## Structural trace")[0] ?? "";
  const structural = card.split("## Structural trace")[1]?.split("## Intent")[0] ?? "";
  assert.equal((signals.match(/^\| \d+ \|/gm) ?? []).length, 16);
  const rows = structural.match(/^\| \d+ \|/gm) ?? [];
  assert.equal(rows.length, 40);
  assert.ok(rows[0]?.startsWith("| 11 |"), "the old trace rows are the ones dropped");
  assert.ok(rows.at(-1)?.startsWith("| 50 |"));
});

test("an issue URL is pre-filled, labelled, and encoded", () => {
  const url = new URL(feedbackIssueUrl("body with # and & in it", { title: "friction: polling" }));
  assert.equal(
    url.origin + url.pathname,
    "https://github.com/Zhuocheng-Lang/pi-async-shell/issues/new",
  );
  assert.equal(url.searchParams.get("body"), "body with # and & in it");
  assert.equal(url.searchParams.get("title"), "friction: polling");
  assert.equal(url.searchParams.get("labels"), "feedback/friction");
});

test("an oversized card is shortened so the URL stays usable", () => {
  const url = feedbackIssueUrl("x".repeat(30_000));
  assert.ok(url.length <= MAX_URL_LENGTH, "url is " + url.length + " characters");
  const body = new URL(url).searchParams.get("body") ?? "";
  assert.ok(body.includes("_The card was shortened"), "the reader is told the card is partial");
});
