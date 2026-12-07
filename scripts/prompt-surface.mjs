// @ts-check
/**
 * Measure the model-facing surface of the seven registered shell tools.
 *
 * The declaration and prose columns come from the definitions themselves. The
 * catalogue column uses Pi's renderer when its internal module is reachable;
 * an unavailable renderer never hides the other measurements.
 *
 * Usage: node scripts/prompt-surface.mjs [--check] [--budget 3000]
 */

import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  VERSION as PI_VERSION,
  formatSkillsForPrompt,
  loadSkillsFromDir,
} from "@earendil-works/pi-coding-agent";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export const LIMITS = Object.freeze({
  defaultTotal: 8_300,
  codemodeTotal: 11_800,
  prose: 4_700,
  schemaDescriptions: 1_300,
  guidelines: 620,
  modelFacingText: 5_000,
  visibleSkillEntries: 440,
});

export const TOOL_ORDER = Object.freeze([
  "shell_start",
  "shell_await",
  "shell_read",
  "shell_promote",
  "shell_send",
  "shell_cancel",
  "shell_status",
]);

/**
 * @typedef {Object} ShellToolDefinition
 * @property {string} name
 * @property {string} description
 * @property {Record<string, any>} parameters
 * @property {Record<string, any>} [outputSchema]
 * @property {string} [promptSnippet]
 * @property {string[]} [promptGuidelines]
 */

/** Register the extension against a stub API, without creating a Pi session. */
export async function captureToolDefinitions() {
  const { default: piAsyncShell } = await import("../src/extension.ts");
  /** @type {ShellToolDefinition[]} */
  const definitions = [];
  const previousShell = process.env.PI_ASYNC_SHELL;
  process.env.PI_ASYNC_SHELL = "/bin/sh";
  try {
    piAsyncShell(/** @type {any} */ ({
      on() {},
      registerTool(/** @type {ShellToolDefinition} */ definition) {
        definitions.push(definition);
      },
      registerCommand() {},
      sendMessage() {},
    }));
  } finally {
    if (previousShell === undefined) delete process.env.PI_ASYNC_SHELL;
    else process.env.PI_ASYNC_SHELL = previousShell;
  }
  return definitions;
}

/**
 * Collect every description in a JSON schema, including nested variants.
 *
 * @param {unknown} schema
 * @returns {string[]}
 */
export function schemaDescriptions(schema) {
  /** @type {string[]} */
  const descriptions = [];
  const visit = (/** @type {unknown} */ value) => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!value || typeof value !== "object") return;
    const record = /** @type {Record<string, unknown>} */ (value);
    if (typeof record.description === "string") descriptions.push(record.description);
    Object.values(record).forEach(visit);
  };
  visit(schema);
  return descriptions;
}

/**
 * Measure provider declarations and all prose on the same walk as the E2E test.
 *
 * @param {ShellToolDefinition[]} definitions
 */
export function measureDefinitions(definitions) {
  const rows = definitions.map((definition) => {
    const guidelinesText = (definition.promptGuidelines ?? []).join("\n");
    const descriptions = schemaDescriptions(definition.parameters);
    const schemaDescriptionChars = descriptions.reduce((total, text) => total + text.length, 0);
    const modelFacingParts = [
      definition.description,
      ...(definition.promptGuidelines ?? []),
      ...descriptions,
    ];
    return {
      name: definition.name,
      declaration: JSON.stringify({
        name: definition.name,
        description: definition.description,
        parameters: definition.parameters,
      }).length,
      schemaDescriptions: schemaDescriptionChars,
      guidelines: guidelinesText.length,
      guidelineCount: definition.promptGuidelines?.length ?? 0,
      snippet: definition.promptSnippet?.length ?? 0,
      prose:
        definition.description.length +
        schemaDescriptionChars +
        guidelinesText.length +
        (definition.promptSnippet?.length ?? 0),
      modelFacingText: modelFacingParts.join("\n").length,
    };
  });
  const sum = (/** @type {keyof (typeof rows)[number]} */ key) =>
    rows.reduce((total, row) => total + Number(row[key]), 0);
  const guidelineCount = sum("guidelineCount");
  return {
    rows,
    defaultTotal: sum("declaration") + sum("guidelines") + sum("snippet"),
    prose: sum("prose"),
    guidelines: sum("guidelines"),
    guidelineCount,
    guidelineTools: rows.filter((row) => row.guidelineCount > 0).length,
    modelFacingText:
      sum("modelFacingText") + Math.max(0, definitions.length - 1),
    maxSchemaDescriptions: Math.max(...rows.map((row) => row.schemaDescriptions)),
  };
}

/** Load Pi's own catalogue renderer, including hosts that ship only bundles. */
export async function loadCatalogueRenderer() {
  /** @type {string[]} */
  const attempted = [];
  try {
    const entry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
    const packageRoot = dirname(dirname(entry));
    const direct = join(packageRoot, "dist", "extensions", "codemode", "tool.js");
    const candidates = [direct];
    const chunks = join(packageRoot, "dist", "bundle", "chunks");
    try {
      for (const name of readdirSync(chunks)) {
        if (!name.endsWith(".js")) continue;
        const path = join(chunks, name);
        const source = readFileSync(path, "utf8");
        if (
          source.includes("createCodemodeToolDefinition") &&
          source.includes("prepareCodemodeLoadout")
        ) {
          candidates.push(path);
        }
      }
    } catch {
      // An unbundled host has no chunk directory.
    }

    for (const candidate of candidates) {
      attempted.push(candidate);
      try {
        const module = await import(pathToFileURL(candidate).href);
        if (typeof module.createCodemodeToolDefinition === "function") {
          return {
            available: true,
            version: PI_VERSION,
            createCodemodeToolDefinition: module.createCodemodeToolDefinition,
          };
        }
      } catch {
        // Try the next host layout before reporting the column unavailable.
      }
    }
  } catch {
    // The version below still identifies the host package that could not load.
  }
  return {
    available: false,
    version: PI_VERSION,
    error: "Pi's codemode catalogue renderer is not exported in a reachable layout",
    attempted,
  };
}

/**
 * Render individual sections exactly as RFC 0003 Appendix A does, then inspect
 * the cheapest-first selection at the requested token budget.
 *
 * @param {ShellToolDefinition[]} definitions
 * @param {any} renderer
 * @param {number} budget
 */
export function measureCatalogue(definitions, renderer, budget = 3_000) {
  if (!renderer.available) return undefined;
  const base = {
    getExposure: () => "direct",
    getNamespace: () => undefined,
    getPromptGuidelines: (/** @type {string} */ name) =>
      definitions.find((definition) => definition.name === name)?.promptGuidelines ?? [],
  };
  const catalog = (/** @type {ShellToolDefinition[]} */ callable, /** @type {number} */ inlineBudget) =>
    renderer.createCodemodeToolDefinition({
      models: false,
      getMode: () => "only",
      getInlineBudget: () => inlineBudget,
    }).prepareLoadout({ ...base, callable, declared: callable }).descriptions.codemode;
  const empty = catalog([], 1_000_000);
  const rows = definitions.map((definition) => ({
    name: definition.name,
    section: catalog([definition], 1_000_000).length - empty.length,
  }));
  const selected = catalog(definitions, budget);
  const tick = String.fromCharCode(96);
  const listed = definitions
    .map((definition) => definition.name)
    .filter((name) => selected.includes("### " + tick + name + tick));
  return {
    rows,
    total: rows.reduce((sum, row) => sum + row.section, 0),
    listed,
    budget,
  };
}

/** Measure only the skill entries, excluding the host's fixed instructions. */
export function measureSkillSurface() {
  const { skills } = loadSkillsFromDir({ dir: join(ROOT, "skills"), source: "package" });
  const rendered = formatSkillsForPrompt(skills);
  const match = /<available_skills>\n([\s\S]*)\n<\/available_skills>/.exec(rendered);
  return {
    characters: match?.[1].length ?? 0,
    visible: skills.filter((skill) => !skill.disableModelInvocation).map((skill) => skill.name),
  };
}

/** @param {string[]} args */
function readBudget(args) {
  const equals = args.find((arg) => arg.startsWith("--budget="));
  const index = args.indexOf("--budget");
  const raw = equals?.slice("--budget=".length) ?? (index >= 0 ? args[index + 1] : undefined);
  if (raw === undefined) {
    if (equals !== undefined || index >= 0) throw new Error("--budget needs a value");
    return 3_000;
  }
  const budget = Number(raw);
  if (!Number.isFinite(budget) || budget < 0) throw new Error("budget must be a non-negative number");
  return budget;
}

/** @param {number} value @param {number} limit */
function verdict(value, limit) {
  return value + " / " + limit + (value <= limit ? " OK" : " OVER");
}

async function main() {
  const args = process.argv.slice(2);
  const check = args.includes("--check");
  const budget = readBudget(args);
  const definitions = await captureToolDefinitions();
  const metrics = measureDefinitions(definitions);
  const renderer = await loadCatalogueRenderer();
  const catalogue = measureCatalogue(definitions, renderer, budget);
  const skills = measureSkillSurface();

  console.log("Prompt surface in characters (Pi " + PI_VERSION + ")");
  console.log("Tool           Declaration  Schema prose  Guidelines  Snippet  Codemode section");
  for (const row of metrics.rows) {
    const section = catalogue?.rows.find((candidate) => candidate.name === row.name);
    console.log(
      row.name.padEnd(14) +
        String(row.declaration).padStart(11) +
        String(row.schemaDescriptions).padStart(14) +
        String(row.guidelines).padStart(12) +
        String(row.snippet).padStart(9) +
        String(section?.section ?? "unavailable").padStart(18),
    );
  }
  console.log("Default mode:             " + verdict(metrics.defaultTotal, LIMITS.defaultTotal));
  console.log(
    "Codemode mode only:       " +
      (catalogue ? verdict(catalogue.total, LIMITS.codemodeTotal) : "unavailable (Pi " + renderer.version + ")"),
  );
  console.log("Model-facing prose:       " + verdict(metrics.prose, LIMITS.prose));
  console.log("E2E model-facing text:    " + verdict(metrics.modelFacingText, LIMITS.modelFacingText));
  console.log(
    "Max schema prose per tool: " + verdict(metrics.maxSchemaDescriptions, LIMITS.schemaDescriptions),
  );
  console.log(
    "Guidelines:               " +
      metrics.guidelineCount +
      " bullets over " +
      metrics.guidelineTools +
      " tools; " +
      verdict(metrics.guidelines, LIMITS.guidelines),
  );
  console.log(
    "Visible skill entries:    " +
      verdict(skills.characters, LIMITS.visibleSkillEntries) +
      "; visible: " +
      skills.visible.join(", "),
  );
  if (catalogue) {
    console.log(
      "Catalogue at inlineBudget " + budget + ": " +
        catalogue.listed.length + "/" + definitions.length + " listed (" +
        catalogue.listed.join(", ") + ")",
    );
  } else {
    console.log("Catalogue at inlineBudget " + budget + ": unavailable (Pi " + renderer.version + ")");
  }

  if (!check) return;
  /** @type {string[]} */
  const failures = [];
  const cap = (/** @type {string} */ label, /** @type {number} */ value, /** @type {number} */ limit) => {
    if (value > limit) failures.push(label + " is " + value + "; ceiling is " + limit);
  };
  cap("default mode", metrics.defaultTotal, LIMITS.defaultTotal);
  cap("model-facing prose", metrics.prose, LIMITS.prose);
  cap("E2E model-facing text", metrics.modelFacingText, LIMITS.modelFacingText);
  cap("maximum schema prose", metrics.maxSchemaDescriptions, LIMITS.schemaDescriptions);
  cap("guidelines", metrics.guidelines, LIMITS.guidelines);
  cap("visible skill entries", skills.characters, LIMITS.visibleSkillEntries);
  if (metrics.guidelineCount !== 6 || metrics.guidelineTools !== 5) {
    failures.push("expected 6 guidelines over 5 tools");
  }
  if (catalogue) {
    cap("codemode mode only", catalogue.total, LIMITS.codemodeTotal);
    if (budget === 3_000 && catalogue.listed.length !== definitions.length) {
      failures.push("catalogue lists " + catalogue.listed.length + " of " + definitions.length + " tools");
    }
  } else if (process.env.PI_SURFACE_ALLOW_UNAVAILABLE !== "1") {
    // The catalogue target is a stated goal, so an unreadable renderer is a
    // failure rather than a skipped row: otherwise a Pi upgrade can drop a tool
    // from the default catalogue while this gate stays green.
    failures.push(
      "codemode catalogue unavailable in Pi " + renderer.version +
        "; set PI_SURFACE_ALLOW_UNAVAILABLE=1 to report without it",
    );
  }
  if (failures.length > 0) {
    for (const failure of failures) console.error("FAIL: " + failure);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
