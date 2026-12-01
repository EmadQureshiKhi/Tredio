import { afterAll, beforeAll, expect, test } from "bun:test";
import { AutopilotStore, GRANT_REQUEST_LAPSED, GRANT_REQUEST_TTL_SEC } from "../src/autopilot/store";
import type { Sql } from "../src/db";
import { testDb } from "./helpers";

let sql: Sql;
let store: AutopilotStore;
beforeAll(async () => {
  sql = await testDb();
  store = new AutopilotStore(sql);
});
afterAll(async () => {
  await sql.end();
});

const OWNER = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const KEY = "4CiBrNMaUFF6TGRGFRq9R3wZY9DTV378vxyHRVa5S6Sj";

test("a grant keeps why it ended until it is asked for or active again", async () => {
  await store.requestGrant(OWNER, KEY, 1_000);
  expect((await store.grant(OWNER, 1_000))?.statusReason).toBeNull();
  await store.setGrantStatus(OWNER, "revoked", "the session was revoked on the account");
  expect(await store.grant(OWNER, 1_000)).toMatchObject({ status: "revoked", statusReason: "the session was revoked on the account" });
  await store.requestGrant(OWNER, KEY, 1_000);
  expect(await store.grant(OWNER, 1_000)).toMatchObject({ status: "pending", statusReason: null, requestExpiresAt: 1_000 + GRANT_REQUEST_TTL_SEC });
  await store.setGrantStatus(OWNER, "expired", "the session expired");
  await store.activateGrant(OWNER, KEY, 2_000, 15, 5_000_000n);
  expect(await store.grant(OWNER, 1_000)).toMatchObject({ status: "active", statusReason: null, sessionKey: KEY, requestExpiresAt: null });
});

test("a grant request the owner never grants lapses after its expiry, and a new request starts over", async () => {
  const owner = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
  await store.requestGrant(owner, KEY, 1_000);
  expect(await store.grant(owner, 1_000 + GRANT_REQUEST_TTL_SEC - 1)).toMatchObject({ status: "pending" });
  expect(await store.grant(owner, 1_000 + GRANT_REQUEST_TTL_SEC)).toMatchObject({ status: "expired", statusReason: GRANT_REQUEST_LAPSED, requestExpiresAt: null });
  await store.requestGrant(owner, KEY, 9_000);
  expect(await store.grant(owner, 9_000)).toMatchObject({ status: "pending", statusReason: null, requestExpiresAt: 9_000 + GRANT_REQUEST_TTL_SEC });
  // An active grant never lapses this way.
  await store.activateGrant(owner, KEY, 99_999, 15, 5_000_000n);
  expect(await store.grant(owner, 50_000)).toMatchObject({ status: "active" });
});
