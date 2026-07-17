import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { abiSha256, canonicalizeAbi, canonicalJson, type AbiItem } from "../../src/scripts/abi-canonical";
import { CONTRACT_MAP, KNOWN_UNMAPPED } from "../../src/scripts/contract-map";
import { checkRegistryKeys } from "../../src/scripts/check-registry-keys";
import {
  generateAbis,
  printTsLiteral,
  renderAbiModule,
  renderReportMarkdown,
  MANIFEST_RELATIVE_PATH,
} from "../../src/scripts/generate-abis";
import {
  BEGIN_MARKER,
  END_MARKER,
  renderEntitiesTable,
  replaceEntitiesTable,
  updateReadme,
} from "../../src/scripts/update-readme";

const SAMPLE_ABI: AbiItem[] = [
  {
    type: "function",
    name: "transfer",
    inputs: [
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
    stateMutability: "nonpayable",
  },
  { type: "error", name: "Unauthorized", inputs: [] },
  {
    type: "event",
    name: "Transfer",
    anonymous: false,
    inputs: [
      { indexed: true, name: "from", type: "address" },
      { indexed: true, name: "to", type: "address" },
    ],
  },
];

/** Builds a DataRegistryKeys.sol fixture, optionally with extra constant lines appended. */
function registrySolWith(extraConstants = ""): string {
  return `
library DataRegistryKeys {
    bytes32 public constant BUFFER_TIME = keccak256("bufferTime");
    bytes32 public constant MAX_PAYMENT_EXPIRATION = keccak256("maxPaymentExpiration");
    bytes32 public constant CAMPAIGN_LAUNCH_BUFFER = keccak256("campaignLaunchBuffer");
    bytes32 public constant MINIMUM_CAMPAIGN_DURATION = keccak256("minimumCampaignDuration");
${extraConstants}}
`;
}

const REGISTRY_SOL = registrySolWith();

/** Writes a minimal but complete release bundle covering every mapped contract. */
function writeFixtureBundle(
  dir: string,
  options: { extraDeployable?: string[]; omit?: string[]; registrySol?: string } = {},
): void {
  mkdirSync(join(dir, "abis"), { recursive: true });
  mkdirSync(join(dir, "sources"), { recursive: true });
  const included = CONTRACT_MAP.filter((entry) => !(options.omit ?? []).includes(entry.contractName));
  for (const entry of included) {
    writeFileSync(
      join(dir, "abis", `${entry.contractName}.json`),
      JSON.stringify({ contractName: entry.contractName, sourcePath: entry.sourcePath, abi: SAMPLE_ABI }),
    );
  }
  writeFileSync(join(dir, "sources", "DataRegistryKeys.sol"), options.registrySol ?? REGISTRY_SOL);
  const deployable = [
    ...included.map((entry) => entry.contractName),
    ...KNOWN_UNMAPPED,
    ...(options.extraDeployable ?? []),
  ];
  writeFileSync(
    join(dir, "metadata.json"),
    JSON.stringify({
      tag: "v9.9.9",
      sha: "a".repeat(40),
      solcVersion: "0.8.22",
      foundryVersion: "forge test-fixture",
      contracts: deployable,
      deployableContracts: deployable,
    }),
  );
}

describe("abi-canonical", () => {
  it("sorts entries by type, then name, and alphabetizes object keys", () => {
    const canonical = canonicalizeAbi(SAMPLE_ABI);
    expect(canonical.map((item) => item.type)).toEqual(["error", "event", "function"]);
    expect(Object.keys(canonical[2])).toEqual([...Object.keys(canonical[2])].sort());
  });

  it("preserves parameter order inside inputs", () => {
    const canonical = canonicalizeAbi(SAMPLE_ABI);
    const fn = canonical.find((item) => item.type === "function");
    expect((fn?.inputs as Array<{ name: string }>).map((p) => p.name)).toEqual(["to", "amount"]);
  });

  it("is stable across repeated runs and input orderings", () => {
    const reversed = [...SAMPLE_ABI].reverse();
    expect(canonicalJson(SAMPLE_ABI)).toBe(canonicalJson(reversed));
    expect(canonicalJson(canonicalizeAbi(SAMPLE_ABI))).toBe(canonicalJson(SAMPLE_ABI));
  });

  it("hashes identically regardless of entry order, differently for different ABIs", () => {
    const reversed = [...SAMPLE_ABI].reverse();
    expect(abiSha256(SAMPLE_ABI)).toBe(abiSha256(reversed));
    expect(abiSha256(SAMPLE_ABI)).not.toBe(abiSha256(SAMPLE_ABI.slice(1)));
  });

  it("orders same-name overloads by input arity", () => {
    const overloads: AbiItem[] = [
      { type: "function", name: "get", inputs: [{ type: "uint256" }, { type: "address" }] },
      { type: "function", name: "get", inputs: [] },
      { type: "function", name: "get", inputs: [{ type: "uint256" }] },
    ];
    const canonical = canonicalizeAbi(overloads);
    expect(canonical.map((item) => item.inputs?.length)).toEqual([0, 1, 2]);
  });
});

describe("check-registry-keys", () => {
  it("reports no drift for the real key set", () => {
    expect(checkRegistryKeys(REGISTRY_SOL)).toEqual([]);
  });

  it("reports keys present upstream but missing from the SDK", () => {
    const withExtra = registrySolWith('    bytes32 public constant NEW_KEY = keccak256("newKey");\n');
    const drift = checkRegistryKeys(withExtra);
    expect(drift).toHaveLength(1);
    expect(drift[0].key).toBe("NEW_KEY");
    expect(drift[0].problem).toContain("missing from DATA_REGISTRY_KEYS");
  });

  it("reports SDK keys that no longer exist upstream", () => {
    const withoutBuffer = REGISTRY_SOL.replace(/^.*BUFFER_TIME.*$\n/m, "");
    const drift = checkRegistryKeys(withoutBuffer);
    expect(drift).toHaveLength(1);
    expect(drift[0].key).toBe("BUFFER_TIME");
    expect(drift[0].problem).toContain("no longer declared");
  });

  it("reports hash mismatches when an upstream key string changes", () => {
    const renamed = REGISTRY_SOL.replace('keccak256("bufferTime")', 'keccak256("bufferTimeV2")');
    const drift = checkRegistryKeys(renamed);
    expect(drift).toHaveLength(1);
    expect(drift[0].key).toBe("BUFFER_TIME");
    expect(drift[0].problem).toContain("hash mismatch");
  });

  it("throws when no constants can be parsed at all", () => {
    expect(() => checkRegistryKeys("// empty file")).toThrow("No bytes32 keccak256 constants");
  });
});

describe("renderAbiModule", () => {
  it("renders a formatted module with header and as-const export", () => {
    const entry = CONTRACT_MAP[0];
    const rendered = renderAbiModule(entry, canonicalizeAbi(SAMPLE_ABI), {
      tag: "v9.9.9",
      sha: "a".repeat(40),
    });
    expect(rendered).toContain(`export const ${entry.exportName} = [`);
    expect(rendered).toContain("] as const;");
    expect(rendered).toContain("Do not edit by hand");
    expect(rendered).toContain(`v9.9.9 (${"a".repeat(7)})`);
    const again = renderAbiModule(entry, canonicalizeAbi(SAMPLE_ABI), {
      tag: "v9.9.9",
      sha: "a".repeat(40),
    });
    expect(again).toBe(rendered);
  });

  it("prints literals prettier-style: unquoted keys, inline-when-short, expanded with trailing commas", () => {
    expect(printTsLiteral({ name: "to", type: "address" })).toBe('{ name: "to", type: "address" }');
    const long = printTsLiteral(SAMPLE_ABI);
    expect(long).toContain("[\n");
    expect(long).toContain("},\n");
    expect(long).not.toContain('"name":');
    expect(printTsLiteral({ "not-an-identifier": 1 })).toBe('{ "not-an-identifier": 1 }');
    expect(printTsLiteral([])).toBe("[]");
    expect(printTsLiteral({})).toBe("{}");
  });
});

describe("generateAbis", () => {
  let bundleDir: string;
  let packageRoot: string;

  beforeEach(() => {
    bundleDir = mkdtempSync(join(tmpdir(), "abi-bundle-"));
    packageRoot = mkdtempSync(join(tmpdir(), "sdk-pkg-"));
  });

  afterEach(() => {
    rmSync(bundleDir, { recursive: true, force: true });
    rmSync(packageRoot, { recursive: true, force: true });
  });

  it("creates all mapped modules and the manifest, then reports unchanged on re-run", async () => {
    writeFixtureBundle(bundleDir);
    const first = await generateAbis({ bundleDir, packageRoot });
    expect(first.changes.map((c) => c.kind)).toEqual(CONTRACT_MAP.map(() => "created"));
    expect(first.newContracts).toEqual([]);
    expect(first.registryDrift).toEqual([]);

    const manifest = JSON.parse(readFileSync(join(packageRoot, MANIFEST_RELATIVE_PATH), "utf8"));
    expect(manifest.tag).toBe("v9.9.9");
    expect(Object.keys(manifest.contracts)).toHaveLength(CONTRACT_MAP.length);
    expect(manifest.contracts[CONTRACT_MAP[0].contractName]).toBe(abiSha256(SAMPLE_ABI));

    const second = await generateAbis({ bundleDir, packageRoot });
    expect(second.changes.every((c) => c.kind === "unchanged")).toBe(true);
  });

  it("treats an ABI-identical release under a new tag as a no-op", async () => {
    writeFixtureBundle(bundleDir);
    await generateAbis({ bundleDir, packageRoot });
    const abiPath = join(packageRoot, "src", "contracts", CONTRACT_MAP[0].dir, "abi.ts");
    const moduleBefore = readFileSync(abiPath, "utf8");

    const newTagBundle = mkdtempSync(join(tmpdir(), "abi-bundle-retag-"));
    try {
      writeFixtureBundle(newTagBundle);
      const meta = JSON.parse(readFileSync(join(newTagBundle, "metadata.json"), "utf8"));
      writeFileSync(
        join(newTagBundle, "metadata.json"),
        JSON.stringify({ ...meta, tag: "v9.9.10", sha: "b".repeat(40) }),
      );

      const report = await generateAbis({ bundleDir: newTagBundle, packageRoot });
      expect(report.changes.every((c) => c.kind === "unchanged")).toBe(true);
      // Module header and manifest keep the provenance of the last content change.
      expect(readFileSync(abiPath, "utf8")).toBe(moduleBefore);
      const manifest = JSON.parse(readFileSync(join(packageRoot, MANIFEST_RELATIVE_PATH), "utf8"));
      expect(manifest.tag).toBe("v9.9.9");
    } finally {
      rmSync(newTagBundle, { recursive: true, force: true });
    }
  });

  it("classifies a changed ABI as updated and rewrites module and manifest", async () => {
    writeFixtureBundle(bundleDir);
    await generateAbis({ bundleDir, packageRoot });

    const target = CONTRACT_MAP[0];
    const changedAbi = [...SAMPLE_ABI, { type: "function", name: "newMethod", inputs: [] }];
    writeFileSync(
      join(bundleDir, "abis", `${target.contractName}.json`),
      JSON.stringify({ contractName: target.contractName, sourcePath: target.sourcePath, abi: changedAbi }),
    );
    const meta = JSON.parse(readFileSync(join(bundleDir, "metadata.json"), "utf8"));
    writeFileSync(
      join(bundleDir, "metadata.json"),
      JSON.stringify({ ...meta, tag: "v9.9.10", sha: "b".repeat(40) }),
    );

    const report = await generateAbis({ bundleDir, packageRoot });
    const kinds = Object.fromEntries(report.changes.map((c) => [c.contractName, c.kind]));
    expect(kinds[target.contractName]).toBe("updated");
    expect(report.changes.filter((c) => c.kind === "unchanged")).toHaveLength(CONTRACT_MAP.length - 1);

    const abiPath = join(packageRoot, "src", "contracts", target.dir, "abi.ts");
    expect(readFileSync(abiPath, "utf8")).toContain("newMethod");
    expect(readFileSync(abiPath, "utf8")).toContain("v9.9.10");
    const manifest = JSON.parse(readFileSync(join(packageRoot, MANIFEST_RELATIVE_PATH), "utf8"));
    expect(manifest.tag).toBe("v9.9.10");
    expect(manifest.contracts[target.contractName]).toBe(abiSha256(changedAbi));
  });

  it("throws when a mapped contract is missing from the bundle", async () => {
    writeFixtureBundle(bundleDir, { omit: ["GlobalParams"] });
    await expect(generateAbis({ bundleDir, packageRoot })).rejects.toThrow(
      /GlobalParams.*update src\/scripts\/contract-map\.ts/s,
    );
  });

  it("reports new deployable contracts without auto-adding them", async () => {
    writeFixtureBundle(bundleDir, { extraDeployable: ["BrandNewTreasury"] });
    const report = await generateAbis({ bundleDir, packageRoot });
    expect(report.newContracts).toEqual(["BrandNewTreasury"]);
    expect(existsSync(join(packageRoot, "src", "contracts", "brand-new-treasury"))).toBe(false);
  });

  it("does not treat KNOWN_UNMAPPED contracts as new", async () => {
    writeFixtureBundle(bundleDir);
    const report = await generateAbis({ bundleDir, packageRoot });
    expect(report.newContracts).toEqual([]);
  });

  it("surfaces registry drift from the bundled DataRegistryKeys.sol", async () => {
    writeFixtureBundle(bundleDir, {
      registrySol: registrySolWith('    bytes32 public constant EXTRA = keccak256("extra");\n'),
    });
    const report = await generateAbis({ bundleDir, packageRoot });
    expect(report.registryDrift).toHaveLength(1);
    expect(report.registryDrift[0].key).toBe("EXTRA");
  });

  it("writes nothing in check mode but still classifies changes", async () => {
    writeFixtureBundle(bundleDir);
    const report = await generateAbis({ bundleDir, packageRoot, check: true });
    expect(report.changes.every((c) => c.kind === "created")).toBe(true);
    expect(existsSync(join(packageRoot, MANIFEST_RELATIVE_PATH))).toBe(false);
    expect(existsSync(join(packageRoot, "src", "contracts", CONTRACT_MAP[0].dir, "abi.ts"))).toBe(false);
  });

  it("rejects a bundle with malformed metadata", async () => {
    writeFixtureBundle(bundleDir);
    writeFileSync(join(bundleDir, "metadata.json"), JSON.stringify({ tag: "v1.0.0" }));
    await expect(generateAbis({ bundleDir, packageRoot })).rejects.toThrow("metadata.json");
  });

  it("renders a markdown report covering changes, new contracts, and drift", async () => {
    writeFixtureBundle(bundleDir, { extraDeployable: ["BrandNewTreasury"] });
    const report = await generateAbis({ bundleDir, packageRoot });
    const markdown = renderReportMarkdown(report);
    expect(markdown).toContain("### ABI changes");
    expect(markdown).toContain("| GlobalParams |");
    expect(markdown).toContain("New contracts detected");
    expect(markdown).toContain("`BrandNewTreasury`");
  });
});

describe("update-readme", () => {
  const wrap = (table: string) => `# Title\n\nintro prose\n\n${table}\n\ntrailing prose\n`;

  it("replaces stale marker content with the rendered table", () => {
    const stale = wrap(`${BEGIN_MARKER}\nstale table\n${END_MARKER}`);
    const updated = replaceEntitiesTable(stale);
    expect(updated).toContain(renderEntitiesTable());
    expect(updated).not.toContain("stale table");
    expect(updated).toContain("intro prose");
    expect(updated).toContain("trailing prose");
  });

  it("is idempotent once in sync", () => {
    const synced = wrap(renderEntitiesTable());
    expect(replaceEntitiesTable(synced)).toBe(synced);
  });

  it("renders one row per mapped contract", () => {
    const table = renderEntitiesTable();
    for (const entry of CONTRACT_MAP) {
      expect(table).toContain(`| **${entry.contractName}** | \`${entry.factoryMethod}\``);
    }
  });

  it("throws on missing or duplicated markers", () => {
    expect(() => replaceEntitiesTable("no markers here")).toThrow("marker pair");
    expect(() =>
      replaceEntitiesTable(wrap(`${BEGIN_MARKER}\nx\n${END_MARKER}\n${BEGIN_MARKER}\ny\n${END_MARKER}`)),
    ).toThrow("marker pair");
    expect(() => replaceEntitiesTable(wrap(`${END_MARKER}\nx\n${BEGIN_MARKER}`))).toThrow("out of order");
  });

  it("updateReadme writes in fix mode and only reports in check mode", async () => {
    const dir = mkdtempSync(join(tmpdir(), "readme-"));
    try {
      const readmePath = join(dir, "README.md");
      writeFileSync(readmePath, wrap(`${BEGIN_MARKER}\nstale\n${END_MARKER}`));
      expect(await updateReadme({ check: true, readmePath })).toBe(false);
      expect(readFileSync(readmePath, "utf8")).toContain("stale");
      expect(await updateReadme({ readmePath })).toBe(true);
      expect(readFileSync(readmePath, "utf8")).toContain(renderEntitiesTable());
      expect(await updateReadme({ check: true, readmePath })).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
