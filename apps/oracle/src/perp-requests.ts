// Perp requests waiting on a report. A request fills only at a report newer than itself and is
// refunded after the program's REQUEST_TTL (180 s), while a steady trend is reported only on its
// heartbeat (420 s). So a trend with a waiting request counts as due, as one with a series waiting
// on its settlement does, and the next run reports it.
import { getBase58Decoder, getBase64Encoder, type Rpc, type SolanaRpcApi } from "@solana/kit";
import { TREDIO_PROGRAM_ADDRESS, tredio } from "@tredio/sdk";

/** PerpPosition fields read here, as byte offsets in the account (after the 8-byte discriminator). */
export const PERP_FIELDS = { trendNumber: 48, state: 53, deadline: 75 } as const;
/** The states a request waits in: an open (0) or a close (2). */
export const WAITING_STATES = [0, 2] as const;
const SLICE = { offset: PERP_FIELDS.trendNumber, length: PERP_FIELDS.deadline + 8 - PERP_FIELDS.trendNumber };

/** Trend number and deadline of one waiting request, from the sliced account bytes. */
export function parseWaiting(bytes: Uint8Array): { trendNumber: number; deadline: number } {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { trendNumber: dv.getUint32(0, true), deadline: Number(dv.getBigInt64(PERP_FIELDS.deadline - PERP_FIELDS.trendNumber, true)) };
}

/** Requests still before their deadline, counted by trend number. */
export async function waitingPerpRequests(rpc: Rpc<SolanaRpcApi>, now: number): Promise<Map<number, number>> {
  const b58 = getBase58Decoder();
  const b64 = getBase64Encoder();
  const disc = b58.decode(tredio.PERP_POSITION_DISCRIMINATOR as Uint8Array);
  const counts = new Map<number, number>();
  for (const state of WAITING_STATES) {
    const accounts = await rpc
      .getProgramAccounts(TREDIO_PROGRAM_ADDRESS, {
        encoding: "base64",
        dataSlice: SLICE,
        filters: [
          { dataSize: BigInt(tredio.getPerpPositionSize()) },
          { memcmp: { offset: 0n, bytes: disc as never, encoding: "base58" } },
          { memcmp: { offset: BigInt(PERP_FIELDS.state), bytes: b58.decode(Uint8Array.of(state)) as never, encoding: "base58" } },
        ],
      })
      .send();
    for (const a of accounts) {
      const w = parseWaiting(new Uint8Array(b64.encode(a.account.data[0])));
      if (w.deadline > now) counts.set(w.trendNumber, (counts.get(w.trendNumber) ?? 0) + 1);
    }
  }
  return counts;
}
