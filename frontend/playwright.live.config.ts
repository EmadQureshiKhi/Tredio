import { defineConfig } from "@playwright/test";

/**
 * Live end-to-end tests on devnet against a running app (default http://localhost:3000, the
 * production build; override with E2E_BASE_URL), wired to the API and the sponsor. A test wallet
 * registers itself on the page through the Wallet Standard and signs in Node; the sponsor pays
 * every fee, so no test key needs SOL. Keys persist in e2e/.state so later runs trade from the same accounts.
 * The passkey spec opens the app as http://app.<passkey rp id>:<port> (mapped to this machine and
 * treated as secure in the test browser) with Chromium's virtual authenticator. Start the app, the
 * API and the sponsor first, with a live oracle and keeper, then:
 *   npx playwright test -c playwright.live.config.ts
 */

export default defineConfig({
  testDir: "e2e",
  // With E2E_LABEL_KEYPAIR (the admin's keypair), every account the run used is labelled a demo account.
  globalTeardown: "./e2e/label.teardown.ts",
  testMatch: /.*\.live\.spec\.ts$/,
  timeout: 600_000,
  expect: { timeout: 60_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: process.env.CI ? "github" : "list",
  outputDir: "test-results/live",
  use: {
    baseURL: process.env.E2E_BASE_URL ?? "http://localhost:3000",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    // An installed Chromium build other than the one this Playwright version downloads (CHROME_BIN).
    launchOptions: process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {},
  },
});
