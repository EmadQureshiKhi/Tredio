import { expect, test } from "@playwright/test";
import type { Address } from "@solana/kit";
import { band } from "../src/lib/trade/math";
import { readPosition } from "../src/lib/trade/reads";
import { clearCrossing, installTestWallet, liveSeries, restAsk, seed } from "./devnet";
import { fetchFairParams } from "@tredio/sdk/browser";
import { rpc } from "../src/lib/solana/rpc";
import { DEPLOYMENT } from "../src/lib/config";

/**
 * A wallet's whole path on devnet: connect a Wallet Standard wallet (one signature opens the
 * sponsored trading account and grants this device a session), draw faucet USDC and deposit it,
 * mint pairs and buy Up against a resting ask, request a perp that fills at the next report, see it
 * all in the portfolio, withdraw, and close the perp (this account is the trades spec's too, and the
 * program holds an account to 32 open perps). Nothing here holds SOL; the sponsor pays every fee.
 */

const shots = process.env.E2E_SHOTS ?? "test-results/live/shots";

test("a wallet opens an account, funds it and trades every market without a prompt", async ({ page }) => {
  const wallet = await installTestWallet(page, seed("wallet"));
  const live = await liveSeries(300);
  test.skip(!live, "no open series with five minutes left; start the oracle and keeper");
  const { identifier, series } = live!;

  // Connect: one wallet signature opens the account and grants the session.
  await page.goto("/");
  await page.getByRole("button", { name: /Start trading|Sign in|Get started/ }).first().click();
  await page.locator('[data-wallet="E2E Wallet"]').click();
  await expect(page.getByTestId("account-address")).toBeVisible({ timeout: 90_000 });
  const account = await page.getByTestId("account-address").getAttribute("data-address");
  expect(account).toBeTruthy();
  expect(account).not.toBe(wallet);
  await page.keyboard.press("Escape");

  // Faucet USDC, drawn by the session key and deposited in one transaction.
  await page.goto("/deposit");
  await page.getByTestId("faucet-claim").click();
  await expect(page.getByTestId("faucet-tx")).toHaveAttribute("data-stage", /filled|final/, { timeout: 90_000 });
  await expect(page.getByTestId("deposit-balance")).not.toHaveText("0.00");
  await page.screenshot({ path: `${shots}/deposit-funded.png`, fullPage: true });

  // The trend: mint pairs, then buy Up against the resting ask (IOC within the band).
  await page.goto(`/t/${encodeURIComponent(identifier)}`);
  const panel = page.getByTestId("trade-panel");
  await expect(panel.getByTestId("depth-up")).toBeVisible();
  await panel.getByTestId("pairs-toggle").click();
  // The account persists across runs (e2e/.state), so it may already hold Up from this series: what
  // it holds comes from the chain, and the panel must show it before the mint (it loads after the page).
  const upHeld = async () => ((await panel.getByTestId("holding-up").count()) ? Number(await panel.getByTestId("holding-up").textContent()) : 0);
  const upBefore = Number((await readPosition(account as Address, series.id)).up) / 1e6;
  // The panel shows two decimals, so a holding matches within a cent.
  const shows = (want: number) => async () => Math.abs((await upHeld()) - want) <= 0.0101;
  await expect.poll(shows(upBefore), { timeout: 30_000 }).toBe(true);
  await panel.getByTestId("mint-amount").fill("5");
  await panel.getByTestId("mint-pairs").click();
  await expect(panel.getByTestId("pairs-tx")).toHaveAttribute("data-stage", /filled|final/, { timeout: 90_000 });
  await expect.poll(shows(upBefore + 5), { timeout: 60_000 }).toBe(true);

  // A second account rests an Up ask a little under the attention-implied value, so it stays inside
  // the session band even if the next report moves the index before the buy lands. It rests right
  // before the buy: the team's demo traders trade the same books and take a cheap ask within minutes.
  const trend = (await (await fetch(`${process.env.E2E_API_URL ?? "http://localhost:4000"}/v1/trends/${encodeURIComponent(identifier)}`)).json()) as { trend: { index: number; updatedAt: number } };
  // The registry's own fair-value parameters, as the app prices with (not the bare constants).
  const fairParams = await fetchFairParams(rpc, DEPLOYMENT.accounts.registry as Address, "confirmed");
  const b = band("up", BigInt(Math.round(trend.trend.index * 1e6)), series.openingIndex, series.expiry - Math.floor(Date.now() / 1000), fairParams);
  const askTick = Math.max(2, b.fairTick - 10);
  // Bids at or above the tick (the demo traders bid near fair value) would make the post-only ask cross and skip.
  await clearCrossing(seed("maker"), series, { side: "up", dir: "sell", tick: askTick });
  await restAsk(seed("maker"), series, askTick, 20_000_000n);
  await panel.getByTestId("outcome-amount").fill("2");
  await expect(panel.getByTestId("outcome-submit")).toBeEnabled();
  await panel.getByTestId("outcome-submit").click();
  await expect(panel.getByTestId("outcome-tx")).toHaveAttribute("data-stage", /filled|final/, { timeout: 90_000 });
  await page.screenshot({ path: `${shots}/trend-bought.png`, fullPage: true });
  await panel.screenshot({ path: `${shots}/panel-market.png` });
  await panel.getByRole("radio", { name: "Limit" }).click();
  await panel.screenshot({ path: `${shots}/panel-limit.png` });
  await panel.getByRole("radio", { name: "Market" }).click();

  // A perp request: it fills at the next oracle report.
  await panel.getByRole("radio", { name: "Perp" }).click();
  await expect(panel.getByTestId("perp-positions")).toHaveAttribute("data-state", "loaded", { timeout: 60_000 });
  const perpsBefore = await panel.getByTestId("perp-position").count();
  await panel.getByTestId("perp-margin").fill("5");
  await panel.getByTestId("perp-submit").click();
  await expect(panel.getByTestId("perp-tx")).toHaveAttribute("data-stage", /filled|final/, { timeout: 90_000 });
  await expect(panel.getByTestId("perp-position")).toHaveCount(perpsBefore + 1, { timeout: 60_000 });
  await expect(panel.getByTestId("perp-position").last()).toHaveAttribute("data-state", "open", { timeout: 240_000 });
  await panel.screenshot({ path: `${shots}/panel-perp.png` });
  await panel.getByRole("radio", { name: "Coin" }).click();
  await page.waitForTimeout(1500);
  await panel.screenshot({ path: `${shots}/panel-coin.png` });

  // The portfolio shows the pairs, the Up bought, the perp and this device's session.
  await page.goto("/portfolio");
  await expect(page.getByTestId("outcome-row").first()).toBeVisible();
  await expect(page.getByTestId("perp-position").first()).toBeVisible();
  await expect(page.locator('[data-testid="session-row"][data-mine="true"]')).toBeVisible();
  await page.screenshot({ path: `${shots}/portfolio.png`, fullPage: true });

  // A withdrawal goes back to the owning wallet; the wallet signs it.
  await page.goto("/settings");
  await page.getByTestId("withdraw-amount").fill("1");
  await page.getByTestId("withdraw-submit").click();
  await expect(page.getByTestId("settings-account").getByTestId("tx-status").last()).toHaveAttribute("data-stage", /filled|final/, { timeout: 90_000 });

  // The perp closes at the next report, so runs do not pile positions up on this account.
  await page.goto(`/t/${encodeURIComponent(identifier)}`);
  await panel.getByRole("radio", { name: "Perp", exact: true }).click();
  await expect(panel.getByTestId("perp-position")).toHaveCount(perpsBefore + 1, { timeout: 60_000 });
  const perp = panel.getByTestId("perp-position").last();
  await perp.getByTestId("perp-close").click();
  await expect(perp.getByTestId("perp-position-tx")).toHaveAttribute("data-stage", /filled|final/, { timeout: 90_000 });
  await expect(panel.getByTestId("perp-position")).toHaveCount(perpsBefore, { timeout: 300_000 });
});
