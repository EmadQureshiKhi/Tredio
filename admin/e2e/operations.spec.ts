import { expect, test, type Page } from "@playwright/test";
import { AdminApi } from "./support/backend";
import { signInAsAdmin } from "./support/session";
import { adminKey } from "./support/wallet";

const api = new AdminApi(adminKey());

const card = (page: Page, title: string) => page.locator("section").filter({ has: page.getByRole("heading", { name: title, exact: true }) });

test("shows backend health as /v1/admin/health reports it", async ({ page }) => {
  const detail = page.waitForResponse((r) => r.url().endsWith("/v1/admin/health"));
  const listed = page.waitForResponse((r) => new URL(r.url()).pathname === "/v1/trends" && r.request().method() === "GET");
  await signInAsAdmin(page, "/operations");
  const trends = ((await (await listed).json()) as { trends: unknown[] }).trends;
  const res = await detail;
  expect(res.request().headers().authorization).toMatch(/^Bearer \S+/);
  // The report the page itself received: on a live stack a trend may list between two reads.
  const h = (await res.json()) as Awaited<ReturnType<typeof api.health>>;

  await expect(page.getByTestId("health-banner")).toBeVisible();
  await expect(card(page, "Database")).toContainText(h.db === "ok" ? "Connected" : "Down");

  if (typeof h.chain === "object") {
    const registry = card(page, "Registry");
    await expect(registry).toContainText(`${h.chain.live} of ${h.chain.trends}`);
    await expect(registry).toContainText(`Solana ${h.chain.cluster}`);
  }

  const budgets = card(page, "Data budgets");
  const lc = h.budgets.lunarcrush;
  await expect(budgets.locator("dl > div").filter({ hasText: "LunarCrush" })).toContainText(!lc ? "no key" : lc.remainingToday !== null ? "calls left today" : "not read yet");
  const nansen = h.budgets.nansen;
  await expect(budgets.locator("dl > div").filter({ hasText: "Nansen" })).toContainText(nansen ? `${nansen.keys} ${nansen.keys === 1 ? "key" : "keys"}` : "not configured");
  if (h.budgets.ai !== undefined) await expect(budgets.locator("dl > div").filter({ hasText: "AI calls" })).toContainText(h.budgets.ai ? "left today" : "unlimited");

  const ai = card(page, "AI providers").getByRole("listitem");
  await expect(ai).toHaveCount(h.ai.providers.length);
  for (const [i, name] of h.ai.providers.entries()) await expect(ai.nth(i)).toContainText(name);

  await expect(card(page, "GDELT")).toContainText(/Available|Resting/);

  for (const job of ["radar", "collector", "history"]) {
    const section = page.locator(`[data-job="${job}"]`);
    await expect(section.getByText("Last success")).toBeVisible();
    await expect(section.getByRole("button", { name: `Run ${job} now` })).toBeEnabled();
  }

  await expect(page.getByTestId("live-trend")).toHaveCount(trends.length);
});

test("runs the collector on demand and waits for it to finish", async ({ page }) => {
  // A run measures whatever is due, so on the real backend it takes seconds to a few minutes.
  test.setTimeout(240_000);
  await signInAsAdmin(page, "/operations");
  const collector = page.locator('[data-job="collector"]');
  const started = page.waitForResponse((r) => r.url().endsWith("/v1/admin/jobs/collector/run"));
  await collector.getByRole("button", { name: "Run collector now" }).click();
  const res = await started;
  expect(res.status()).toBe(202);
  const { started: freshRun } = (await res.json()) as { started: boolean };
  const status = collector.getByTestId("run-status");
  await expect(status).toHaveText(freshRun ? /^Running/ : /^Already running/);
  await expect(status).toHaveText(/^Finished/, { timeout: 200_000 });
  await expect(page.getByRole("status").filter({ hasText: "Collector run finished" })).toBeVisible();
  await expect(collector.getByRole("button", { name: "Run collector now" })).toBeEnabled();
});
