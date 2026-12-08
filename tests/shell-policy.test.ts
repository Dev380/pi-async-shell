// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { applyPipelineStatus, resolveShell, shellArguments, shellPtyArguments, supportsPipefail } from "../src/core/shell-policy.ts";

test("pipefail is applied only to real pipelines on supporting shells", () => {
  assert.equal(supportsPipefail("/bin/bash"), true);
  assert.equal(supportsPipefail("/bin/zsh"), true);
  assert.equal(supportsPipefail("/bin/ksh"), true);
  assert.equal(supportsPipefail("/bin/sh"), false);
  assert.equal(supportsPipefail("/bin/dash"), false);
  assert.equal(supportsPipefail("/bin/ash"), false);
  const bash = resolveShell({ PI_ASYNC_SHELL: "/bin/bash" });
  const sh = resolveShell({ PI_ASYNC_SHELL: "/bin/sh" });

  assert.deepEqual(applyPipelineStatus(bash, "echo plain"), { command: "echo plain" });
  assert.deepEqual(applyPipelineStatus(bash, "echo 'a | b'"), { command: "echo 'a | b'" });
  assert.deepEqual(applyPipelineStatus(bash, 'echo "a | b"'), { command: 'echo "a | b"' });
  assert.deepEqual(applyPipelineStatus(bash, "echo a \\| b"), { command: "echo a \\| b" });
  assert.deepEqual(applyPipelineStatus(bash, "true || false"), { command: "true || false" });
  assert.deepEqual(applyPipelineStatus(bash, "# a | comment\necho done"), {
    command: "# a | comment\necho done",
  });
  assert.deepEqual(applyPipelineStatus(bash, "false | tail -2"), {
    command: "set -o pipefail; false | tail -2",
    exitSource: "pipefail",
  });
  assert.deepEqual(applyPipelineStatus(bash, "grep -r x . | wc -l"), {
    command: "set -o pipefail; grep -r x . | wc -l",
    exitSource: "pipefail",
  });
  assert.deepEqual(applyPipelineStatus(sh, "false | tail -2"), {
    command: "false | tail -2",
    exitSource: "last-command",
  });
});

test("Windows chooses the override, installed Git Bash, then PATH interpreters in dialect order", () => {
  const env = { ProgramFiles: "D:\\Programs", Path: '"C:\\Windows Apps";C:\\Git\\bin' };
  const candidates = ["D:\\Programs\\Git\\bin\\bash.exe", "C:\\Git\\bin\\bash.exe", "C:\\Windows Apps\\pwsh.exe", "C:\\Git\\bin\\powershell.exe", "C:\\Windows Apps\\cmd.exe"];
  const resolve = (available: string[]) => resolveShell(env, "win32", (path) => {
    if (!available.includes(path)) throw new Error("not found");
  });
  for (let i = 0; i < candidates.length; i++) assert.equal(resolve(candidates.slice(i)).shell, candidates[i]);
  assert.equal(resolve([]).shell, "cmd.exe");
  assert.equal(resolveShell({ ...env, PI_ASYNC_SHELL: "custom.exe" }, "win32", assert.fail).shell, "custom.exe");
  assert.equal(applyPipelineStatus(resolve(candidates), "false | true").exitSource, "pipefail");
});

test("fallback interpreters use native arguments and last-command status", () => {
  const command = 'Write-Output "hello" # comment';
  const powershell = resolveShell({ PI_ASYNC_SHELL: "C:\\Windows Apps\\PWSH.EXE" }, "win32");
  assert.equal(powershell.dialect, "powershell");
  assert.deepEqual(applyPipelineStatus(powershell, command), { command, exitSource: "last-command" });
  const [profile, interactive, encoded, script] = shellArguments(powershell.shell, command);
  assert.deepEqual([profile, interactive, encoded], ["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
  assert.equal(Buffer.from(script, "base64").toString("utf16le"), '$LASTEXITCODE = 0\n' + command + '\nexit $LASTEXITCODE');
  assert.deepEqual(shellArguments("cmd.exe", "echo hello"), ["/d", "/s", "/c", '"echo hello"']);
  assert.equal(shellPtyArguments("cmd.exe", "echo hello", "win32"), '/d /s /c "echo hello"');
  assert.deepEqual(shellPtyArguments("cmd.exe", "echo hello", "linux"), ["/d", "/s", "/c", '"echo hello"']);
});
