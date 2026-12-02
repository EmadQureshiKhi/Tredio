import { expect, type Page } from "@playwright/test";
import { adminKey, installTestWallet } from "./wallet";

export const SESSION_KEY = "tredio-admin:session";

/**
 * Signs in as the admin through the sign-in screen: the test wallet registers on the page through
 * the Wallet Standard, connects, and signs the session request as a real wallet would.
 */
export async function signInAsAdmin(page: Page, path = "/candidates"): Promise<void> {
  await installTestWallet(page, adminKey());
  await page.goto(path);
  await page.getByRole("button", { name: "Connect E2E Wallet" }).click();
  await page.getByRole("button", { name: "Sign in with this wallet" }).click();
  await expect(page.getByTestId("session-account")).toBeVisible();
}

export const storedSession = (page: Page) => page.evaluate((key) => sessionStorage.getItem(key), SESSION_KEY);
