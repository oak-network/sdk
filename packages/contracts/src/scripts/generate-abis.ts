/**
 * @file scripts/generate-abis.ts
 * Regenerates `src/contracts/{dir}/abi.ts` modules from an oak-network/contracts
 * release ABI bundle, plus the `abi-manifest.json` used by CI drift checks.
 *
 * Bundle layout (produced by contracts repo `.github/scripts/build-abi-bundle.sh`):
 *   abis/{ContractName}.json   - { contractName, sourcePath, abi }
 *   sources/DataRegistryKeys.sol
 *   metadata.json              - { tag, sha, solcVersion, foundryVersion,
 *                                  contracts[], deployableContracts[] }
 *
 * CLI entry: src/scripts/cli.ts (pnpm abis:generate). This module is standalone
 * dev tooling - not imported by SDK source.
 */

import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { abiSha256, canonicalizeAbi, type AbiItem } from "./abi-canonical";
import { CONTRACT_MAP, KNOWN_UNMAPPED, type ContractMapEntry } from "./contract-map";
import { checkRegistryKeys, type RegistryDrift } from "./check-registry-keys";

/** `metadata.json` shape inside a release ABI bundle. */
export interface BundleMetadata {
  tag: string;
  sha: string;
  solcVersion: string;
  foundryVersion: string;
  /** All src/ contracts whose ABIs are included in the bundle. */
  contracts: string[];
  /** Subset with deployable bytecode - used for new-contract detection. */
  deployableContracts: string[];
}

/** One `abis/{ContractName}.json` file inside a release ABI bundle. */
interface BundleAbiFile {
  contractName: string;
  sourcePath: string;
  abi: AbiItem[];
}

/** How one mapped contract's generated module changed relative to the working tree. */
export interface ContractChange {
  contractName: string;
  dir: string;
  kind: "unchanged" | "updated" | "created";
}

/** Outcome of a generate/check run, consumed by the CLI, CI, and the sync PR body. */
export interface GenerateReport {
  changes: ContractChange[];
  /** Deployable contracts in the bundle that have no CONTRACT_MAP / KNOWN_UNMAPPED entry. */
  newContracts: string[];
  registryDrift: RegistryDrift[];
  metadata: BundleMetadata;
}

/** Committed manifest shape. */
interface AbiManifestFile {
  contractsRepo: string;
  tag: string;
  sha: string;
  contracts: Record<string, string>;
}

/** Options for {@link generateAbis}. */
export interface GenerateOptions {
  /** Extracted release-bundle root (contains `abis/`, `sources/`, `metadata.json`). */
  bundleDir: string;
  /** Compare only; never write. Used by `abis:check --bundle`. */
  check?: boolean;
  /** Log planned changes; never write. */
  dryRun?: boolean;
  /** Package root override (defaults to the working directory, i.e. this package when run via pnpm). */
  packageRoot?: string;
}

/** Path of the generated manifest, relative to the package root. */
export const MANIFEST_RELATIVE_PATH = join("src", "contracts", "abi-manifest.json");

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

function assertBundleMetadata(value: unknown, bundleDir: string): asserts value is BundleMetadata {
  const meta = value as Partial<BundleMetadata> | null;
  const stringFields: Array<keyof BundleMetadata> = ["tag", "sha", "solcVersion", "foundryVersion"];
  const arrayFields: Array<keyof BundleMetadata> = ["contracts", "deployableContracts"];
  if (
    meta === null ||
    typeof meta !== "object" ||
    stringFields.some((f) => typeof meta[f] !== "string") ||
    arrayFields.some((f) => !Array.isArray(meta[f]))
  ) {
    throw new Error(`Invalid or incomplete metadata.json in bundle at ${bundleDir}`);
  }
}

const PRINT_WIDTH = 100;
const INDENT = "  ";
const IDENTIFIER_KEY = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * Prints a JSON value as a TypeScript literal in the repo's prettier style:
 * unquoted identifier keys, double-quoted strings, objects/arrays inlined when
 * they fit within the print width, expanded with trailing commas otherwise.
 * Deliberately dependency-free - a formatter version bump must never churn
 * generated files.
 */
export function printTsLiteral(value: unknown, indentLevel = 0): string {
  const pad = INDENT.repeat(indentLevel);
  const childPad = INDENT.repeat(indentLevel + 1);

  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const inlineItems = value.map((item) => printTsLiteral(item, 0));
    const inline = `[${inlineItems.join(", ")}]`;
    if (!inline.includes("\n") && pad.length + inline.length <= PRINT_WIDTH) return inline;
    const items = value.map((item) => `${childPad}${printTsLiteral(item, indentLevel + 1)},`);
    return `[\n${items.join("\n")}\n${pad}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return "{}";
    const renderKey = (key: string) => (IDENTIFIER_KEY.test(key) ? key : JSON.stringify(key));
    const inlineEntries = entries.map(([k, v]) => `${renderKey(k)}: ${printTsLiteral(v, 0)}`);
    const inline = `{ ${inlineEntries.join(", ")} }`;
    if (!inline.includes("\n") && pad.length + inline.length <= PRINT_WIDTH) return inline;
    const lines = entries.map(([k, v]) => `${childPad}${renderKey(k)}: ${printTsLiteral(v, indentLevel + 1)},`);
    return `{\n${lines.join("\n")}\n${pad}}`;
  }
  return JSON.stringify(value);
}

/**
 * Renders one generated `abi.ts` module (deterministic, prettier-style).
 *
 * @param entry - Contract map entry being rendered
 * @param abi - Canonicalized ABI
 * @param metadata - Bundle metadata (tag/sha recorded in the header)
 * @returns Formatted TypeScript source
 */
export function renderAbiModule(
  entry: ContractMapEntry,
  abi: readonly AbiItem[],
  metadata: Pick<BundleMetadata, "tag" | "sha">,
): string {
  const shortSha = metadata.sha.slice(0, 7);
  return [
    `// Generated from oak-network/contracts ${metadata.tag} (${shortSha}) - ${entry.sourcePath}.`,
    `// Do not edit by hand. Regenerate with: pnpm abis:generate --bundle <release-bundle>`,
    `export const ${entry.exportName} = ${printTsLiteral([...abi])} as const;`,
    "",
  ].join("\n");
}

/**
 * Regenerates all mapped ABI modules and the manifest from a release bundle.
 *
 * @param opts - See {@link GenerateOptions}
 * @returns Report of per-contract changes, unmapped/missing contracts, registry drift
 * @throws {Error} When the bundle is malformed or a mapped contract is missing from it
 */
export async function generateAbis(opts: GenerateOptions): Promise<GenerateReport> {
  const bundleDir = resolve(opts.bundleDir);
  const packageRoot = opts.packageRoot ?? process.cwd();
  const write = !opts.check && !opts.dryRun;

  const metadataPath = join(bundleDir, "metadata.json");
  if (!existsSync(metadataPath)) {
    throw new Error(`Bundle metadata not found: ${metadataPath}`);
  }
  const metadata = await readJson<unknown>(metadataPath);
  assertBundleMetadata(metadata, bundleDir);

  const manifestPath = join(packageRoot, MANIFEST_RELATIVE_PATH);
  const previousManifest = existsSync(manifestPath)
    ? await readJson<AbiManifestFile>(manifestPath)
    : null;

  const changes: ContractChange[] = [];
  const missingContracts: string[] = [];
  const manifestContracts: Record<string, string> = {};

  for (const entry of CONTRACT_MAP) {
    const abiPath = join(bundleDir, "abis", `${entry.contractName}.json`);
    if (!existsSync(abiPath)) {
      missingContracts.push(entry.contractName);
      continue;
    }
    const abiFile = await readJson<BundleAbiFile>(abiPath);
    if (!Array.isArray(abiFile.abi)) {
      throw new Error(`Bundle ABI file has no "abi" array: ${abiPath}`);
    }
    const canonical = canonicalizeAbi(abiFile.abi);
    const hash = abiSha256(canonical);
    manifestContracts[entry.contractName] = hash;

    // Content comparison is by canonical ABI hash, not file text: a release
    // whose ABIs are byte-identical to the last sync must be a no-op, so the
    // generated header (which embeds the tag) keeps the provenance of the
    // last content change instead of churning on every release.
    const targetPath = join(packageRoot, "src", "contracts", entry.dir, "abi.ts");
    const kind: ContractChange["kind"] = !existsSync(targetPath)
      ? "created"
      : previousManifest?.contracts?.[entry.contractName] === hash
        ? "unchanged"
        : "updated";
    changes.push({ contractName: entry.contractName, dir: entry.dir, kind });

    if (write && kind !== "unchanged") {
      await mkdir(dirname(targetPath), { recursive: true });
      await writeFile(targetPath, renderAbiModule(entry, canonical, metadata), "utf8");
    }
  }

  if (missingContracts.length > 0) {
    throw new Error(
      `Mapped contracts missing from bundle: ${missingContracts.join(", ")}. ` +
        `If a contract was renamed or removed upstream, update src/scripts/contract-map.ts.`,
    );
  }

  const mapped = new Set(CONTRACT_MAP.map((e) => e.contractName));
  const knownUnmapped = new Set(KNOWN_UNMAPPED);
  const newContracts = metadata.deployableContracts.filter(
    (name) => !mapped.has(name) && !knownUnmapped.has(name),
  );

  const registrySolPath = join(bundleDir, "sources", "DataRegistryKeys.sol");
  const registryDrift = existsSync(registrySolPath)
    ? checkRegistryKeys(await readFile(registrySolPath, "utf8"))
    : [];

  const manifest: AbiManifestFile = {
    contractsRepo: "oak-network/contracts",
    tag: metadata.tag,
    sha: metadata.sha,
    contracts: Object.fromEntries(Object.entries(manifestContracts).sort(([a], [b]) => (a < b ? -1 : 1))),
  };
  const anyContentChange = changes.some((c) => c.kind !== "unchanged");
  if (write && (anyContentChange || previousManifest === null)) {
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  }

  return { changes, newContracts, registryDrift, metadata };
}

/**
 * Renders a report as a markdown fragment for the sync PR body.
 *
 * @param report - Result of {@link generateAbis}
 * @returns Markdown text
 */
export function renderReportMarkdown(report: GenerateReport): string {
  const lines: string[] = [];
  lines.push("### ABI changes", "");
  lines.push("| Contract | Module | Status |", "| --- | --- | --- |");
  for (const change of report.changes) {
    lines.push(`| ${change.contractName} | \`src/contracts/${change.dir}/abi.ts\` | ${change.kind} |`);
  }
  if (report.newContracts.length > 0) {
    lines.push(
      "",
      "### ⚠️ New contracts detected (not auto-added)",
      "",
      ...report.newContracts.map((name) => `- \`${name}\``),
      "",
      "New deployable contracts need an SDK entity (reads/writes/simulate/events), tests,",
      "and a `src/scripts/contract-map.ts` entry in a follow-up PR before their ABI is vendored.",
    );
  }
  if (report.registryDrift.length > 0) {
    lines.push(
      "",
      "### ⚠️ Data registry key drift",
      "",
      "| Key | Problem |",
      "| --- | --- |",
      ...report.registryDrift.map((d) => `| \`${d.key}\` | ${d.problem} |`),
      "",
      "Update `src/constants/registry.ts` to match `DataRegistryKeys.sol`.",
    );
  }
  lines.push("");
  return lines.join("\n");
}
