import { expect, test } from "@playwright/test";
import { installTestWallet, seed } from "./devnet";

/**
 * Autopilot from a wallet account on devnet: grant Autopilot's executor key a capped session on
 * chain (one wallet signature), follow a trader with caps the wallet approves, pause and resume the
 * follow (resuming asks the owner again), unfollow, build a rule, backtest it and enable it (the
 * owner approves exactly that rule), stop it, and revoke the access on chain. Needs the API with
 * AUTOPILOT_SESSION_KEY and the indexer's trade history, and the sponsor.
 */

const shots = process.env.E2E_SHOTS ?? "test-results/live/shots";

test("a wallet grants Autopilot access, copies a trader, runs a rule and revokes the access", async ({ page }) => {
  await installTestWallet(page, seed("wallet"));
  await page.goto("/");
  await page.getByRole("button", { name: /Start trading|Sign in|Get started/ }).first().click();
  await page.locator('[data-wallet="E2E Wallet"]').click();
  await expect(page.getByTestId("account-address")).toBeVisible({ timeout: 90_000 });
  const account = await page.getByTestId("account-address").getAttribute("data-address");
  await page.keyboard.press("Escape");

  // Grant: the API records the request, the wallet signs GrantSession, the API confirms it on chain.
  await page.goto("/copy");
  const card = page.getByTestId("grant-card").filter({ visible: true }).first();
  await expect(card).toHaveAttribute("data-state", /none|revoked|expired|active/, { timeout: 60_000 });
  if ((await card.getAttribute("data-state")) === "active") {
    // A previous run left access on: revoke it first so the grant runs from the start.
    await card.getByTestId("grant-open").click();
    await page.getByTestId("grant-revoke").click();
    await expect(card).toHaveAttribute("data-state", "revoked", { timeout: 90_000 });
    await page.keyboard.press("Escape");
  }
  await card.getByTestId("grant-open").click();
  const sheet = page.getByTestId("grant-sheet");
  // Every test run signs in as a new device, which takes a session slot: when all four are taken,
  // the sheet offers the keys to revoke (the wallet signs each), and the grant needs one free.
  const full = sheet.getByTestId("grant-slots-full");
  if (await full.waitFor({ state: "visible", timeout: 10_000 }).then(() => true, () => false)) {
    await sheet.screenshot({ path: `${shots}/grant-slots-full.png` });
    await full.locator('[data-testid="session-row"]:not([data-mine])').first().getByTestId("revoke-session").click();
    await expect(full).toBeHidden({ timeout: 90_000 });
  }
  await sheet.getByTestId("grant-cap").fill("50");
  await sheet.screenshot({ path: `${shots}/grant-sheet.png` });
  await sheet.getByTestId("grant-give").click();
  await expect(card).toHaveAttribute("data-state", "active", { timeout: 120_000 });
  await page.screenshot({ path: `${shots}/copy-granted.png`, fullPage: true });

  // Follow the first trader with the default caps; the wallet signs the approval message.
  const leader = page.getByTestId("leader-card").filter({ has: page.getByTestId("follow-leader") }).first();
  await expect(leader).toBeVisible({ timeout: 60_000 });
  await leader.getByTestId("follow-leader").click();
  const follow = page.getByTestId("follow-sheet");
  await expect(follow.getByTestId("caps-explainer")).toBeVisible();
  await follow.screenshot({ path: `${shots}/follow-sheet.png` });
  await follow.getByTestId("follow-submit").click();
  const row = page.getByTestId("follow-row").first();
  await expect(row).toHaveAttribute("data-status", "active", { timeout: 60_000 });
  await page.screenshot({ path: `${shots}/copy-following.png`, fullPage: true });

  // Pausing never prompts; resuming asks the owner again.
  await row.getByTestId("follow-pause").click();
  await expect(row).toHaveAttribute("data-status", "paused", { timeout: 30_000 });
  await row.getByTestId("follow-resume").click();
  await expect(row).toHaveAttribute("data-status", "active", { timeout: 60_000 });
  await row.getByTestId("follow-stop").click();
  await row.getByTestId("follow-stop").click();
  await expect(page.getByTestId("follow-row")).toHaveCount(0, { timeout: 30_000 });

  // A rule: the builder starts on a live trend; backtest it, then enable it (one approval).
  await page.goto("/autopilot/new");
  await expect(page.getByTestId("rule-form")).toBeVisible({ timeout: 60_000 });
  await page.getByTestId("run-backtest").click();
  await expect(page.getByTestId("backtest-result")).toBeVisible({ timeout: 120_000 });
  await page.screenshot({ path: `${shots}/rule-backtested.png`, fullPage: true });
  await page.getByTestId("rule-enable").click();
  await page.waitForURL(/\/autopilot\/\d+$/, { timeout: 90_000 });
  await expect(page.getByTestId("rule-status")).toContainText(/Running|Enabled|Watching/i, { timeout: 30_000 });
  await page.screenshot({ path: `${shots}/rule-running.png`, fullPage: true });
  await page.getByTestId("rule-stop").click();
  await page.getByTestId("rule-stop").click();
  await expect(page.getByTestId("rule-status")).toContainText(/Stopped/i, { timeout: 30_000 });

  // Revoke on chain: the wallet signs RevokeSession.
  await page.goto("/autopilot");
  const card2 = page.getByTestId("grant-card").filter({ visible: true }).first();
  await expect(card2).toHaveAttribute("data-state", "active", { timeout: 60_000 });
  await card2.getByTestId("grant-open").click();
  await page.getByTestId("grant-revoke").click();
  await expect(card2).toHaveAttribute("data-state", "revoked", { timeout: 90_000 });
  console.log(`autopilot flow done for ${account}`);
});
