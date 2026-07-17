#!/usr/bin/env node
/**
 * Syncs the Crowdsplit OpenAPI spec into the payments SDK.
 *
 * Bundles the multi-file spec from a crowdsplit checkout (at a release tag),
 * snapshots it into packages/payments/openapi/, regenerates the internal
 * generated-types layer, and prepares changeset + PR-body material. All writes
 * are deterministic (no timestamps) so re-runs for the same tag are
 * byte-identical.
 *
 * Usage:
 *   node scripts/sync-crowdsplit.mjs --crowdsplit-dir <path> --tag vX.Y.Z [--sha <sha>] [--skip-diff]
 *
 * Requires Node >= 20 (openapi-typescript engine floor). No runtime deps:
 * shells out to `npx @redocly/cli` (version taken from the crowdsplit checkout),
 * `pnpm exec openapi-typescript` (pinned in packages/payments), and optionally
 * `oasdiff` when present on PATH.
 *
 * Run from the SDK repo root. Used by .github/workflows/crowdsplit-sync.yml and
 * runnable locally for dry-runs/seeding.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const REPO_ROOT = process.cwd();
const PAYMENTS_DIR = join(REPO_ROOT, "packages", "payments");
const SNAPSHOT_PATH = join(PAYMENTS_DIR, "openapi", "openapi.bundled.yaml");
const META_PATH = join(PAYMENTS_DIR, "openapi", ".sync-meta.json");
const GENERATED_TYPES_RELATIVE = join("src", "generated", "api.ts");
const TAG_PATTERN = /^v\d+\.\d+\.\d+$/;
const MAX_CHANGELOG_IN_BODY = 50_000;

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

// 64 MB stdout budget: oasdiff changelogs for large releases can exceed the
// spawnSync default of 1 MB, which would surface as a spurious ENOBUFS error.
const MAX_SPAWN_BUFFER = 64 * 1024 * 1024;

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: MAX_SPAWN_BUFFER, ...options });
  if (result.error) {
    throw new Error(`${command} failed to start: ${result.error.message}`);
  }
  return result;
}

function runOrFail(command, args, options = {}) {
  const result = run(command, args, { stdio: ["ignore", "inherit", "inherit"], ...options });
  if (result.status !== 0) {
    fail(`${command} ${args.join(" ")} exited with status ${result.status}`);
  }
  return result;
}

function sha256(content) {
  return createHash("sha256").update(content).digest("hex");
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function emitOutput(name, value) {
  console.log(`output: ${name}=${value}`);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
  }
}

/** Extracts "METHOD /path" operation ids from a bundled OpenAPI JSON document. */
function listEndpoints(spec) {
  const methods = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];
  const endpoints = [];
  for (const [path, item] of Object.entries(spec.paths ?? {})) {
    for (const method of methods) {
      if (item && typeof item === "object" && method in item) {
        endpoints.push(`${method.toUpperCase()} ${path}`);
      }
    }
  }
  return endpoints.sort();
}

function parseCliArgs() {
  try {
    return parseArgs({
      options: {
        "crowdsplit-dir": { type: "string" },
        tag: { type: "string" },
        sha: { type: "string" },
        "skip-diff": { type: "boolean", default: false },
      },
    });
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

function main() {
  const { values } = parseCliArgs();

  const crowdsplitDir = values["crowdsplit-dir"] && resolve(values["crowdsplit-dir"]);
  const tag = values.tag;
  if (!crowdsplitDir || !tag) {
    fail("usage: node scripts/sync-crowdsplit.mjs --crowdsplit-dir <path> --tag vX.Y.Z [--sha <sha>] [--skip-diff]");
  }
  if (!TAG_PATTERN.test(tag)) {
    fail(`tag "${tag}" does not match stable release pattern vX.Y.Z`);
  }
  const specEntry = join(crowdsplitDir, "openapi", "openapi.yaml");
  if (!existsSync(specEntry)) {
    fail(`crowdsplit spec not found at ${specEntry}`);
  }
  if (!existsSync(join(PAYMENTS_DIR, "package.json"))) {
    fail("run this script from the SDK repo root");
  }

  // Bundler version tracks whatever the spec authors declare.
  const crowdsplitPkg = readJson(join(crowdsplitDir, "package.json"));
  const redoclyVersion = (crowdsplitPkg.devDependencies?.["@redocly/cli"] ?? "latest").replace(/^[\^~]/, "");
  const paymentsPkg = readJson(join(PAYMENTS_DIR, "package.json"));
  const openapiTsVersion = paymentsPkg.devDependencies?.["openapi-typescript"];
  if (!openapiTsVersion) {
    fail("openapi-typescript must be a devDependency of @oaknetwork/payments-sdk");
  }

  const workDir = join(process.env.RUNNER_TEMP ?? tmpdir(), `crowdsplit-sync-${tag}`);
  mkdirSync(workDir, { recursive: true });
  const newYamlPath = join(workDir, "openapi.bundled.yaml");
  const newJsonPath = join(workDir, "openapi.bundled.json");

  console.log(`Bundling spec with @redocly/cli@${redoclyVersion} ...`);
  runOrFail("npx", ["-y", `@redocly/cli@${redoclyVersion}`, "bundle", "openapi/openapi.yaml", "-o", newYamlPath], {
    cwd: crowdsplitDir,
  });
  runOrFail(
    "npx",
    ["-y", `@redocly/cli@${redoclyVersion}`, "bundle", "openapi/openapi.yaml", "--ext", "json", "-o", newJsonPath],
    { cwd: crowdsplitDir },
  );

  const newYaml = readFileSync(newYamlPath, "utf8");
  const newSpecSha = sha256(newYaml);
  const previousYaml = existsSync(SNAPSHOT_PATH) ? readFileSync(SNAPSHOT_PATH, "utf8") : null;
  const previousMeta = existsSync(META_PATH) ? readJson(META_PATH) : null;

  if (previousYaml !== null && sha256(previousYaml) === newSpecSha) {
    console.log(`Spec content is unchanged since ${previousMeta?.tag ?? "the last sync"}, nothing to do.`);
    emitOutput("changed", "false");
    return;
  }

  // Endpoint-level diff, computed natively from the bundled JSON documents.
  const newEndpoints = listEndpoints(readJson(newJsonPath));
  const previousEndpoints = previousMeta?.endpoints ?? [];
  const addedEndpoints = newEndpoints.filter((e) => !previousEndpoints.includes(e));
  const removedEndpoints = previousEndpoints.filter((e) => !newEndpoints.includes(e));

  // Detailed changelog + breaking verdict via oasdiff, when available.
  let changelogText = "";
  let oasdiffBreaking = null;
  const previousYamlPath = join(workDir, "previous.yaml");
  if (!values["skip-diff"] && previousYaml !== null) {
    writeFileSync(previousYamlPath, previousYaml, "utf8");
    // Probe directly with spawnSync: an absent binary sets result.error
    // (ENOENT), which must mean "skip the diff", not "crash the sync".
    const probe = spawnSync("oasdiff", ["--version"], { encoding: "utf8" });
    if (!probe.error && probe.status === 0) {
      const changelog = run("oasdiff", ["changelog", previousYamlPath, newYamlPath], { stdio: "pipe" });
      changelogText = changelog.status === 0 ? changelog.stdout.trim() : "";
      if (changelog.status !== 0) {
        console.warn("oasdiff changelog failed; the PR body will link the compare view instead.");
      }
      const breaking = run("oasdiff", ["breaking", "--fail-on", "WARN", previousYamlPath, newYamlPath], {
        stdio: "pipe",
      });
      oasdiffBreaking = breaking.status !== 0;
    } else {
      console.warn("oasdiff not found on PATH; skipping detailed changelog.");
    }
  }
  const breaking = oasdiffBreaking === null ? removedEndpoints.length > 0 : oasdiffBreaking;

  // Generate types into the temp dir first. The working tree is only touched
  // once every generation step has succeeded.
  console.log("Generating types with openapi-typescript ...");
  const openapiTsBin = join(PAYMENTS_DIR, "node_modules", ".bin", "openapi-typescript");
  if (!existsSync(openapiTsBin)) {
    fail("openapi-typescript is not installed; run pnpm install first");
  }
  const generatedTypesPath = join(workDir, "api.ts");
  runOrFail(openapiTsBin, [newYamlPath, "-o", generatedTypesPath], { cwd: PAYMENTS_DIR });

  // Write snapshot, metadata, generated types, changeset.
  mkdirSync(join(PAYMENTS_DIR, "openapi"), { recursive: true });
  writeFileSync(SNAPSHOT_PATH, newYaml, "utf8");
  const meta = {
    tag,
    commit: values.sha ?? null,
    previousTag: previousMeta?.tag ?? null,
    specSha256: newSpecSha,
    redoclyVersion,
    openapiTypescriptVersion: openapiTsVersion,
    endpoints: newEndpoints,
  };
  writeFileSync(META_PATH, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
  mkdirSync(join(PAYMENTS_DIR, "src", "generated"), { recursive: true });
  writeFileSync(join(PAYMENTS_DIR, GENERATED_TYPES_RELATIVE), readFileSync(generatedTypesPath, "utf8"), "utf8");

  const changesetPath = join(REPO_ROOT, ".changeset", `crowdsplit-sync-${tag.replace(/\./g, "-")}.md`);
  writeFileSync(
    changesetPath,
    `---\n"@oaknetwork/payments-sdk": patch\n---\n\nSync generated API types and spec snapshot with Crowdsplit ${tag}\n`,
    "utf8",
  );

  // PR body.
  const previousTag = previousMeta?.tag ?? null;
  const compareLink = previousTag
    ? `https://github.com/oak-network/crowdsplit/compare/${previousTag}...${tag}`
    : `https://github.com/oak-network/crowdsplit/releases/tag/${tag}`;
  const commitLine = values.sha
    ? `**Crowdsplit commit:** [\`${values.sha.slice(0, 7)}\`](https://github.com/oak-network/crowdsplit/commit/${values.sha})`
    : "";
  const endpointSection = [
    addedEndpoints.length > 0
      ? `### New endpoints (need service methods + tests)\n\n${addedEndpoints.map((e) => `- [ ] \`${e}\``).join("\n")}`
      : "",
    removedEndpoints.length > 0
      ? `### Removed endpoints (deprecate/remove service methods)\n\n${removedEndpoints.map((e) => `- [ ] \`${e}\``).join("\n")}`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  const truncatedChangelog =
    changelogText.length > MAX_CHANGELOG_IN_BODY
      ? `${changelogText.slice(0, MAX_CHANGELOG_IN_BODY)}\n… (truncated; full changelog in the workflow run artifact)`
      : changelogText;
  const body = [
    `Automated sync of the Crowdsplit OpenAPI contract at **${tag}**.`,
    "",
    commitLine,
    `**Compare:** ${compareLink}`,
    "",
    breaking
      ? "> [!WARNING]\n> This release contains **breaking API changes**. Review the changelog below and escalate the changeset from `patch` if the SDK surface is affected."
      : "",
    "### What this PR contains (all generated)",
    "",
    "- `packages/payments/openapi/openapi.bundled.yaml`: spec snapshot",
    "- `packages/payments/openapi/.sync-meta.json`: sync metadata",
    "- `packages/payments/src/generated/api.ts`: regenerated types (internal, not exported)",
    "- changeset (`patch` by default; reviewer escalates if warranted)",
    "",
    endpointSection,
    changelogText
      ? `<details>\n<summary>API changelog (oasdiff)</summary>\n\n\`\`\`\n${truncatedChangelog}\n\`\`\`\n\n</details>`
      : "_Detailed changelog unavailable; see the compare link above._",
    "",
    "### Reviewer checklist",
    "",
    "- [ ] Generated diff matches the release notes / compare view",
    "- [ ] New endpoints have follow-up issues or service methods planned",
    "- [ ] Changeset bump level is appropriate (`patch` default)",
    "",
    "_Auto-generated by the Crowdsplit API Sync workflow._",
  ]
    .filter((line) => line !== "")
    .join("\n");
  const bodyPath = join(workDir, "pr-body.md");
  writeFileSync(bodyPath, `${body}\n`, "utf8");
  const changelogPath = join(workDir, "api-changelog.txt");
  writeFileSync(changelogPath, `${changelogText}\n`, "utf8");

  emitOutput("changed", "true");
  emitOutput("breaking", String(breaking));
  emitOutput("prev_tag", previousTag ?? "");
  emitOutput("body_path", bodyPath);
  emitOutput("changelog_path", changelogPath);
  console.log(`Done. Snapshot, metadata, generated types, and changeset written for ${tag}.`);
}

main();
