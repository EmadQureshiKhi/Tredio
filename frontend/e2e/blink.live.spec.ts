import { expect, test } from "@playwright/test";
import type { Address } from "@solana/kit";
import { pdas } from "@tredio/sdk/browser";
import { ensureSol, feePayerOf, installTestWallet, liveSeries, recordAccount, seed } from "./devnet";

/**
 * A trend's Blink in the app's viewer, as anyone with a Solana wallet uses it: the action's card and
 * buttons, a wallet chosen on the spot, one transaction the wallet signs and pays for (which opens its
 * Tredio account and draws test USDC when it needs to, then buys Up), the card the action answers once
 * it lands, then a 2x long from the form. Needs E2E_FUNDER_KEYPAIR for the wallet's devnet SOL and the
 * API's Blink routes (E2E_API_URL).
 */

const shots = process.env.E2E_SHOTS ?? "test-results/live/shots";

test("a wallet trades a trend from its Blink: it signs and pays one transaction, and the card says what it holds", async ({ page }) => {
  const s = seed("blink");
  const wallet = await installTestWallet(page, s);
  test.skip(!(await ensureSol(wallet, 0.03)), "set E2E_FUNDER_KEYPAIR to fund the test wallet");
  const live = await liveSeries(300);
  test.skip(!live, "no open series with five minutes left; start the oracle and keeper");
  recordAccount(await pdas.walletAccount(wallet as Address));

  await page.goto(`/blink/${live!.identifier}`);
  await expect(page.getByTestId("blink-title")).toContainText("attention", { timeout: 60_000 });
  await page.getByRole("button", { name: /^Up \d+ USDC$/ }).click();
  // No wallet yet: the viewer asks for one, then carries on with the trade.
  await page.locator('[data-wallet="E2E Wallet"]').click();
  await expect(page.getByTestId("blink-title")).toHaveText(/^(You hold [\d.,]+ Up|Nothing filled)$/, { timeout: 120_000 });
  await page.screenshot({ path: `${shots}/blink-bought.png` });
  const href = await page.getByTestId("blink-signature").getAttribute("href");
  const signature = /tx\/([1-9A-HJ-NP-Za-km-z]+)/.exec(href ?? "")?.[1];
  expect(signature).toBeTruthy();
  // The wallet paid: Tredio's sponsor signs nothing for a Blink.
  expect(await feePayerOf(signature!)).toBe(wallet);
  console.log(`blink buy, paid by the wallet: ${signature}`);

  // A 2x long from the form, with the account the first trade left.
  await page.getByRole("button", { name: "Trade again" }).click();
  await page.getByLabel("Up, Down, Long or Short").selectOption("long");
  await page.getByLabel(/^USDC/).fill("2");
  await page.getByRole("button", { name: "Trade", exact: true }).click();
  await expect(page.getByTestId("blink-title")).toHaveText(/^Long 2x (requested|open)$/, { timeout: 120_000 });
  await page.screenshot({ path: `${shots}/blink-long.png` });

  // The same wallet in the app: the account the Blink opened is its account, and one approval adds the session.
  await page.goto("/");
  await page.getByRole("button", { name: /Start trading|Sign in|Get started/ }).first().click();
  await page.locator('[data-wallet="E2E Wallet"]').click();
  await expect(page.getByTestId("account-address")).toBeVisible({ timeout: 90_000 });
  expect(await page.getByTestId("account-address").getAttribute("data-address")).toBe(await pdas.walletAccount(wallet as Address));
});
