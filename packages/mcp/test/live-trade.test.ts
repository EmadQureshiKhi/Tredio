// A live trade on devnet through the real server's tools. Skipped unless TREDIO_LIVE_TRADE=1.
// It starts the sponsor (apps/relayer) on a spare port, opens a sponsored trading account for a new
// wallet with a backend activation ticket, grants a session and funds it from the test USDC faucet;
// a second new wallet rests an Up ask inside the session band, so the session's IOC buy has something
// to fill. Then, through the MCP tools: mint_sets and buy_outcome as dry runs and confirmed, and
// get_account. Needs the sponsor and ticket-signer keypairs (TREDIO_KEYS, default
// ~/.config/tredio-solana/devnet), HELIUS_API_KEYS, and a fresh trend with an open series.
//   TREDIO_LIVE_TRADE=1 HELIUS_API_KEYS=... bun test test/live-trade.test.ts
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { type Address, appendTransactionMessageInstructions, compileTransaction, createNoopSigner, createTransactionMessage, generateKeyPairSigner, getAddressEncoder, getBase64EncodedWireTransaction, type Instruction, type KeyPairSigner, partiallySignTransaction, pipe, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash, type Signature } from "@solana/kit";
import { getSetComputeUnitLimitInstruction, getSetComputeUnitPriceInstruction } from "@solana-program/compute-budget";
import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { createRpc, faucet, inlineSignatureInstruction, keysFrom, pdas, seedOf, signEd25519, ticketMessage, tredio, TREDIO_PROGRAM_ADDRESS } from "@tredio/sdk";
import { ed25519 } from "@noble/curves/ed25519.js";
import { keypairFrom, serverFromEnv } from "../src/index";

const LIVE = process.env.TREDIO_LIVE_TRADE === "1";
const KEYS = process.env.TREDIO_KEYS ?? join(homedir(), ".config/tredio-solana/devnet");
const PORT = 4197;
const SPONSOR = `http://localhost:${PORT}`;
const USDC = 1_000_000n;

describe.skipIf(!LIVE)("devnet trade through the tools", () => {
  test(
    "sponsored account, session, mint_sets and buy_outcome",
    async () => {
      const rpc = createRpc({ cluster: "devnet", heliusKeys: keysFrom(process.env.HELIUS_API_KEYS) });
      const relayer = Bun.spawn(["bun", "src/index.ts"], { cwd: join(import.meta.dir, "../../../apps/relayer"), env: { ...process.env, PORT: String(PORT), SPONSOR_KEYPAIR: join(KEYS, "sponsor.json") }, stdout: "ignore", stderr: "inherit" });
      try {
        for (let i = 0; i < 40; i++) {
          if (await fetch(`${SPONSOR}/v1/sponsor`).then((r) => r.ok).catch(() => false)) break;
          await Bun.sleep(250);
        }
        const info = (await (await fetch(`${SPONSOR}/v1/sponsor`)).json()) as { feePayer: Address };
        const payer = createNoopSigner(info.feePayer);
        const mint = (await tredio.fetchConfig(rpc, await pdas.config())).data.usdcMint;
        const sigs: Record<string, string> = {};

        async function sponsored(name: string, signers: KeyPairSigner[], ixs: Instruction[]) {
          const { value: bh } = await rpc.getLatestBlockhash().send();
          const msg = pipe(createTransactionMessage({ version: 0 }), (m) => setTransactionMessageFeePayer(info.feePayer, m), (m) => setTransactionMessageLifetimeUsingBlockhash(bh, m), (m) => appendTransactionMessageInstructions([getSetComputeUnitLimitInstruction({ units: 300_000 }), getSetComputeUnitPriceInstruction({ microLamports: 10_000n }), ...ixs], m));
          const tx = await partiallySignTransaction(signers.map((s) => s.keyPair), compileTransaction(msg));
          const res = await fetch(`${SPONSOR}/v1/sponsor`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ transaction: getBase64EncodedWireTransaction(tx) }) });
          const body = (await res.json()) as { signature?: string; error?: string; logs?: string[] };
          if (!body.signature) throw new Error(`${name}: ${body.error} ${(body.logs ?? []).join("\n")}`);
          for (let i = 0; i < 60; i++) {
            await Bun.sleep(700);
            const s = (await rpc.getSignatureStatuses([body.signature as Signature]).send()).value[0];
            if (s?.err) throw new Error(`${name} failed: ${JSON.stringify(s.err)}`);
            if (s?.confirmationStatus === "confirmed" || s?.confirmationStatus === "finalized") break;
          }
          sigs[name] = body.signature;
          console.log(`${name.padEnd(28)} ${body.signature}`);
        }

        async function fundedAccount(name: string, usdc: bigint) {
          const wallet = await generateKeyPairSigner();
          const expires = BigInt(Math.floor(Date.now() / 1000) + 600);
          const msg = ticketMessage(TREDIO_PROGRAM_ADDRESS, Uint8Array.from(getAddressEncoder().encode(wallet.address)), expires);
          const ticket = inlineSignatureInstruction(signEd25519(seedOf(join(KEYS, "ticket-signer.json")), msg), msg);
          await sponsored(`${name}: open account`, [wallet], [ticket, await tredio.getOpenWalletAccountInstructionAsync({ wallet, payer, ticketExpires: expires })]);
          const acct = await pdas.walletAccount(wallet.address);
          await sponsored(`${name}: faucet`, [wallet], [await faucet.getDripInstructionAsync({ wallet, payer, amount: usdc })]);
          const [src] = await findAssociatedTokenPda({ owner: wallet.address, mint, tokenProgram: TOKEN_PROGRAM_ADDRESS });
          await sponsored(`${name}: deposit`, [wallet], [await tredio.getDepositInstructionAsync({ account: acct, source: src, depositor: wallet, amount: usdc })]);
          return { wallet, acct };
        }

        // A server without a session, to find an open series on a fresh trend.
        const connect = async (env: Record<string, string>) => {
          const server = await serverFromEnv({ ...process.env, TREDIO_X402_KEYPAIR: "", ...env });
          const [a, b] = InMemoryTransport.createLinkedPair();
          const client = new Client({ name: "live-trade", version: "1" });
          await Promise.all([server.connect(a), client.connect(b)]);
          return async (name: string, args: Record<string, unknown> = {}) => {
            const r = await client.callTool({ name, arguments: args });
            if (r.isError) throw new Error(`${name}: ${(r.content as Array<{ text: string }>)[0]!.text}`);
            return r.structuredContent as Record<string, any>;
          };
        };
        const read = await connect({ TREDIO_ACCOUNT: "", TREDIO_SESSION_KEYPAIR: "", TREDIO_POLICY: "" });
        const list = await read("list_trends");
        let target: { series: string; trend: string } | null = null;
        for (const t of list.trends.filter((x: { fresh: boolean; status: string }) => x.fresh && x.status === "active")) {
          const tr = await read("get_trend", { trend: t.identifier });
          const s = tr.markets.series.find((x: { trading: boolean; market: string | null; secondsToExpiry: number }) => x.trading && x.market && x.secondsToExpiry > 150);
          if (s) {
            target = { series: s.series, trend: t.identifier };
            break;
          }
        }
        if (!target) throw new Error("no fresh trend with an open series and a book; start the oracle and keeper first");
        const market = await read("get_market", { series: target.series });
        console.log(`series ${target.series} on ${target.trend}: band ${JSON.stringify(market.sessionBand)}`);

        // The maker rests 3 Up at fair + 0.02 (inside the session's band), owner-signed.
        const maker = await fundedAccount("maker", 5n * USDC);
        const series = await pdas.series(BigInt(target.series));
        const makerPos = await pdas.position(maker.acct, BigInt(target.series));
        const registry = (await tredio.fetchConfig(rpc, await pdas.config())).data.registry;
        await sponsored("maker: mint 3 sets", [maker.wallet], [await tredio.getMintSetsInstructionAsync({ registry, series, account: maker.acct, position: makerPos, signer: maker.wallet, payer, amount: 3n * USDC })]);
        const askTick = Math.min(Math.round(Number(market.sessionBand.up.fair) * 1000) + 20, Number(market.sessionBand.up.maxBuyPrice) * 1000);
        await sponsored(`maker: Up ask at ${askTick / 1000}`, [maker.wallet], [await tredio.getPlaceInstructionAsync({ registry, series, market: market.book.market, account: maker.acct, position: makerPos, signer: maker.wallet, payer, side: 0, dir: 1, tick: askTick, size: 3n * USDC, tif: 0, maxFills: 40 })]);

        // The trader: a session with every action and a 5 USDC daily cap.
        const trader = await fundedAccount("trader", 5n * USDC);
        const dir = mkdtempSync(join(tmpdir(), "tredio-mcp-live-"));
        const keyFile = join(dir, "session.json");
        const seed = ed25519.utils.randomSecretKey();
        writeFileSync(keyFile, JSON.stringify([...seed, ...ed25519.getPublicKey(seed)]), { mode: 0o600 });
        const session = await keypairFrom(keyFile, "session");
        const grant = { __kind: "GrantSession" as const, fields: [{ session: session.address, expires: BigInt(Math.floor(Date.now() / 1000) + 3600), allowed: 0xff, dailyCap: 5n * USDC }] as const };
        await sponsored("trader: grant a session", [trader.wallet], [await tredio.getOwnerCallInstructionAsync({ account: trader.acct, signer: trader.wallet, action: grant })]);

        const call = await connect({
          TREDIO_ACCOUNT: trader.acct,
          TREDIO_SESSION_KEYPAIR: keyFile,
          TREDIO_SPONSOR_URL: SPONSOR,
          TREDIO_POLICY: JSON.stringify({ dailyCapUsdc: "3", tools: { mint_sets: { maxUsdc: "1" }, buy_outcome: { maxUsdc: "1" } } }),
          TREDIO_LEDGER_FILE: join(dir, "ledger.json"),
        });
        const policy = await call("get_trading_policy");
        expect(policy.sessionOnChain.allowed).toContain("mint_sets");

        const mintDry = await call("mint_sets", { series: target.series, amount: "1" });
        console.log("mint_sets dry run:", mintDry.wouldSucceed, JSON.stringify(mintDry.effect));
        expect(mintDry.dryRun).toBe(true);
        expect(mintDry.wouldSucceed).toBe(true);
        const minted = await call("mint_sets", { series: target.series, amount: "1", confirm: true });
        console.log("mint_sets:", minted.signature, minted.explorer);
        expect(minted.landed).toBe(true);

        const buyDry = await call("buy_outcome", { series: target.series, side: "up", amount: "1" });
        console.log("buy_outcome dry run:", buyDry.wouldSucceed, buyDry.limitPrice, JSON.stringify(buyDry.effect?.position));
        expect(buyDry.wouldSucceed).toBe(true);
        const bought = await call("buy_outcome", { series: target.series, side: "up", amount: "1", confirm: true });
        console.log("buy_outcome:", bought.signature, bought.explorer, "spent", bought.spentUsdc);
        expect(bought.landed).toBe(true);
        expect(bought.effect.position.up.change).toBe("1");

        const tooMuch = await call("mint_sets", { series: target.series, amount: "2", confirm: true });
        expect(String(tooMuch.refused)).toContain("cap");

        // Perps and coins as dry runs only: the policy does not allow them, so nothing is sent.
        const perpDry = await call("open_perp", { trend: target.trend, side: "long", marginUsdc: "1", leverage: 2 });
        console.log("open_perp dry run:", perpDry.wouldSucceed, perpDry.error?.name ?? "", JSON.stringify(perpDry.effect?.perp?.state), perpDry.next);
        expect(perpDry.dryRun).toBe(true);
        const coin = await call("get_coin", { trend: target.trend });
        if (coin.coin) {
          const coinDry = await call("buy_coin", { trend: target.trend, amount: "0.5" });
          console.log("buy_coin dry run:", coinDry.wouldSucceed, coinDry.expectedCoins, coinDry.minCoinsOut, coinDry.error?.name ?? "");
          expect(coinDry.dryRun).toBe(true);
        }
        const perpRefused = await call("open_perp", { trend: target.trend, side: "long", marginUsdc: "1", confirm: true });
        expect(String(perpRefused.refused)).toContain("does not allow open_perp");

        const acct = await call("get_account", { address: trader.acct });
        const pos = acct.positions.find((p: { series: string }) => p.series === target!.series);
        console.log("get_account:", acct.tradingAccount.usdc, JSON.stringify(pos), JSON.stringify(acct.tradingAccount.sessions.map((s: { spentTodayUsdc: string }) => s.spentTodayUsdc)));
        expect(pos.up).toBe("2");
        expect(pos.down).toBe("1");
        console.log(JSON.stringify(sigs, null, 1));
      } finally {
        relayer.kill();
      }
    },
    300_000,
  );
});
