/**
 * @file scripts/check-abis.ts
 * CI drift check for generated ABI modules.
 *
 * Modes:
 *   manifest (default) - offline; re-hashes each committed `contracts/{dir}/abi.ts`
 *     export and compares against `abi-manifest.json`. Catches hand edits to
 *     generated files. Also verifies the README entities table. Runs on every PR.
 *   bundle (`--bundle <dir>`) - compares the working tree against a release ABI
 *     bundle via `generateAbis({ check: true })`. Used by the sync workflow and
 *     for local verification against a fresh `forge build`.
 *
 * CLI entry: src/scripts/cli.ts (pnpm abis:check [--bundle <dir>]). This module
 * is standalone dev tooling - not imported by SDK source.
 */

import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { abiSha256, type AbiItem } from "./abi-canonical";
import { CONTRACT_MAP } from "./contract-map";
import { MANIFEST_RELATIVE_PATH } from "./generate-abis";

/** One failed manifest comparison. */
export interface AbiCheckFailure {
  contractName: string;
  problem: string;
}

/** Committed manifest shape (written by generate-abis). */
interface AbiManifest {
  contractsRepo: string;
  tag: string;
  sha: string;
  contracts: Record<string, string>;
}

/**
 * Bootstrap only: seeds `abi-manifest.json` from the currently committed ABI
 * modules, so the CI drift gate can start guarding hand-edits before the first
 * release-bundle sync has run. The manifest records `tag: "sdk-baseline"` until
 * the first real sync overwrites it with genuine release provenance.
 *
 * @param packageRoot - Package root (defaults to the working directory)
 * @throws {Error} When a mapped ABI module is missing or malformed
 */
export async function seedManifestFromCommitted(packageRoot = process.cwd()): Promise<void> {
  const contracts: Record<string, string> = {};
  for (const entry of CONTRACT_MAP) {
    const abiPath = join(packageRoot, "src", "contracts", entry.dir, "abi.ts");
    const module = (await import(pathToFileURL(abiPath).href)) as Record<string, unknown>;
    const abi = module[entry.exportName];
    if (!Array.isArray(abi)) {
      throw new Error(`src/contracts/${entry.dir}/abi.ts does not export an array named ${entry.exportName}`);
    }
    contracts[entry.contractName] = abiSha256(abi as AbiItem[]);
  }
  const manifest: AbiManifest = {
    contractsRepo: "oak-network/contracts",
    tag: "sdk-baseline",
    sha: "",
    contracts: Object.fromEntries(Object.entries(contracts).sort(([a], [b]) => (a < b ? -1 : 1))),
  };
  const manifestPath = join(packageRoot, MANIFEST_RELATIVE_PATH);
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

/**
 * Manifest mode: verifies every committed ABI module hashes to its manifest entry.
 *
 * @param packageRoot - Package root (defaults to the working directory, i.e. this package when run via pnpm)
 * @returns All failures (empty array = everything in sync)
 * @throws {Error} When the manifest itself is missing or unreadable
 */
export async function checkAbisAgainstManifest(packageRoot = process.cwd()): Promise<AbiCheckFailure[]> {
  const manifestPath = join(packageRoot, MANIFEST_RELATIVE_PATH);
  if (!existsSync(manifestPath)) {
    throw new Error(
      `${MANIFEST_RELATIVE_PATH} not found. Run \`pnpm abis:generate --bundle <release-bundle>\` to seed it.`,
    );
  }
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as AbiManifest;
  const failures: AbiCheckFailure[] = [];

  for (const entry of CONTRACT_MAP) {
    const expected = manifest.contracts[entry.contractName];
    if (!expected) {
      failures.push({
        contractName: entry.contractName,
        problem: "mapped in contract-map.ts but has no entry in abi-manifest.json",
      });
      continue;
    }
    const abiPath = join(packageRoot, "src", "contracts", entry.dir, "abi.ts");
    if (!existsSync(abiPath)) {
      failures.push({ contractName: entry.contractName, problem: `missing ${abiPath}` });
      continue;
    }
    const module = (await import(pathToFileURL(abiPath).href)) as Record<string, unknown>;
    const abi = module[entry.exportName];
    if (!Array.isArray(abi)) {
      failures.push({
        contractName: entry.contractName,
        problem: `src/contracts/${entry.dir}/abi.ts does not export an array named ${entry.exportName}`,
      });
      continue;
    }
    const actual = abiSha256(abi as AbiItem[]);
    if (actual !== expected) {
      failures.push({
        contractName: entry.contractName,
        problem:
          `hash mismatch (manifest ${expected.slice(0, 12)}…, committed ${actual.slice(0, 12)}…). ` +
          "Generated ABI modules must not be hand-edited - regenerate with pnpm abis:generate.",
      });
    }
  }

  for (const name of Object.keys(manifest.contracts)) {
    if (!CONTRACT_MAP.some((entry) => entry.contractName === name)) {
      failures.push({
        contractName: name,
        problem: "present in abi-manifest.json but not in contract-map.ts",
      });
    }
  }

  return failures;
}
