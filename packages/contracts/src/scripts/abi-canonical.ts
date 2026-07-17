/**
 * @file scripts/abi-canonical.ts
 * Canonical ABI representation shared by the generator and the drift checker.
 *
 * Canonical form = ABI entries sorted by (type, name, input arity, JSON) with
 * alphabetically ordered object keys. Parameter order inside `inputs`/`outputs`/
 * `components` is semantic and is always preserved. Hashing the canonical JSON
 * makes drift detection immune to formatter and compiler-ordering churn.
 */

import { createHash } from "node:crypto";

/** A single ABI item as emitted by solc (function, event, error, constructor, ...). */
export interface AbiItem {
  type: string;
  name?: string;
  inputs?: unknown[];
  [key: string]: unknown;
}

/** Recursively re-creates a JSON value with alphabetically sorted object keys (arrays preserved). */
function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep);
  }
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = sortKeysDeep((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * Returns the ABI in canonical form: entries sorted deterministically, object
 * keys alphabetized. Parameter arrays keep their on-chain order.
 *
 * @param abi - ABI array as parsed from a compiled artifact
 * @returns New canonicalized ABI array (input is not mutated)
 */
export function canonicalizeAbi(abi: readonly AbiItem[]): AbiItem[] {
  const normalized = abi.map((item) => sortKeysDeep(item) as AbiItem);
  return normalized.sort((a, b) => {
    if (a.type !== b.type) return a.type < b.type ? -1 : 1;
    const aName = a.name ?? "";
    const bName = b.name ?? "";
    if (aName !== bName) return aName < bName ? -1 : 1;
    const aArity = a.inputs?.length ?? 0;
    const bArity = b.inputs?.length ?? 0;
    if (aArity !== bArity) return aArity - bArity;
    const aJson = JSON.stringify(a);
    const bJson = JSON.stringify(b);
    return aJson < bJson ? -1 : aJson > bJson ? 1 : 0;
  });
}

/**
 * Serializes a canonicalized ABI to its canonical JSON string (stable across runs).
 *
 * @param abi - ABI array (canonicalize first via {@link canonicalizeAbi})
 * @returns Deterministic JSON string
 */
export function canonicalJson(abi: readonly AbiItem[]): string {
  return JSON.stringify(canonicalizeAbi(abi));
}

/**
 * Hashes an ABI's canonical JSON with SHA-256.
 *
 * @param abi - ABI array in any order/formatting
 * @returns Lowercase hex digest
 */
export function abiSha256(abi: readonly AbiItem[]): string {
  return createHash("sha256").update(canonicalJson(abi)).digest("hex");
}
