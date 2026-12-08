import { expect, test } from "@playwright/test";
import { band } from "../src/lib/trade/math";
import { clearCrossing, installTestWallet, liveSeries, makerOrder, seed } from "./devnet";
import { fetchFairParams } from "@tredio/sdk/browser";
import { rpc } from "../src/lib/solana/rpc";
import { DEPLOYMENT } from "../src/lib/config";
import type { Address } from "@solana/kit";

/**
 * Every trade a session key makes besides buying, on devnet, from the app: sell Up into a resting
 * bid, rest a post-only bid and cancel it, rest an ask that another account takes and collect the
 * proceeds from the book, open a perp, add margin and close it (each fills at the next report),
 * redeem any settled winnings, and buy and sell a trend's coin. A second account (its own wallet)
 * makes the other side. Needs the API, the sponsor, a live oracle and keeper.
 */

const shots = process.env.E2E_SHOTS ?? "test-results/live/shots";
const API = process.env.E2E_API_URL ?? "http://localhost:4000";

/** Whole tokens at `tick` (thousandths of a USDC) that lock at least 0.15 USDC: the program rests nothing under 0.10. */
const restTokens = (tick: number) => Math.max(2, Math.ceil(150 / tick));

test("a session sells, rests and cancels, collects, closes a perp and redeems", async ({ page }) => {
  await installTestWallet(page, seed("wallet"));
  const live = await liveSeries(420);
  test.skip(!live, "no open series with seven minutes left; start the oracle and keeper");
  const { identifier, series } = live!;
  const trend = (await (await fetch(`${API}/v1/trends/${encodeURIComponent(identifier)}`)).json()) as { trend: { index: number } };
  // The registry's own fair-value parameters, as the app prices with (not the bare constants).
  const fairParams = await fetchFairParams(rpc, DEPLOYMENT.accounts.registry as Address, "confirmed");
  const b = band("up", BigInt(Math.round(trend.trend.index * 1e6)), series.openingIndex, series.expiry - Math.floor(Date.now() / 1000), fairParams);
  const fair = b.fairTick;
  const cents = (tick: number) => (tick / 10).toFixed(1);

  await page.goto("/");
  await page.getByRole("button", { name: /Start trading|Sign in|Get started/ }).first().click();
  await page.locator('[data-wallet="E2E Wallet"]').click();
  await expect(page.getByTestId("account-address")).toBeVisible({ timeout: 90_000 });
  const account = await page.getByTestId("account-address").getAttribute("data-address");
  await page.keyboard.press("Escape");

  await page.goto(`/t/${encodeURIComponent(identifier)}`);
  const panel = page.getByTestId("trade-panel");
  // A fresh series' book is empty, so its depth ladder shows once an order rests.
  await expect(panel.getByTestId("pairs-toggle")).toBeVisible({ timeout: 60_000 });
  // Pairs to sell from.
  await panel.getByTestId("pairs-toggle").click();
  await panel.getByTestId("mint-amount").fill("12");
  await panel.getByTestId("mint-pairs").click();
  await expect(panel.getByTestId("pairs-tx")).toHaveAttribute("data-stage", /filled|final/, { timeout: 90_000 });

  // 1. Sell Up into a bid the other account rests a little under fair value.
  const bidTick = Math.max(2, fair - 15);
  await clearCrossing(seed("maker"), series, { side: "up", dir: "buy", tick: bidTick });
  await makerOrder(seed("maker"), series, { side: "up", dir: "buy", tick: bidTick, size: BigInt(Math.max(3, restTokens(bidTick))) * 1_000_000n, tif: "postOnly" });
  await page.reload();
  await expect(panel.getByTestId("depth-up")).toBeVisible({ timeout: 60_000 });
  await panel.getByRole("radio", { name: "Sell", exact: true }).click();
  await panel.getByTestId("outcome-side-up").click();
  await panel.getByTestId("outcome-amount").fill("2");
  await expect(panel.getByTestId("outcome-submit")).toBeEnabled({ timeout: 30_000 });
  await panel.getByTestId("outcome-submit").click();
  await expect(panel.getByTestId("outcome-tx")).toHaveAttribute("data-stage", /filled|final/, { timeout: 90_000 });
  console.log("sold Up into a resting bid");

  // 2. A post-only Up ask above fair value; the other account takes it with an IOC buy.
  await panel.getByRole("radio", { name: "Limit", exact: true }).click();
  const askTick = Math.min(998, fair + 20);
  const askTokens = restTokens(askTick);
  await clearCrossing(seed("maker"), series, { side: "up", dir: "sell", tick: askTick });
  await panel.getByTestId("outcome-limit-price").fill(cents(askTick));
  await panel.getByTestId("outcome-amount").fill(String(askTokens));
  await panel.getByTestId("outcome-limit-submit").click();
  await expect(panel.getByTestId("outcome-tx")).toHaveAttribute("data-stage", /filled|final/, { timeout: 90_000 });
  await makerOrder(seed("maker"), series, { side: "up", dir: "buy", tick: askTick, size: BigInt(askTokens) * 1_000_000n, tif: "ioc" });
  // The proceeds wait in this account's seat on the book: collect them.
  await page.reload();
  await expect(panel.getByTestId("book-collect")).toBeVisible({ timeout: 60_000 });
  await panel.getByTestId("book-collect").click();
  // An emptied seat has nothing left to collect: the button (and its inline status) go, and a toast confirms it.
  await expect(page.getByText("Collected from the book").first()).toBeVisible({ timeout: 90_000 });
  await expect(panel.getByTestId("book-collect")).toBeHidden({ timeout: 30_000 });
  console.log("collected a filled ask's proceeds");

  // 3. A post-only Up bid under fair value that rests; cancelled from the portfolio.
  await panel.getByRole("radio", { name: "Buy", exact: true }).click();
  await panel.getByRole("radio", { name: "Limit", exact: true }).click();
  await panel.getByTestId("outcome-side-up").click();
  const restTick = Math.max(2, fair - 40);
  await clearCrossing(seed("maker"), series, { side: "up", dir: "buy", tick: restTick });
  await panel.getByTestId("outcome-limit-price").fill(cents(restTick));
  await panel.getByTestId("outcome-amount").fill(String(restTokens(restTick)));
  await panel.getByTestId("outcome-limit-submit").click();
  await expect(panel.getByTestId("outcome-tx")).toHaveAttribute("data-stage", /filled|final/, { timeout: 90_000 });
  await expect(panel.getByTestId("open-orders")).toBeVisible({ timeout: 60_000 });
  await panel.screenshot({ path: `${shots}/panel-open-order.png` });
  await page.goto("/portfolio");
  const order = page.getByTestId("order-row").first();
  await expect(order).toBeVisible({ timeout: 60_000 });
  const orders = await page.getByTestId("order-row").count();
  await order.getByTestId("cancel-order").click();
  await expect(page.getByTestId("order-row")).toHaveCount(orders - 1, { timeout: 90_000 });
  console.log("cancelled a resting bid");

  // 4. A perp: open it (fills at the next report), add margin, close it (fills at the next report).
  await page.goto(`/t/${encodeURIComponent(identifier)}`);
  await panel.getByRole("radio", { name: "Perp", exact: true }).click();
  // Count this account's positions on the trend once the list has loaded (earlier runs may have left some open).
  await expect(panel.getByTestId("perp-positions")).toHaveAttribute("data-state", "loaded", { timeout: 60_000 });
  const before = await panel.getByTestId("perp-position").count();
  await panel.getByTestId("perp-margin").fill("3");
  await panel.getByTestId("perp-submit").click();
  await expect(panel.getByTestId("perp-tx")).toHaveAttribute("data-stage", /filled|final/, { timeout: 90_000 });
  const position = panel.getByTestId("perp-position").last();
  await expect(panel.getByTestId("perp-position")).toHaveCount(before + 1, { timeout: 60_000 });
  await expect(position).toHaveAttribute("data-state", "open", { timeout: 300_000 });
  await position.getByTestId("perp-add").click();
  await position.getByTestId("perp-add-margin").fill("1");
  await position.getByRole("button", { name: /^Add / }).click();
  await expect(position.getByTestId("perp-position-tx")).toHaveAttribute("data-stage", /filled|final/, { timeout: 90_000 });
  console.log("added margin to an open perp");
  await position.getByTestId("perp-close").click();
  await expect(position.getByTestId("perp-position-tx")).toHaveAttribute("data-stage", /filled|final/, { timeout: 90_000 });
  await expect(panel.getByTestId("perp-position")).toHaveCount(before, { timeout: 300_000 });
  console.log("closed the perp at the next report");

  // 5. Winnings of any settled series this account holds.
  await page.goto("/portfolio");
  await expect(page.getByTestId("outcome-section")).toBeVisible({ timeout: 60_000 });
  const redeem = page.getByTestId("redeem-winnings").first();
  if (await redeem.waitFor({ state: "visible", timeout: 10_000 }).then(() => true, () => false)) {
    await redeem.click();
    await expect(page.getByTestId("redeem-tx").first()).toHaveAttribute("data-stage", /filled|final/, { timeout: 90_000 });
    console.log("redeemed settled winnings");
  } else console.log("no settled winnings to redeem");
  await page.screenshot({ path: `${shots}/portfolio-after-trades.png`, fullPage: true });
  console.log(`trades done for ${account}`);
});

test("a session buys and sells a trend's coin on its curve", async ({ page }) => {
  await installTestWallet(page, seed("wallet"));
  const live = await liveSeries(0);
  test.skip(!live, "no live trend");
  await page.goto("/");
  await page.getByRole("button", { name: /Start trading|Sign in|Get started/ }).first().click();
  await page.locator('[data-wallet="E2E Wallet"]').click();
  await expect(page.getByTestId("account-address")).toBeVisible({ timeout: 90_000 });
  await page.keyboard.press("Escape");
  await page.goto(`/t/${encodeURIComponent(live!.identifier)}`);
  const panel = page.getByTestId("trade-panel");
  await panel.getByRole("radio", { name: "Coin", exact: true }).click();
  const coinAmount = panel.getByTestId("coin-amount");
  await expect(coinAmount).toBeVisible({ timeout: 60_000 });
  await coinAmount.fill("1");
  await expect(panel.getByTestId("coin-submit")).toBeEnabled({ timeout: 30_000 });
  await panel.getByTestId("coin-submit").click();
  await expect(panel.getByTestId("coin-tx")).toHaveAttribute("data-stage", /filled|final/, { timeout: 90_000 });
  console.log("bought the trend's coin");
  await panel.getByRole("radio", { name: "Sell", exact: true }).click();
  // A coin is worth a few millionths of a USDC early on the curve: sell 100,000 (well under what 1 USDC bought).
  await panel.getByTestId("coin-amount").fill("100000");
  await expect(panel.getByTestId("coin-submit")).toBeEnabled({ timeout: 30_000 });
  await panel.getByTestId("coin-submit").click();
  await expect(panel.getByTestId("coin-tx")).toHaveAttribute("data-stage", /filled|final/, { timeout: 90_000 });
  console.log("sold the trend's coin");
  await panel.screenshot({ path: `${shots}/panel-coin-traded.png` });
});
