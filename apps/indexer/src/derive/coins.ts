import type { Tx } from "../db";
import { keyOf, num, type TredioHandlers } from "./context";

/** The program's curve constants. */
const VIRTUAL_TOKENS = 1_000_000_000n * 1_000_000n;
const BPS = 10_000n;
const FLOOR_SHARE_BPS = 3_000n;
const GRADUATION_SHARE_BPS = 3_000n;
const GRADUATION_RESERVE = 2_000n * 1_000_000n;
/** Spot prices are micro-USDC per whole coin (6 decimals) times 1e18. */
const SPOT_SCALE = 10n ** 18n * 1_000_000n;

interface Curve {
  stage: "open" | "ready" | "graduated";
  virtual_quote: bigint;
  reserve: bigint;
  sold: bigint;
  floor_reserve: bigint;
  graduation_liquidity: bigint;
  pool_quote: bigint;
  pool_coins: bigint;
  spot: bigint;
}

const FIELDS = ["virtual_quote", "reserve", "sold", "floor_reserve", "graduation_liquidity", "pool_quote", "pool_coins", "spot"] as const;

/** The curve's spot from its virtual and real reserves (the program's `spot_wad`). */
export function curveSpot(virtualQuote: bigint, reserve: bigint, sold: bigint): bigint {
  const tokens = VIRTUAL_TOKENS - sold;
  return tokens > 0n ? ((virtualQuote + reserve) * SPOT_SCALE) / tokens : 0n;
}

export const poolSpot = (quote: bigint, coins: bigint) => (quote * SPOT_SCALE) / (coins > 0n ? coins : 1n);

async function readCurve(tx: Tx, trend: number): Promise<Curve | null> {
  const [r] = await tx<Record<string, string>[]>`select stage, ${tx.unsafe(FIELDS.join(", "))} from curves where trend = ${trend} for update`;
  if (!r) return null;
  return { stage: r.stage as Curve["stage"], ...(Object.fromEntries(FIELDS.map((f) => [f, BigInt(r[f]!)])) as Omit<Curve, "stage">) };
}

async function writeCurve(tx: Tx, trend: number, c: Curve, extra: { volume?: bigint; trade?: boolean } = {}): Promise<void> {
  await tx`
    update curves set stage = ${c.stage}, virtual_quote = ${num(c.virtual_quote)}, reserve = ${num(c.reserve)}, sold = ${num(c.sold)},
      floor_reserve = ${num(c.floor_reserve)}, graduation_liquidity = ${num(c.graduation_liquidity)}, pool_quote = ${num(c.pool_quote)},
      pool_coins = ${num(c.pool_coins)}, spot = ${num(c.spot)}, volume_usdc = volume_usdc + ${num(extra.volume ?? 0n)},
      trades = trades + ${extra.trade ? 1 : 0}
    where trend = ${trend}`;
}

async function addBalance(tx: Tx, trend: number, account: string, delta: bigint, at: Date): Promise<void> {
  await tx`
    insert into coin_balances (trend, account, balance, updated_at) values (${trend}, ${account}, ${num(delta)}, ${at})
    on conflict (trend, account) do update set balance = coin_balances.balance + excluded.balance, updated_at = excluded.updated_at`;
}

export const coinHandlers: TredioHandlers = {
  CurveCreated: async (c, d) => {
    await c.tx`
      insert into curves (trend, mint, stage, virtual_quote, spot, peak_at_creation, created_at)
      values (${d.trendNumber}, ${d.mint}, 'open', ${num(d.virtualQuote)}, ${num(curveSpot(d.virtualQuote, 0n, 0n))}, ${num(d.peakAtCreation)}, ${c.at})
      on conflict (trend) do nothing`;
  },

  CoinTrade: async (c, d) => {
    const k = keyOf(c);
    await c.tx`
      insert into coin_trades (signature, log_index, trend, trader, is_buy, usdc, coins, fee, spot, graduated, at, slot)
      values (${k.signature}, ${k.log_index}, ${d.trendNumber}, ${d.account}, ${d.isBuy}, ${num(d.usdc)}, ${num(d.coins)}, ${num(d.fee)},
              ${num(d.spotWad)}, ${d.graduated}, ${k.at}, ${k.slot})
      on conflict do nothing`;
    await addBalance(c.tx, d.trendNumber, d.account, d.isBuy ? d.coins : -d.coins, c.at);
    const curve = await readCurve(c.tx, d.trendNumber);
    if (!curve) return;
    if (d.graduated) {
      // The pool keeps its fee: a buy adds all its USDC, a sell all its coins.
      if (d.isBuy) {
        curve.pool_quote += d.usdc;
        curve.pool_coins -= d.coins;
      } else {
        curve.pool_coins += d.coins;
        curve.pool_quote -= d.usdc;
      }
    } else {
      // On the curve the fee is in USDC: 30% stays for the floor, 30% for the graduation pool.
      curve.floor_reserve += (d.fee * FLOOR_SHARE_BPS) / BPS;
      curve.graduation_liquidity += (d.fee * GRADUATION_SHARE_BPS) / BPS;
      if (d.isBuy) {
        curve.reserve += d.usdc - d.fee;
        curve.sold += d.coins;
      } else {
        curve.reserve -= d.usdc + d.fee;
        curve.sold -= d.coins;
        // A sell that takes a ready curve back under the graduation level reopens it.
        if (curve.stage === "ready" && curve.reserve < GRADUATION_RESERVE) curve.stage = "open";
      }
    }
    curve.spot = d.spotWad;
    await writeCurve(c.tx, d.trendNumber, curve, { volume: d.usdc, trade: true });
  },

  FloorRaised: async (c, d) => {
    const curve = await readCurve(c.tx, d.trendNumber);
    if (!curve) return;
    curve.virtual_quote = d.virtualQuote;
    curve.reserve += d.cost;
    curve.floor_reserve -= d.cost;
    curve.spot = curveSpot(curve.virtual_quote, curve.reserve, curve.sold);
    await writeCurve(c.tx, d.trendNumber, curve);
  },

  GraduationReady: async (c, d) => {
    await c.tx`update curves set stage = 'ready', ready_at = ${c.at} where trend = ${d.trendNumber}`;
  },

  Graduated: async (c, d) => {
    await c.tx`
      update curves set stage = 'graduated', pool_quote = ${num(d.poolQuote)}, pool_coins = ${num(d.poolCoins)}, reserve = 0, floor_reserve = 0,
        graduation_liquidity = 0, spot = ${num(poolSpot(d.poolQuote, d.poolCoins))}, graduated_at = ${c.at}
      where trend = ${d.trendNumber}`;
  },

  CoinsMoved: async (c, d) => {
    const k = keyOf(c);
    await c.tx`
      insert into coin_moves (signature, log_index, trend, account, to_wallet, amount, at, slot)
      values (${k.signature}, ${k.log_index}, ${d.trendNumber}, ${d.account}, ${d.toWallet}, ${num(d.amount)}, ${k.at}, ${k.slot})
      on conflict do nothing`;
    await addBalance(c.tx, d.trendNumber, d.account, d.toWallet ? -d.amount : d.amount, c.at);
  },
};
