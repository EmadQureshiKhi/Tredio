import { expect, test } from "@playwright/test";
import { ensureSol, installTestWallet, seed } from "./devnet";

/**
 * Paid signals on devnet, both sides. A leader's wallet account unlocks its caller identity, links
 * it to the trading account (the identity signs, the wallet approves), opens a channel and publishes
 * a signal, which the API commits on chain in a memo. A second wallet account buys early access:
 * one owner request withdraws the price, deposits it into the leader's account and carries the
 * access memo (the sponsor does not pay for memos, so that wallet pays the fee), and the API reads
 * the payment back and opens the channel's keys. Needs the API with SIGNALS_SECRET and
 * SIGNALS_MEMO_KEY, the sponsor, and E2E_FUNDER_KEYPAIR to give the buyer's wallet a little SOL.
 */

const shots = process.env.E2E_SHOTS ?? "test-results/live/shots";

async function connect(page: import("@playwright/test").Page) {
  await page.goto("/");
  await page.getByRole("button", { name: /Start trading|Sign in|Get started/ }).first().click();
  await page.locator('[data-wallet="E2E Wallet"]').click();
  await expect(page.getByTestId("account-address")).toBeVisible({ timeout: 90_000 });
  await page.keyboard.press("Escape");
}

test("a leader sells signals and another account buys early access", async ({ browser }) => {
  // The leader.
  const leaderPage = await (await browser.newContext()).newPage();
  await installTestWallet(leaderPage, seed("leader"));
  await connect(leaderPage);
  await leaderPage.goto("/settings#identity");
  const unlock = leaderPage.getByTestId("unlock-identity");
  if (await unlock.waitFor({ state: "visible", timeout: 10_000 }).then(() => true, () => false)) await unlock.click();
  await expect(leaderPage.getByTestId("identity-address")).toBeVisible({ timeout: 60_000 });
  const identity = (await leaderPage.getByTestId("identity-address").getAttribute("data-address")) ?? (await leaderPage.getByTestId("identity-address").innerText()).trim();
  expect(identity).toMatch(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
  if (!(await leaderPage.getByTestId("link-status").waitFor({ state: "visible", timeout: 5_000 }).then(() => true, () => false))) {
    await leaderPage.getByTestId("link-understood").check();
    await leaderPage.getByTestId("link-submit").click();
    await expect(leaderPage.getByTestId("link-status")).toBeVisible({ timeout: 60_000 });
  }

  await leaderPage.goto(`/c/${identity}`);
  await expect(leaderPage.getByTestId("account-button")).toBeVisible({ timeout: 60_000 });
  const open = leaderPage.getByTestId("signals-open");
  if (await open.waitFor({ state: "visible", timeout: 20_000 }).then(() => true, () => false)) {
    await open.click();
    const sheet = leaderPage.getByTestId("signal-channel-sheet");
    await sheet.getByTestId("channel-price").fill("1");
    await sheet.screenshot({ path: `${shots}/signal-channel-sheet.png` });
    await sheet.getByTestId("channel-save").click();
  }
  await expect(leaderPage.getByTestId("signals-publish")).toBeVisible({ timeout: 60_000 });
  await leaderPage.getByTestId("signals-publish").click();
  const publish = leaderPage.getByTestId("signal-publish-sheet");
  await expect(publish.getByTestId("signal-submit")).toBeEnabled({ timeout: 30_000 });
  await publish.screenshot({ path: `${shots}/signal-publish-sheet.png` });
  const before = await leaderPage.getByTestId("signal-row").count();
  await publish.getByTestId("signal-submit").click();
  await expect(leaderPage.getByTestId("signal-row")).toHaveCount(before + 1, { timeout: 90_000 });
  await leaderPage.screenshot({ path: `${shots}/signals-leader.png`, fullPage: true });

  // The buyer.
  const buyerPage = await (await browser.newContext()).newPage();
  const buyerWallet = await installTestWallet(buyerPage, seed("wallet"));
  test.skip(!(await ensureSol(buyerWallet, 0.02)), "set E2E_FUNDER_KEYPAIR to fund the buyer's wallet");
  await connect(buyerPage);
  await buyerPage.goto(`/c/${identity}`);
  // After a navigation the session restores from this device first; acting before that opens the sign-in sheet.
  await expect(buyerPage.getByTestId("account-button")).toBeVisible({ timeout: 60_000 });
  // Access lasts 30 days, so a buyer from an earlier run still holds it: the page says so and offers no purchase.
  const buy = buyerPage.getByTestId("signals-buy");
  const held = buyerPage.getByTestId("signals-access-active");
  await expect(buy.or(held)).toBeVisible({ timeout: 60_000 });
  if (await held.isVisible()) {
    await expect(buy).toHaveCount(0);
    console.log(`early access to ${identity} already held: ${await held.innerText()}`);
    return;
  }
  await buy.click();
  const access = buyerPage.getByTestId("signal-access-sheet");
  await access.screenshot({ path: `${shots}/signal-access-sheet.png` });
  await access.getByTestId("signal-buy").click();
  await expect(access.getByTestId("signal-access-done")).toBeVisible({ timeout: 120_000 });
  await access.screenshot({ path: `${shots}/signal-access-done.png` });
  console.log(`early access bought to ${identity}`);
});
