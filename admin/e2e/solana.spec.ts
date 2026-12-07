import { expect, test } from "@playwright/test";
import { AdminApi, tokenStatus } from "./support/backend";
import { SESSION_KEY, signInAsAdmin, storedSession } from "./support/session";
import { adminKey, installTestWallet, strangerKey } from "./support/wallet";

const api = new AdminApi(adminKey());
const SHOTS = process.env.ADMIN_SHOTS_DIR;

/**
 * The console on Solana against a real backend reading devnet: sign-in by a wallet signature, the
 * oracle's signer set and its reports checked on chain, the fleet and the sponsor's budget, and
 * retiring a trend (a rotation in the backend's database; the chain changes only once the oracle
 * stops reporting it, and the test calls it off again).
 */

test("signs in with a Solana wallet, refuses one not on the list, and signing out revokes the token", async ({ page, browser }) => {
  await signInAsAdmin(page, "/system");
  await expect(page.getByTestId("session-account")).toContainText(adminKey().address.slice(0, 4));
  const stored = JSON.parse((await storedSession(page))!) as { token: string; account: string };
  expect(stored.account).toBe(adminKey().address);
  expect((await tokenStatus(stored.token)).status).toBe(200);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: "Sign in to Tredio admin" })).toBeVisible();
  await expect.poll(async () => (await tokenStatus(stored.token)).status).toBe(401);

  // A wallet the backend does not list gets a clear refusal and no session.
  const other = await browser.newPage();
  const stranger = strangerKey();
  await installTestWallet(other, stranger);
  await other.goto("/system");
  await other.getByRole("button", { name: "Connect E2E Wallet" }).click();
  await expect(other.getByTestId("connected-address")).toContainText(stranger.address.slice(0, 4));
  await other.getByRole("button", { name: "Sign in with this wallet" }).click();
  await expect(other.getByText("This account is not an admin")).toBeVisible();
  expect(await other.evaluate((k) => sessionStorage.getItem(k), SESSION_KEY)).toBeNull();
  await other.close();
});

test("the oracle page shows the registry's signer set and its reports, each checked over the exact bytes", async ({ page }) => {
  const v = await api.oracle();
  expect(v.signers.length).toBeGreaterThanOrEqual(v.threshold);
  await signInAsAdmin(page, "/oracle");
  await expect(page.getByRole("heading", { name: "Oracle", level: 1 })).toBeVisible();
  await expect(page.getByTestId("oracle-tiles")).toContainText(`${v.threshold} of ${v.signers.length}`);
  await expect(page.getByTestId("signer")).toHaveCount(v.signers.length);
  for (const s of v.signers) await expect(page.getByTestId("signer-set")).toContainText(`${s.slice(0, 4)}…${s.slice(-4)}`);
  const rows = page.getByTestId("report-row");
  await expect(rows).toHaveCount(v.reports.length);
  expect(v.reports.length).toBeGreaterThan(0);
  // On devnet every report the registry accepted verifies here too.
  expect(v.reports.every((r) => r.ok && r.signers.length >= v.threshold)).toBe(true);
  await expect(rows.first()).toContainText("Verified");
  const link = rows.first().getByRole("link");
  await expect(link).toHaveAttribute("href", new RegExp(`explorer\\.solana\\.com/tx/${v.reports[0]!.signature}\\?cluster=devnet`));
  if (v.listings.length > 0) await expect(page.getByTestId("listing-row").first()).toContainText(v.listings[0]!.identifier);
});

test("the fleet page lists every service key with its SOL and the sponsor's budget", async ({ page }) => {
  const r = await api.system();
  const sponsor = r.services.find((s) => s.name === "sponsor");
  expect(sponsor?.wallets[0]?.address).toBeTruthy();
  await signInAsAdmin(page, "/fleet");
  await expect(page.getByRole("heading", { name: "Fleet", level: 1 })).toBeVisible();
  const card = page.getByTestId("sponsor-card");
  await expect(card).toContainText("Spent today");
  // With the API, the sponsor pays per account, an allowance that grows with use; without it, per signer.
  await expect(card).toContainText(/Per account|Per signer/);
  await expect(card).toContainText(`${sponsor!.wallets[0]!.address.slice(0, 4)}…`);
  await expect(page.getByTestId("wallet-row")).toHaveCount(r.wallets.rows.length);
  await expect(page.getByTestId("fleet-tiles")).toContainText(String(r.wallets.rows.length));
});

test("retires a live trend from the trends page, and calling the rotation off brings it back", async ({ page }) => {
  const board = await api.board();
  // A rotation already running is a real one (the board's weakest trend making room): calling it off would
  // keep that trend on the board, so the spec waits for another run instead of cancelling it.
  test.skip(board.active !== null, `a rotation is running (${board.active?.identifier}); calling it off would cancel it`);
  // Retiring a kept (pinned) trend unpins it, and calling the rotation off does not pin it again: only an unpinned one.
  const target = board.live.find((t) => !t.rotatingOut && !t.pinned);
  test.skip(!target, "no live trend that is not kept");
  await signInAsAdmin(page, "/trends");
  await expect(page.getByRole("heading", { name: "Trends", level: 1 })).toBeVisible();
  const row = page.locator('[data-testid="board-row"]').filter({ hasText: target!.identifier }).first();
  await row.getByTestId("retire-button").click();
  await expect(page.getByRole("dialog")).toContainText(target!.identifier);
  const retired = page.waitForResponse((r) => r.url().endsWith("/v1/admin/trends/retire"));
  await page.getByTestId("confirm-retire").click();
  expect((await retired).status()).toBe(202);
  await expect(page.getByText(`Rotating out ${target!.identifier}`)).toBeVisible();
  expect((await api.board()).active?.identifier).toBe(target!.identifier);
  // Calling it off: the oracle would resume updating it.
  await page.getByRole("button", { name: "Call off" }).click();
  await expect(page.getByText(`Rotating out ${target!.identifier}`)).toHaveCount(0);
  expect((await api.board()).active).toBeNull();
});

test("links a live trend to a Phoenix market from the trends page, and puts the link back", async ({ page }) => {
  const board = await api.board();
  const target = board.live.find((t) => t.identifier.startsWith("topic:") || t.identifier.startsWith("person:"));
  test.skip(!target, "no live person or topic trend");
  const before = target!.market;
  await signInAsAdmin(page, "/trends");
  const row = page.locator('[data-testid="board-row"]').filter({ hasText: target!.identifier }).first();
  await expect(row.getByTestId("market-button")).toHaveText(before.symbol ?? "None");
  await row.getByTestId("market-button").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByTestId("market-current")).toContainText(before.symbol ?? "no market");
  await expect(dialog.getByTestId("market-select").locator("option")).not.toHaveCount(1);
  const pick = before.symbol === "SOL" ? "BTC" : "SOL";
  await dialog.getByTestId("market-select").selectOption(pick);
  const saved = page.waitForResponse((r) => r.url().endsWith("/v1/admin/trends/market"));
  await dialog.getByTestId("market-save").click();
  try {
    expect((await saved).status()).toBe(200);
    await expect(dialog).toBeHidden();
    await expect(row.getByTestId("market-button")).toHaveText(pick);
    expect((await api.board()).live.find((t) => t.identifier === target!.identifier)?.market).toEqual({ symbol: pick, linkedBy: "admin" });
  } finally {
    // Back as it was: an admin's link, or no link (a person or topic matches no ticker).
    await api.setMarket(target!.identifier, before.linkedBy === "admin" ? before.symbol : "auto");
  }
});

test("every screen at desktop and phone, light and dark", async ({ page }) => {
  test.skip(!SHOTS, "set ADMIN_SHOTS_DIR to take screenshots");
  test.setTimeout(240_000);
  await signInAsAdmin(page, "/system");
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const [name, size] of [
      ["desktop", { width: 1440, height: 900 }],
      ["phone", { width: 390, height: 844 }],
    ] as const) {
      await page.setViewportSize(size);
      for (const path of ["/system", "/oracle", "/fleet", "/trends", "/moderation", "/candidates", "/waitlist", "/operations"]) {
        await page.goto(path);
        await page.waitForLoadState("networkidle").catch(() => undefined);
        await expect(page.locator(".animate-pulse")).toHaveCount(0, { timeout: 30_000 }).catch(() => undefined);
        const wide = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
        expect(wide, `${path} scrolls sideways at ${name} width`).toBe(false);
        // Nothing inside the page may clip its content either: a table scrolling in its own box, or text cut short.
        const clipped = await page.evaluate(() =>
          Array.from(document.querySelectorAll<HTMLElement>("main *"))
            .filter((el) => el.getBoundingClientRect().width > 0 && !el.closest(".sr-only"))
            .filter((el) => {
              const cs = getComputedStyle(el);
              const clips = ["auto", "scroll", "hidden", "clip"].includes(cs.overflowX) || cs.textOverflow === "ellipsis";
              return clips && el.scrollWidth > el.clientWidth + 1;
            })
            .map((el) => (el.innerText || el.tagName).slice(0, 60)),
        );
        expect(clipped, `${path} clips content at ${name} width`).toEqual([]);
        await page.screenshot({ path: `${SHOTS}/${path.slice(1)}-${name}-${scheme}.png`, fullPage: true });
      }
    }
  }
});
