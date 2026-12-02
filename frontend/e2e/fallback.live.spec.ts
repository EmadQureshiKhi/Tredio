import { expect, test } from "@playwright/test";
import type { Address } from "@solana/kit";
import { pdas } from "@tredio/sdk/browser";
import { DEPLOYMENT } from "../src/lib/config";
import { rpc } from "../src/lib/solana/rpc";
import { ensureSol, feePayerOf, installTestWallet, seed } from "./devnet";

const SPONSOR = DEPLOYMENT.roles.sponsor;

/**
 * The wallet paying for itself on devnet, the two ways it happens: a wallet that changes the
 * transaction it is asked to co-sign (here it appends a compute-budget instruction, as wallets that
 * add priority fees or guard instructions do), and a sponsor that cannot pay right now. Either way
 * the app says so in one line, the wallet signs the rebuilt transaction and pays the fee, and the
 * request goes through. Needs E2E_FUNDER_KEYPAIR (a devnet keypair file with SOL) to fund the test
 * wallets with a little SOL.
 */

const shots = process.env.E2E_SHOTS ?? "test-results/live/shots";

/** The newest transaction that touched `address`. */
async function newest(address: string): Promise<string> {
  const [s] = await rpc.getSignaturesForAddress(address as Address, { limit: 1, commitment: "confirmed" }).send();
  if (!s) throw new Error(`no transactions for ${address}`);
  return s.signature;
}

test("a wallet that sets its own priority fee is still sponsored, and the account opens", async ({ page }) => {
  const s = seed("fee-setter");
  const wallet = await installTestWallet(page, s, { changes: "fee" });
  const account = await pdas.walletAccount(wallet as Address);

  await page.goto("/");
  await page.getByRole("button", { name: /Start trading|Sign in|Get started/ }).first().click();
  await page.locator('[data-wallet="E2E Fee Setter"]').click();
  await expect(page.getByTestId("account-address")).toBeVisible({ timeout: 120_000 });
  expect(await page.getByTestId("account-address").getAttribute("data-address")).toBe(account);
  await expect(page.getByText("Your wallet pays this fee")).toHaveCount(0);
  const sig = await newest(account);
  expect(await feePayerOf(sig)).toBe(SPONSOR);
  console.log(`wallet set its own priority fee, sponsor paid: ${sig}`);
});

test("a wallet that adds its own instruction pays the fee itself, and the account opens", async ({ page }) => {
  const s = seed("guard");
  const wallet = await installTestWallet(page, s, { changes: "guard" });
  test.skip(!(await ensureSol(wallet, 0.03)), "set E2E_FUNDER_KEYPAIR to fund the test wallet");
  const account = await pdas.walletAccount(wallet as Address);

  await page.goto("/");
  await page.getByRole("button", { name: /Start trading|Sign in|Get started/ }).first().click();
  await page.locator('[data-wallet="E2E Guard"]').click();
  // The wallet changed the sponsored transaction beyond its fee: the app says the wallet pays, and asks once more.
  await expect(page.getByText("Your wallet pays this fee").first()).toBeVisible({ timeout: 90_000 });
  await page.screenshot({ path: `${shots}/fallback-notice.png` });
  await expect(page.getByTestId("account-address")).toBeVisible({ timeout: 90_000 });
  expect(await page.getByTestId("account-address").getAttribute("data-address")).toBe(account);
  const sig = await newest(account);
  expect(await feePayerOf(sig)).toBe(wallet);
  console.log(`changed message, wallet paid: ${sig}`);
  await page.screenshot({ path: `${shots}/fallback-opened.png` });
});

test("when the sponsor cannot pay, a wallet owner's withdrawal goes out with the wallet paying", async ({ page }) => {
  const wallet = await installTestWallet(page, seed("wallet"));
  test.skip(!(await ensureSol(wallet, 0.02)), "set E2E_FUNDER_KEYPAIR to fund the test wallet");
  const account = await pdas.walletAccount(wallet as Address);

  await page.goto("/");
  await page.getByRole("button", { name: /Start trading|Sign in|Get started/ }).first().click();
  await page.locator('[data-wallet="E2E Wallet"]').click();
  await expect(page.getByTestId("account-address")).toBeVisible({ timeout: 90_000 });
  await page.keyboard.press("Escape");

  // From here the sponsor answers 503, as it does when it is over its budget or out of SOL.
  await page.route("**/v1/sponsor", (r) => r.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "the sponsor is over its budget" }) }));
  await page.goto("/settings");
  await page.getByTestId("withdraw-amount").fill("1");
  await page.getByTestId("withdraw-submit").click();
  await expect(page.getByText("Your wallet pays this fee").first()).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId("settings-account").getByTestId("tx-status").last()).toHaveAttribute("data-stage", /filled|final/, { timeout: 90_000 });
  const sig = await newest(account);
  expect(await feePayerOf(sig)).toBe(wallet);
  console.log(`sponsor down, wallet paid: ${sig}`);
});
