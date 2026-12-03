"use client";
import { useQuery } from "@tanstack/react-query";
import type { SystemStatus } from "@/lib/api";
import { BACKEND_URL } from "@/lib/config";

/**
 * GET /v1/status?soft=1: the full status with a 200 even when something is down (plain requests get
 * 503 then, for uptime monitors), so a degraded system reads as data and logs no failed request;
 * only an unreachable backend errors.
 */
export async function fetchStatus(signal?: AbortSignal): Promise<SystemStatus> {
  let res: Response;
  try {
    res = await fetch(`${BACKEND_URL}/v1/status?soft=1`, { headers: { accept: "application/json" }, signal });
  } catch {
    throw new Error("Tredio's API is unreachable.");
  }
  const body = (await res.json().catch(() => null)) as SystemStatus | null;
  if (!body || !Array.isArray(body.services)) throw new Error(`The status check failed (${res.status}).`);
  return body;
}

export function useStatusPage() {
  return useQuery({ queryKey: ["status-page"], queryFn: ({ signal }) => fetchStatus(signal), refetchInterval: 10_000, refetchIntervalInBackground: false, retry: 1 });
}

/** The enclave signer as the API checked it (GET /v1/enclave): Google's attestation and each claim. */
export interface EnclaveView {
  configured: boolean;
  url: string | null;
  verified: boolean;
  problems: string[];
  signer: string | null;
  inSignerSet: boolean;
  hardware: string | null;
  software: string | null;
  debug: string | null;
  production: boolean;
  imageDigest: string | null;
  image: string | null;
  commit: string | null;
  coordinator: string | null;
  nonce: string | null;
  token: string | null;
  checkedAt: number;
}

export async function fetchEnclave(signal?: AbortSignal): Promise<EnclaveView> {
  const res = await fetch(`${BACKEND_URL}/v1/enclave`, { headers: { accept: "application/json" }, signal });
  if (!res.ok) throw new Error(`The enclave check failed (${res.status}).`);
  return (await res.json()) as EnclaveView;
}

/** The API re-checks the attestation at most every five minutes; a minute here is plenty. */
export function useEnclave() {
  return useQuery({ queryKey: ["enclave"], queryFn: ({ signal }) => fetchEnclave(signal), refetchInterval: 60_000, refetchIntervalInBackground: false, retry: 1 });
}

export interface ServiceInfo {
  label: string;
  body: string;
}

/** The program accounts the status page lists, by the deployment's names. */
export const PROGRAM_LABELS: Record<string, string> = {
  tredio: "Tredio program",
  faucet: "USDC faucet",
};

/** What each service does, in plain words. */
export const SERVICES: Record<string, ServiceInfo> = {
  keeper: { label: "Keeper", body: "Opens each new Up/Down series and its book, settles expired ones, fills perp requests at the next report, liquidates unsafe positions, retires quiet trends and graduates full curves." },
  "market-maker": { label: "Market maker", body: "Tredio's own house account (labelled on chain) that quotes Up and Down on every listed book, so there is always a price." },
  sponsor: { label: "Sponsor", body: "Pays the fees and rent of Tredio transactions after checking and simulating each one, so nobody needs SOL to trade." },
  relayer: { label: "Sponsor", body: "Pays the fees and rent of Tredio transactions after checking and simulating each one, so nobody needs SOL to trade." },
  autopilot: { label: "Autopilot", body: "Runs Autopilot rules and copy trading around the clock, through each account's own capped session." },
  oracle: { label: "Oracle", body: "Measures attention from every source, collects the signers' signatures over each report and submits it to the registry." },
  indexer: { label: "Indexer", body: "Reads the programs' events from every Solana block into the history behind portfolios, leaderboards and trend stats." },
  activity: { label: "Demo traders", body: "The team's demo trading accounts, labelled on chain, that keep the markets moving on devnet." },
};

export const serviceInfo = (name: string): ServiceInfo =>
  SERVICES[name] ?? { label: name.replace(/[-_]/g, " ").replace(/^\w/, (c) => c.toUpperCase()), body: "A Tredio service." };
