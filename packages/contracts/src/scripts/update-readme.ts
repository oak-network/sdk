/**
 * @file scripts/update-readme.ts
 * Regenerates the "Available Entities" table in the package README from
 * `CONTRACT_MAP`, between AUTOGEN markers. Hand-written prose outside the
 * markers is never touched. Standalone dev tooling - not imported by SDK source.
 *
 * CLI entry: src/scripts/cli.ts (pnpm readme:update [--check]).
 */

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CONTRACT_MAP } from "./contract-map";

export const BEGIN_MARKER =
  "<!-- BEGIN AUTOGEN:entities-table (edit src/scripts/contract-map.ts, then run pnpm readme:update) -->";
export const END_MARKER = "<!-- END AUTOGEN:entities-table -->";

/**
 * Renders the entities table (markers included) from the contract map.
 *
 * @returns Markdown block replacing everything between the markers
 */
export function renderEntitiesTable(): string {
  const rows = CONTRACT_MAP.map(
    (entry) =>
      `| **${entry.contractName}** | \`${entry.factoryMethod}\` | ${entry.description} | [Docs](${entry.docsUrl}) |`,
  );
  return [
    BEGIN_MARKER,
    "",
    "| Entity | Factory method | Description | Docs |",
    "| --- | --- | --- | --- |",
    ...rows,
    "",
    END_MARKER,
  ].join("\n");
}

/**
 * Replaces the marker-delimited table inside a README source string.
 *
 * @param readme - Full README text
 * @returns Updated README text
 * @throws {Error} When markers are missing, duplicated, or out of order
 */
export function replaceEntitiesTable(readme: string): string {
  const beginCount = readme.split(BEGIN_MARKER).length - 1;
  const endCount = readme.split(END_MARKER).length - 1;
  if (beginCount !== 1 || endCount !== 1) {
    throw new Error(
      `Expected exactly one AUTOGEN:entities-table marker pair in README.md ` +
        `(found ${beginCount} begin / ${endCount} end). Restore the markers before regenerating.`,
    );
  }
  const begin = readme.indexOf(BEGIN_MARKER);
  const end = readme.indexOf(END_MARKER);
  if (end < begin) {
    throw new Error("AUTOGEN:entities-table markers are out of order in README.md.");
  }
  return readme.slice(0, begin) + renderEntitiesTable() + readme.slice(end + END_MARKER.length);
}

/**
 * Updates (or verifies) the package README entities table.
 *
 * @param opts - `check`: verify only, write nothing; `readmePath`: override for tests
 * @returns true when the README is (already) in sync, false when check mode found drift
 */
export async function updateReadme(opts: { check?: boolean; readmePath?: string } = {}): Promise<boolean> {
  const readmePath = opts.readmePath ?? join(process.cwd(), "README.md");
  const current = await readFile(readmePath, "utf8");
  const updated = replaceEntitiesTable(current);
  if (current === updated) {
    return true;
  }
  if (opts.check) {
    return false;
  }
  await writeFile(readmePath, updated, "utf8");
  return true;
}
