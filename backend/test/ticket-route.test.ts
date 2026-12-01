import { expect, test } from "bun:test";
import { activationTicketRoutes } from "../src/activation/tickets";

test("the ticket route's per-address request limit is configurable", async () => {
  const app = activationTicketRoutes(null, 0, () => 1_000_000, 2);
  const ask = () => app.request("/activation-ticket", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ wallet: "4CiBrNMaUFF6TGRGFRq9R3wZY9DTV378vxyHRVa5S6Sj" }) });
  // Without a ticket key the route answers 503, within the limit; past it, 429.
  expect((await ask()).status).toBe(503);
  expect((await ask()).status).toBe(503);
  expect((await ask()).status).toBe(429);
});
