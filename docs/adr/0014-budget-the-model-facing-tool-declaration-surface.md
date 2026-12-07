# 0014. Budget the model-facing tool declaration surface

- **Status:** Accepted
- **Applies to:** all versions
- **Supersedes:** none
- **Design:** `docs/design/03-execution-model-and-primitives.md` §3; `docs/design/06-skill-boundaries.md` §1
- **RFC:** `docs/rfcs/0003-context-budget-for-tool-declarations.md`

## Context

The seven direct tools carried about 10,444 characters of provider declarations,
guidelines and snippet on every request. Under `codemode.mode: "only"`, their
catalogue sections carried 13,904 characters. Pi's default 3,000-token inline
budget therefore omitted `shell_start`.

The cost came from prose, not from the result schemas. `outputSchema` is absent
from provider declarations in the default configuration, and every result schema
is a public `structuredContent` contract. Removing fields would break callers
without reducing the default provider surface.

The package also advertised its contributor-only skill in every session. That
routing entry cost 449 characters before the maintainer workflow was ever used.

## Options

| Option | What it costs | Why it was not taken |
|---|---|---|
| Leave the declarations unchanged | About 2,600 tokens per turn, with `shell_start` missing from the default codemode catalogue. | The surface grows with each clarification, and the old 8,000-character test did not enforce a useful budget. |
| Shorten call prose, retain routing rules, and measure the result | Two workflow rules move behind skill loading, and the budgets require maintenance. | **Taken.** It reduces every configuration without changing execution or result contracts. |
| Trim `outputSchema` | A broken or narrowed `structuredContent` contract, with no default-mode saving. | The result type is charged only in the codemode catalogue and must remain intact. |
| Move quiet tools to `exposure: "codemode"` | Larger TypeScript declarations and no access when codemode is off. | It moves cost rather than reducing it. |
| Activate quiet tools with `defaultActive: false` and a loader | A tool call, activation state, and a prompt-cache miss on hosts without mid-conversation system messages. | The recurring saving does not justify the cache and lifecycle cost for seven tools. |
| Defer quiet tools by default | The tools are unreachable when `tool_search` is inactive. | A host option that is off by default cannot gate the default execution surface. |
| Move the maintainer skill outside the published tree | The same prompt saving, but no single discoverable owner in an installed package. | Frontmatter hides automatic invocation while `/skill:async-shell-maintainer` keeps the entry point. |

## Decision

Parameter descriptions state the value's effect, default and observable clamp.
Six routing guidelines over five tools retain the decisions needed before a
caller loads `skills/async-shell/SKILL.md`. The two `shell_await` routing rules
share one bullet so the set holds six bullets without dropping either rule.
Only `shell_start` carries a prompt snippet.

The maintainer skill sets `disable-model-invocation: true`. The daily skill does
not. The maintainer file stays published and explicitly invocable.

No tool, parameter, default, execution behavior or result field changes. Tool
registration order and every output field set are test-pinned.

`pnpm surface` reports the current definitions and Pi's own codemode catalogue
selection. `pnpm surface:check` and `tests/prompt-surface.test.ts` enforce these
ceilings:

| Surface | Ceiling |
|---|---:|
| Default provider declarations, guidelines and snippet | 8,300 characters |
| Codemode `mode: "only"` sections | 11,800 characters |
| Model-facing prose | 4,700 characters |
| Schema descriptions on any one tool | 1,300 characters |
| E2E model-facing text | 5,000 characters |
| Guidelines | 6 bullets over 5 tools, 620 characters |
| Automatically visible package skill entries | 440 characters |
| Catalogue at `inlineBudget: 3000` | All seven tools listed |

Optional deferral remains unshipped. It needs usage-frequency evidence and does
not belong to this no-behavior-change decision.

## Consequences

- **The `cwd` and post-send `ptyView` rules live in the consumer skill alone.**
  A session that never loads the skill no longer sees them in system rules.
- **Every wording edit has a failing budget.** A contributor must move detail
  to the owning skill or spend the existing headroom rather than grow prose
  without measurement.
- **Codemode users still pay about 2,900 tokens for the seven sections.** The
  change stops silent truncation; it does not make repeated handle types cheap.
- **The catalogue report depends on a Pi internal.** An unreachable renderer
  makes `pnpm surface` print `unavailable` with the Pi version, while
  `surface:check` and the unit test fail closed: the all-seven-tools target
  would otherwise be unmeasured. `PI_SURFACE_ALLOW_UNAVAILABLE=1` reports the
  remaining columns instead. No renderer is reproduced locally.
- **Maintainer routing is less visible.** Contributors use the explicit slash
  command documented in `CONTRIBUTING.md`.

## Evidence

- The implementation measures 8,259 default-mode characters, 11,750 codemode
  section characters, 4,667 prose characters and 597 guideline characters.
  The largest per-tool schema description surface is 1,059 characters.
- The review of this change restored three facts the diet had flattened: the
  `pty` interrupt in `shell_cancel.ladder`, the two-flag gate in
  `shell_start.scope`, and "in place" in the `shell_cancel` guideline. Two
  redundant phrases paid for those characters, so the ceilings did not move.
  `shell_send`'s replay-key scope moved to `skills/async-shell/SKILL.md`.
- Pi 1.6.0 lists all seven tools at `inlineBudget: 3000`. The visible package
  skill entries measure 428 characters and contain only `async-shell`.
- `tests/prompt-surface.test.ts` holds the ceilings, visible skill entries,
  registration order, parameter sets, result field sets and the
  guideline/skill non-duplication rule.
- `tests/extension-e2e.test.ts` holds the 5,000-character total and 1,300-
  character per-tool schema ceilings through a real Pi session.
- `tests/skill-boundaries.test.ts` pins the two different invocation policies.
