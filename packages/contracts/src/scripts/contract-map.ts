/**
 * @file scripts/contract-map.ts
 * Single source of truth mapping oak-network/contracts contracts to SDK ABI modules.
 *
 * The ABI generator, the drift checker, and the README table renderer all consume
 * this map. To onboard a new contract into the SDK: add an entry here, run
 * `pnpm abis:generate` against a release bundle, then build the entity layer
 * (reads/writes/simulate/events) and its tests.
 */

/** Mapping between one Solidity contract and its generated SDK ABI module. */
export interface ContractMapEntry {
  /** Solidity contract name; matches `abis/{contractName}.json` in a release bundle. */
  contractName: string;
  /** Source path in oak-network/contracts (documentation + rename detection). */
  sourcePath: string;
  /** SDK directory under `src/contracts/` that holds the generated `abi.ts`. */
  dir: string;
  /** Exported const name in the generated `abi.ts`. */
  exportName: string;
  /** Client factory method, rendered in the README entities table. */
  factoryMethod: string;
  /** One-line description, rendered in the README entities table. */
  description: string;
  /** Docs page, rendered in the README entities table. */
  docsUrl: string;
}

/** All contracts whose ABIs are vendored into the SDK, in README table order. */
export const CONTRACT_MAP: readonly ContractMapEntry[] = [
  {
    contractName: "GlobalParams",
    sourcePath: "src/GlobalParams.sol",
    dir: "global-params",
    exportName: "GLOBAL_PARAMS_ABI",
    factoryMethod: "oak.globalParams(addr)",
    description: "Protocol-wide config: platforms, fees, currencies, registry",
    docsUrl: "https://oaknetwork.org/docs/contracts-sdk/global-params",
  },
  {
    contractName: "CampaignInfoFactory",
    sourcePath: "src/CampaignInfoFactory.sol",
    dir: "campaign-info-factory",
    exportName: "CAMPAIGN_INFO_FACTORY_ABI",
    factoryMethod: "oak.campaignInfoFactory(addr)",
    description: "Deploys new CampaignInfo contracts",
    docsUrl: "https://oaknetwork.org/docs/contracts-sdk/campaign-info-factory",
  },
  {
    contractName: "CampaignInfo",
    sourcePath: "src/CampaignInfo.sol",
    dir: "campaign-info",
    exportName: "CAMPAIGN_INFO_ABI",
    factoryMethod: "oak.campaignInfo(addr)",
    description: "Per-campaign state: deadlines, goals, funding progress",
    docsUrl: "https://oaknetwork.org/docs/contracts-sdk/campaign-info",
  },
  {
    contractName: "TreasuryFactory",
    sourcePath: "src/TreasuryFactory.sol",
    dir: "treasury-factory",
    exportName: "TREASURY_FACTORY_ABI",
    factoryMethod: "oak.treasuryFactory(addr)",
    description: "Deploys and manages treasury implementations",
    docsUrl: "https://oaknetwork.org/docs/contracts-sdk/treasury-factory",
  },
  {
    contractName: "PaymentTreasury",
    sourcePath: "src/treasuries/PaymentTreasury.sol",
    dir: "payment-treasury",
    exportName: "PAYMENT_TREASURY_ABI",
    factoryMethod: "oak.paymentTreasury(addr)",
    description: "Fiat-style payments, confirmations, refunds, withdrawals",
    docsUrl: "https://oaknetwork.org/docs/contracts-sdk/payment-treasury",
  },
  {
    contractName: "AllOrNothing",
    sourcePath: "src/treasuries/AllOrNothing.sol",
    dir: "all-or-nothing",
    exportName: "ALL_OR_NOTHING_ABI",
    factoryMethod: "oak.allOrNothingTreasury(addr)",
    description: "Crowdfunding treasury - funds released only if goal is met",
    docsUrl: "https://oaknetwork.org/docs/contracts-sdk/all-or-nothing",
  },
  {
    contractName: "KeepWhatsRaised",
    sourcePath: "src/treasuries/KeepWhatsRaised.sol",
    dir: "keep-whats-raised",
    exportName: "KEEP_WHATS_RAISED_ABI",
    factoryMethod: "oak.keepWhatsRaisedTreasury(addr)",
    description: "Crowdfunding treasury - creator keeps all funds raised",
    docsUrl: "https://oaknetwork.org/docs/contracts-sdk/keep-whats-raised",
  },
  {
    contractName: "ItemRegistry",
    sourcePath: "src/utils/ItemRegistry.sol",
    dir: "item-registry",
    exportName: "ITEM_REGISTRY_ABI",
    factoryMethod: "oak.itemRegistry(addr)",
    description: "Manages purchasable items with metadata",
    docsUrl: "https://oaknetwork.org/docs/contracts-sdk/item-registry",
  },
];

/**
 * Deployable contracts that intentionally have no SDK ABI module of their own.
 * TimeConstrainedPaymentTreasury shares the PaymentTreasury ABI surface -
 * `oak.paymentTreasury(addr)` handles both variants (see README).
 */
export const KNOWN_UNMAPPED: readonly string[] = ["TimeConstrainedPaymentTreasury"];
