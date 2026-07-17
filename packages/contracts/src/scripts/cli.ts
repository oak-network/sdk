/**
 * @file scripts/cli.ts
 * CLI entry point for the ABI/docs dev tooling (run via tsx from package.json):
 *
 *   pnpm abis:generate --bundle <dir> [--check] [--dry-run] [--report <path>]
 *   pnpm abis:check [--bundle <dir>]
 *   pnpm readme:update [--check]
 *   tsx src/scripts/cli.ts seed   (bootstrap only: manifest from committed ABIs)
 *
 * All argv parsing and process.exit handling lives here so the library modules
 * stay importable from tests. Not imported by SDK source.
 */

import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { checkAbisAgainstManifest, seedManifestFromCommitted } from "./check-abis";
import { generateAbis, renderReportMarkdown } from "./generate-abis";
import { updateReadme } from "./update-readme";

async function runGenerate(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      bundle: { type: "string" },
      check: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      report: { type: "string" },
    },
  });
  if (!values.bundle) {
    console.error(
      "Usage: pnpm abis:generate --bundle <extracted-bundle-dir> [--check] [--dry-run] [--report <path>]",
    );
    process.exit(2);
  }

  const report = await generateAbis({
    bundleDir: values.bundle,
    check: values.check,
    dryRun: values["dry-run"],
  });

  for (const change of report.changes) {
    console.log(`${change.kind.padEnd(9)} ${change.contractName} → src/contracts/${change.dir}/abi.ts`);
  }
  if (report.newContracts.length > 0) {
    console.warn(`New unmapped contracts (not auto-added): ${report.newContracts.join(", ")}`);
  }
  for (const drift of report.registryDrift) {
    console.warn(`Registry key drift: ${drift.key} - ${drift.problem}`);
  }

  const readmeSynced = await updateReadme({ check: values.check || values["dry-run"] });
  if (!readmeSynced) {
    console.warn("README entities table is out of sync with contract-map.ts.");
  }

  if (values.report) {
    await writeFile(values.report, renderReportMarkdown(report), "utf8");
    console.log(`Report written to ${values.report}`);
  }

  const changed = report.changes.some((c) => c.kind !== "unchanged");
  if (values.check && (changed || !readmeSynced || report.registryDrift.length > 0)) {
    process.exit(1);
  }
}

async function runCheck(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { bundle: { type: "string" } } });

  if (values.bundle) {
    const report = await generateAbis({ bundleDir: values.bundle, check: true });
    const stale = report.changes.filter((c) => c.kind !== "unchanged");
    for (const change of stale) {
      console.error(`stale: ${change.contractName} (src/contracts/${change.dir}/abi.ts is ${change.kind})`);
    }
    for (const drift of report.registryDrift) {
      console.error(`registry drift: ${drift.key} - ${drift.problem}`);
    }
    if (report.newContracts.length > 0) {
      console.warn(`New unmapped contracts (informational): ${report.newContracts.join(", ")}`);
    }
    const readmeSynced = await updateReadme({ check: true });
    if (!readmeSynced) {
      console.error("README entities table is out of sync with contract-map.ts. Run: pnpm readme:update");
    }
    if (stale.length > 0 || report.registryDrift.length > 0 || !readmeSynced) {
      console.error(
        "ABI drift detected against the release bundle. Run: pnpm abis:generate --bundle <dir>",
      );
      process.exit(1);
    }
    console.log("ABIs are in sync with the release bundle.");
    return;
  }

  const failures = await checkAbisAgainstManifest();
  for (const failure of failures) {
    console.error(`${failure.contractName}: ${failure.problem}`);
  }
  const readmeOk = await updateReadme({ check: true });
  if (!readmeOk) {
    console.error("README entities table is out of sync with contract-map.ts. Run: pnpm readme:update");
  }
  if (failures.length > 0 || !readmeOk) {
    process.exit(1);
  }
  console.log("Committed ABI modules match abi-manifest.json; README table is in sync.");
}

async function runReadme(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { check: { type: "boolean", default: false } } });
  const ok = await updateReadme({ check: values.check });
  if (!ok) {
    console.error(
      "README entities table is out of sync with src/scripts/contract-map.ts. Run: pnpm readme:update",
    );
    process.exit(1);
  }
  console.log(values.check ? "README entities table is in sync." : "README entities table updated.");
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  switch (command) {
    case "generate":
      return runGenerate(rest);
    case "check":
      return runCheck(rest);
    case "readme":
      return runReadme(rest);
    case "seed":
      await seedManifestFromCommitted();
      console.log("abi-manifest.json seeded from committed ABI modules (tag: sdk-baseline).");
      return;
    default:
      console.error(`Unknown command "${command ?? ""}". Expected: generate | check | readme`);
      process.exit(2);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
