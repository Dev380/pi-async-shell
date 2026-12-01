import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  appendSpool,
  clearSpool,
  describeMode,
  loadPreferences,
  loadSpool,
  parsePreferences,
  PROMPT_COOLDOWN_MS,
  promptAllowed,
  recordPrompt,
  savePreferences,
  type FeedbackPreferences,
} from "../src/feedback/preferences.ts";
import { tempCwd } from "./helpers.ts";

/**
 * The two files the mechanism keeps, and the rule that stops it from nagging.
 *
 * Every case here is about a boundary: a file that does not exist, a file a
 * person edited by hand, a clock that moved backwards, and the stricter of the
 * two cooldown limits.
 */

const NOW = Date.UTC(2026, 0, 2, 3, 4, 5);

function preferences(overrides: Partial<FeedbackPreferences> = {}): FeedbackPreferences {
  return { version: 1, mode: "prompt", ...overrides };
}

test("a preference file is read back exactly as written", () => {
  const dir = tempCwd("pas-feedback-");
  const path = join(dir, "nested", "preferences.json");
  savePreferences(path, recordPrompt(preferences(), NOW, "session-1"));
  assert.deepEqual(loadPreferences(path), {
    version: 1,
    mode: "prompt",
    lastPromptAt: NOW,
    lastPromptSessionId: "session-1",
  });
});

test("the preference file is private to this user", () => {
  const dir = tempCwd("pas-feedback-");
  const path = join(dir, "private", "preferences.json");
  savePreferences(path, preferences());
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, "private")).mode & 0o777, 0o700);
});

test("a missing, empty or hand-edited preference file reads as undecided", () => {
  const dir = tempCwd("pas-feedback-");
  const path = join(dir, "preferences.json");
  assert.equal(loadPreferences(path), undefined);
  writeFileSync(path, "{ not json");
  assert.equal(loadPreferences(path), undefined);
  writeFileSync(path, JSON.stringify({ version: 2, mode: "prompt" }));
  assert.equal(loadPreferences(path), undefined, "an unknown version is not guessed at");
  writeFileSync(path, JSON.stringify({ version: 1, mode: "sometimes" }));
  assert.equal(loadPreferences(path), undefined);
  writeFileSync(path, "[]");
  assert.equal(loadPreferences(path), undefined);
});

test("a known mode with unknown extra fields keeps the fields it knows", () => {
  assert.deepEqual(parsePreferences({ version: 1, mode: "manual", future: true }), {
    version: 1,
    mode: "manual",
  });
  assert.deepEqual(parsePreferences({ version: 1, mode: "off", lastPromptAt: "soon" }), {
    version: 1,
    mode: "off",
  });
});

test("only a prompt policy can prompt", () => {
  assert.equal(promptAllowed(preferences(), "session-1", NOW), true);
  assert.equal(promptAllowed(preferences({ mode: "manual" }), "session-1", NOW), false);
  assert.equal(promptAllowed(preferences({ mode: "off" }), "session-1", NOW), false);
});

test("the same session is never prompted twice, whatever the clock says", () => {
  const recorded = recordPrompt(preferences(), NOW, "session-1");
  assert.equal(promptAllowed(recorded, "session-1", NOW + PROMPT_COOLDOWN_MS * 2), false);
});

test("a different session waits out the 24 hour window", () => {
  const recorded = recordPrompt(preferences(), NOW, "session-1");
  assert.equal(promptAllowed(recorded, "session-2", NOW + 60 * 60 * 1000), false);
  assert.equal(promptAllowed(recorded, "session-2", NOW + PROMPT_COOLDOWN_MS), true);
});

test("a clock that moved backwards fails toward silence", () => {
  const recorded = recordPrompt(preferences(), NOW, "session-1");
  assert.equal(promptAllowed(recorded, "session-2", NOW - 1000), false);
});

test("recording a prompt keeps the policy and the person's earlier answer", () => {
  const recorded = recordPrompt(preferences({ mode: "prompt" }), NOW, "session-1");
  assert.equal(recorded.mode, "prompt");
  assert.equal(recorded.lastPromptAt, NOW);
  assert.equal(recorded.lastPromptSessionId, "session-1");
});

test("a mode reads back as the sentence a command shows", () => {
  assert.match(describeMode("prompt"), /prompt after a turn/);
  assert.match(describeMode("manual"), /async-shell-feedback/);
  assert.equal(describeMode("off"), "disabled");
});

test("the spool keeps the newest entries and forgets the oldest", () => {
  const dir = tempCwd("pas-feedback-");
  const path = join(dir, "pending-feedback.json");
  for (let index = 0; index < 5; index += 1) {
    appendSpool(
      path,
      { recordedAt: NOW + index, signals: [], trace: [] },
      2,
    );
  }
  const entries = loadSpool(path);
  assert.equal(entries.length, 2);
  assert.equal(entries[0]?.recordedAt, NOW + 3);
  assert.equal(entries[1]?.recordedAt, NOW + 4);
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

test("appending restores private permissions on a pre-existing spool", () => {
  const dir = tempCwd("pas-feedback-");
  const path = join(dir, "pending-feedback.json");
  writeFileSync(path, JSON.stringify({ version: 1, traces: [] }), { mode: 0o644 });
  chmodSync(path, 0o644);
  appendSpool(path, { recordedAt: NOW, signals: [], trace: [] });
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

test("a malformed spool entry is dropped, not repaired", () => {
  const dir = tempCwd("pas-feedback-");
  const path = join(dir, "pending-feedback.json");
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      traces: [
        { recordedAt: NOW, signals: [], trace: [] },
        { recordedAt: NOW, signals: "no", trace: [] },
        { recordedAt: "soon", signals: [], trace: [] },
        null,
      ],
    }),
  );
  const entries = loadSpool(path);
  assert.equal(entries.length, 2);
  assert.equal(entries[1]?.recordedAt, 0, "an unreadable timestamp becomes zero, not NaN");
  writeFileSync(path, "{ not json");
  assert.deepEqual(loadSpool(path), []);
});

test("clearing the spool is idempotent", () => {
  const dir = tempCwd("pas-feedback-");
  const path = join(dir, "pending-feedback.json");
  appendSpool(path, { recordedAt: NOW, signals: [], trace: [] });
  clearSpool(path);
  assert.deepEqual(loadSpool(path), []);
  clearSpool(path);
  assert.deepEqual(loadSpool(path), []);
});

test("a preference file that cannot be written raises where the caller can report it", () => {
  const dir = tempCwd("pas-feedback-");
  const path = join(dir, "file-not-a-directory");
  writeFileSync(path, "x");
  // The parent is a file, so the temporary write fails; the policy turns this
  // into a warning instead of letting it escape a lifecycle hook.
  assert.throws(() => savePreferences(join(path, "preferences.json"), preferences()));
});

test("the saved file is valid JSON with a trailing newline", () => {
  const dir = tempCwd("pas-feedback-");
  const path = join(dir, "preferences.json");
  savePreferences(path, preferences());
  const raw = readFileSync(path, "utf8");
  assert.ok(raw.endsWith("\n"));
  assert.equal(JSON.parse(raw).mode, "prompt");
});

test("a directory the test made writable again still round-trips", () => {
  const dir = tempCwd("pas-feedback-");
  const privateDir = join(dir, "nested");
  mkdirSync(privateDir, { mode: 0o755 });
  chmodSync(privateDir, 0o755);
  const path = join(privateDir, "preferences.json");
  savePreferences(path, preferences({ mode: "manual" }));
  assert.equal(statSync(privateDir).mode & 0o777, 0o700, "an existing directory is repaired");
  assert.equal(loadPreferences(path)?.mode, "manual");
});
