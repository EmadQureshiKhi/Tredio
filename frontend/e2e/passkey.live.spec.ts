import { expect, test } from "@playwright/test";
import { DEPLOYMENT } from "../src/lib/config";
import { addressOf, liveSeries, recordAccount, seed } from "./devnet";

/**
 * A passkey's whole path on devnet, with Chromium's virtual authenticator: create the passkey and
 * the account (the sponsor opens it with the API's ticket and the passkey's first request, a
 * session, verified on chain by the secp256r1 precompile), draw and deposit faucet USDC, mint pairs
 * from the session, check its PRF output put the private keys on this device, revoke the session
 * with the passkey, and renew it.
 *
 * The program accepts assertions only for its relying party, so the page runs at
 * http://app.<rp id>:<port>: the test browser maps that name to this machine and treats it as a
 * secure origin. Nothing outside the test browser changes. Against the live site
 * (E2E_BASE_URL=https://app.tredio.bid) it runs there as it is.
 */

const base = new URL(process.env.E2E_BASE_URL ?? "http://localhost:3000");
const rpId = DEPLOYMENT.params.passkeyRpId;
// The live site already runs under the passkey domain (https://app.tredio.bid): use it as it is.
const hosted = base.hostname === rpId || base.hostname.endsWith(`.${rpId}`);
const host = `app.${rpId}`;
const origin = hosted ? base.origin : `http://${host}:${base.port || "80"}`;
const shots = process.env.E2E_SHOTS ?? "test-results/live/shots";

test.use({
  baseURL: origin,
  launchOptions: {
    ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}),
    args: hosted ? [] : [`--host-resolver-rules=MAP ${host} 127.0.0.1`, `--unsafely-treat-insecure-origin-as-secure=${origin}`],
  },
});

test("a passkey opens an account, trades from its session, revokes and renews it", async ({ page }) => {
  const live = await liveSeries(240);
  test.skip(!live, "no open series with four minutes left; start the oracle and keeper");
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable", { enableUI: false });
  await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", ctap2Version: "ctap2_1", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true, hasPrf: true } } as never);

  await page.goto("/");
  await page.getByRole("button", { name: /Start trading|Sign in|Get started/ }).first().click();
  await page.getByTestId("create-account").click();
  await expect(page.getByTestId("account-address")).toBeVisible({ timeout: 120_000 });
  recordAccount((await page.getByTestId("account-address").getAttribute("data-address"))!);
  await page.keyboard.press("Escape");

  await page.goto("/deposit");
  await page.getByTestId("faucet-claim").click();
  await expect(page.getByTestId("faucet-tx")).toHaveAttribute("data-stage", /filled|final/, { timeout: 90_000 });

  await page.goto(`/t/${encodeURIComponent(live!.identifier)}`);
  const panel = page.getByTestId("trade-panel");
  await panel.getByTestId("pairs-toggle").click();
  await panel.getByTestId("mint-amount").fill("3");
  await panel.getByTestId("mint-pairs").click();
  await expect(panel.getByTestId("pairs-tx")).toHaveAttribute("data-stage", /filled|final/, { timeout: 90_000 });

  // The passkey's PRF output brought the caller key and notes key to this device at sign-up.
  await page.goto("/settings");
  await expect(page.getByTestId("settings-account").getByText("On this device", { exact: true })).toBeVisible({ timeout: 30_000 });

  // The passkey revokes this device's session: trading stops until it renews.
  await page.locator('[data-testid="session-row"][data-mine="true"]').getByTestId("revoke-session").click();
  await page.getByRole("button", { name: /Renew session|Sign in/ }).first().click();
  await page.getByTestId("renew-session").click();
  await expect(page.getByTestId("account-address")).toBeVisible({ timeout: 120_000 });
  await page.keyboard.press("Escape");
  await expect(page.locator('[data-testid="session-row"][data-mine="true"]')).toBeVisible();
  await page.screenshot({ path: `${shots}/passkey-settings.png`, fullPage: true });

  // The passkey approves a withdrawal to any address.
  await page.getByTestId("withdraw-to").fill(addressOf(seed("maker")));
  await page.getByTestId("withdraw-amount").fill("1");
  await page.getByTestId("withdraw-submit").click();
  await expect(page.getByTestId("settings-account").getByTestId("tx-status").last()).toHaveAttribute("data-stage", /filled|final/, { timeout: 90_000 });

  // A new device: sign out, forget the remembered passkey, and sign in again; the account is found from the signature.
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByText("Signed out", { exact: true })).toBeVisible();
  await page.evaluate(() => localStorage.removeItem("tredio.passkeys"));
  await page.goto("/");
  await page.getByRole("button", { name: /Start trading|Sign in|Get started/ }).first().click();
  await page.getByTestId("sign-in").click();
  await expect(page.getByTestId("account-address")).toBeVisible({ timeout: 120_000 });
});
