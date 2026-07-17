/**
 * @file scripts/check-registry-keys.ts
 * Drift check between `DataRegistryKeys.sol` (from a release bundle) and the
 * hand-written `DATA_REGISTRY_KEYS` in `src/constants/registry.ts`.
 *
 * The SDK constant stays hand-written (it carries the `scopedToPlatform` helper
 * and curated docs); this check guarantees it never silently diverges from the
 * on-chain source of truth. Standalone dev tooling - not imported by SDK source.
 */

import { keccak256, toHex } from "../lib";
import { DATA_REGISTRY_KEYS } from "../constants/registry";

/** One discrepancy between DataRegistryKeys.sol and the SDK registry constants. */
export interface RegistryDrift {
  /** Constant name (Solidity side) or SDK key name. */
  key: string;
  /** Human-readable description of the mismatch. */
  problem: string;
}

const SOL_CONSTANT_PATTERN = /bytes32\s+public\s+constant\s+(\w+)\s*=\s*keccak256\("([^"]*)"\)/g;

/**
 * Parses `bytes32 public constant NAME = keccak256("...")` declarations and
 * compares them against the SDK's `DATA_REGISTRY_KEYS`.
 *
 * @param solSource - Full text of DataRegistryKeys.sol
 * @returns All drift findings (empty array = in sync)
 * @throws {Error} When no constants can be parsed (source moved/renamed upstream)
 */
export function checkRegistryKeys(solSource: string): RegistryDrift[] {
  const solKeys = new Map<string, string>();
  for (const match of solSource.matchAll(SOL_CONSTANT_PATTERN)) {
    solKeys.set(match[1], match[2]);
  }
  if (solKeys.size === 0) {
    throw new Error(
      "No bytes32 keccak256 constants found in DataRegistryKeys.sol - " +
        "the file format may have changed upstream; update check-registry-keys.ts.",
    );
  }

  const drift: RegistryDrift[] = [];
  const sdkKeys = DATA_REGISTRY_KEYS as Record<string, string>;

  for (const [name, rawString] of solKeys) {
    const expectedHash = keccak256(toHex(rawString));
    if (!(name in sdkKeys)) {
      drift.push({
        key: name,
        problem: `present in DataRegistryKeys.sol (keccak256("${rawString}")) but missing from DATA_REGISTRY_KEYS`,
      });
    } else if (sdkKeys[name] !== expectedHash) {
      drift.push({
        key: name,
        problem: `hash mismatch - SDK has ${sdkKeys[name]}, DataRegistryKeys.sol yields ${expectedHash}`,
      });
    }
  }

  for (const name of Object.keys(sdkKeys)) {
    if (!solKeys.has(name)) {
      drift.push({
        key: name,
        problem: "present in DATA_REGISTRY_KEYS but no longer declared in DataRegistryKeys.sol",
      });
    }
  }

  return drift;
}
