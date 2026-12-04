import { ApiError } from "@/lib/api";
import { rateLimitMessage } from "@/lib/rate-limit";
import { isRateLimited } from "@/lib/solana/rpc";
import { SponsorError } from "@/lib/solana/sponsor";
import { CLUSTER } from "@/lib/config";
import { SignerChangedMessage, TxExpired, TxFailed } from "@/lib/solana/tx";
import { AccountNotFoundError, SessionExpiredError } from "./service";
import { SessionKeyUnsupported } from "./session-key";
import { WalletError, WalletRejected } from "./wallets";
import { PasskeyCancelled, PasskeyUnsupported } from "./webauthn";

/**
 * Plain words for every failure people can act on: the programs' errors (by name, from the
 * generated clients), the sponsor's refusals, the wallet's, the passkey's and the network's.
 */

const PROGRAM: Record<string, string> = {
  Paused: "This part of Tredio is paused for a moment. Nothing was spent.",
  NotAuthorized: "This device's session key is no longer on your account. Renew the session.",
  SessionExpired: "Your trading session ended. Renew it to keep trading without prompts.",
  ActionNotAllowed: "Your trading session is not allowed to do that.",
  DailyCapReached: "This would move more value today than your session allows (500 USDC a day, sales included). The allowance resets at midnight UTC.",
  BadGrant: "That session's limits are out of bounds.",
  InsufficientFunds: "Not enough USDC in your account for that. Deposit first.",
  InsufficientTokens: "You do not hold that many tokens.",
  ZeroAmount: "Enter an amount above zero.",
  WrongChallenge: "The passkey signed a different request. Try again.",
  BadAssertion: "The passkey's answer was not for Tredio's app, or did not confirm it was you (Face ID, a fingerprint or a PIN). Try again on Tredio's own site.",
  TicketExpired: "The sign-up ticket expired before the account opened. Try again.",
  WrongOwnerKind: "This account is owned by a passkey, so a wallet cannot sign for it.",
  IndexStale: "The attention index is between reports, so orders wait for the next one, usually within a minute. Nothing was spent.",
  RetiredTrend: "This trend is retired, so new trades on it are closed.",
  TrendNotActive: "This trend is no longer active, so new trades on it are closed.",
  SeriesClosed: "This series has closed for trading. It settles at the next report after its expiry.",
  BadOrder: "That order is not valid: prices run from 0.001 to 0.999 USDC and sizes in steps of 0.001.",
  BookFull: "This book has no room for another resting order right now. Try a price closer to the market, or an immediate order.",
  UnknownOrder: "That order is no longer on the book.",
  NotSettled: "This series has not settled yet.",
  NotSettleable: "This series waits for its settlement report.",
  AlreadySettled: "This series already settled.",
  BadLeverage: "Leverage runs from above 0 to 3x.",
  TooManyPositions: "This account holds the most open perp positions it can. Close one first.",
  NotOpen: "That position is not open.",
  NotPending: "Nothing is pending on that position.",
  NotYet: "The next report has not arrived yet.",
  Slippage: "The price moved past your limit before it filled, so nothing traded.",
  PriceImpact: "That trade would move the price more than 20%. Try a smaller amount.",
  CurveClosed: "This coin's curve is not taking trades right now.",
  InsufficientReserve: "The curve does not hold enough to pay that out.",
  SessionsFull: "Every session slot on this account is taken. Revoke a session in Settings first.",
  PositionNotEmpty: "That position still holds tokens.",
  WrongTokenAccount: "That withdrawal names another destination than the one approved. Start it again.",
  OrderInBand: "That order rests close enough to the market price, so it stays.",
  OpenPerps: "A perp position of the retired trend in this slot is still open.",
  DailyLimit: "This key drew today's most test USDC from the faucet. It refills at midnight UTC.",
  Overflow: "That amount is too large.",
  AccountNotInitialized: "Something this trade needs does not exist yet on chain. Try again in a moment.",
};

const RUNTIME: Array<[RegExp, string]> = [
  [/BlockhashNotFound|blockhash/i, "The network moved on before the transaction was sent. Try again."],
  [/InsufficientFundsForRent|insufficient lamports|AccountNotFound|prior credit/i, `Your wallet pays this fee itself and does not hold enough SOL for it. Add a little SOL to it${CLUSTER === "devnet" ? " (faucet.solana.com gives devnet SOL)" : ""} and try again.`],
  [/exceeded CUs|ComputationalBudgetExceeded/i, "The transaction ran out of compute. Try a smaller order."],
];

/** A program refusal in plain words. */
export function describeFailure(e: TxFailed): string {
  const name = e.failure?.name;
  if (name && PROGRAM[name]) return PROGRAM[name]!;
  const raw = e.failure?.raw ?? e.message;
  for (const [re, text] of RUNTIME) if (re.test(raw) || e.logs.some((l) => re.test(l))) return text;
  if (name) return `The program refused it (${name}). Nothing changed.`;
  return "The transaction failed, so nothing changed.";
}

export function describeError(e: unknown): string {
  if (e instanceof PasskeyCancelled || e instanceof WalletRejected) return e.message;
  if (e instanceof PasskeyUnsupported || e instanceof AccountNotFoundError || e instanceof WalletError || e instanceof SessionKeyUnsupported) return e.message;
  if (e instanceof SignerChangedMessage) return `${e.message} Nothing was sent.`;
  if (e instanceof SessionExpiredError) return "Your trading session ended. Renew it to keep trading without prompts.";
  if (e instanceof TxFailed) return describeFailure(e);
  if (e instanceof TxExpired) return e.message;
  if (e instanceof SponsorError) {
    if (e.status === 0) return "Tredio's sponsor could not be reached, so nothing was sent. Check your connection and try again.";
    if (e.status === 429) return rateLimitMessage(e.message, null);
    if (e.status === 503) return "Tredio's sponsor cannot pay for transactions right now. Try again in a little while.";
    // A wallet owner's wallet pays such an opening itself (tx.ts `execute`); a passkey owner has no SOL to.
    if (e.notSponsored && /already opened this USDC token account/.test(e.message)) return "Tredio's sponsor already opened that wallet's USDC account once for you, and it has been closed since. Withdraw to a wallet whose USDC account is open (any wallet opens it when it first receives USDC), or to another wallet.";
    if (e.notSponsored) return "Tredio's sponsor does not pay for this kind of transaction yet, and a passkey account holds no SOL to pay itself. A wallet account can do it now.";
    return `The sponsor refused this transaction: ${e.message}.`;
  }
  if (e instanceof ApiError) return e.message;
  if (isRateLimited(e)) return "Solana's RPC is busy right now, so nothing was sent. Try again in a few seconds.";
  const text = e instanceof Error ? e.message : "";
  if (/fetch failed|network ?error|failed to fetch|load failed|timed? ?out|HTTP error|Solana error #/i.test(text)) return "Solana could not be reached just now, so nothing was sent. Check your connection and try again.";
  return text ? `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? "" : "."}` : "Something went wrong.";
}
