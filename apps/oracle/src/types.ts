// What the oracle reads from the registry and what it proposes to the signers.

export const ASSET_CLASSES = ["crypto", "equity", "commodity", "fx", "person", "politics", "topic"] as const;
export type AssetClass = (typeof ASSET_CLASSES)[number];
export const assetClassCode = (c: AssetClass) => ASSET_CLASSES.indexOf(c);

export type { Status, Trend } from "@tredio/sdk";

export interface Update {
  slot: number;
  number: number;
  id: string;
  /** Index in units (6 decimals). */
  index: number;
}

export interface NewTrend {
  identifier: string;
  asset_class: AssetClass;
  index: number;
  /** The trading account credited for surfacing it, or null. */
  surfacer: string | null;
  smart_money_confirmed: boolean;
  review_request_hash: string | null;
  review_response_hash: string | null;
  /** Ticker of the asset behind it (crypto), or null. */
  asset: string | null;
}
