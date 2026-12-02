// Prints the test admin's address, for the backend's ADMIN_WALLETS: `bun e2e/support/admin-address.ts`.
import { adminKey } from "./wallet";

console.log(adminKey().address);
