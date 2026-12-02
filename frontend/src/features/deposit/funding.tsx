"use client";
import type { Address } from "@solana/kit";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Droplets, Wallet } from "lucide-react";
import { useState } from "react";
import { Badge, Button, Num, Segmented, TxStatus } from "@/components/ui";
import { useWalletUsdc } from "@/features/trend/data";
import { AmountField, confirmNote } from "@/features/trend/ticket";
import { useAccount } from "@/lib/account/AccountProvider";
import { faucet } from "@/lib/api";
import { IS_DEVNET, USDC_DECIMALS } from "@/lib/config";
import { tokenNumber, usdc } from "@/lib/format";
import { useUsdcBalance } from "@/lib/hooks/queries";
import { execute } from "@/lib/solana/tx";
import { deposit, dripAndDeposit } from "@/lib/trade/builders";
import { parseAmount } from "@/lib/trade/math";
import { useTx } from "@/lib/trade/useTx";

/**
 * Getting USDC into a trading account. On devnet the USDC is the faucet program's test token: the
 * session key draws it (up to the faucet's daily limit per key) and deposits it into the account in
 * one transaction, with no prompt and no SOL, since the sponsor pays. A wallet owner can also
 * deposit USDC its wallet holds (one wallet confirmation).
 */

/** The account's USDC, large. */
export function BalanceTile() {
  const account = useAccount();
  const balance = useUsdcBalance(account.address);
  return (
    <div className="rounded-2xl border border-line bg-surface-2 p-4">
      <p className="text-[12.5px] text-text-3">Balance in your account</p>
      <p className="num-display mt-1 font-display text-[34px] leading-none text-text">
        <Num value={balance.data ? tokenNumber(balance.data.raw, USDC_DECIMALS) : null} testId="deposit-balance" /> <span className="font-sans text-[15px] text-text-3">USDC</span>
      </p>
    </div>
  );
}

const AMOUNTS = ["100", "250", "500"] as const;

/** Draws test USDC with the session key and deposits it, in one prompt-free transaction. */
export function FaucetCard() {
  const account = useAccount();
  const qc = useQueryClient();
  const drawer = account.session?.sessionKey;
  const info = useQuery({ queryKey: ["faucet", drawer], queryFn: () => faucet.info(drawer), enabled: IS_DEVNET && Boolean(drawer), refetchInterval: 30_000 });
  const [pick, setPick] = useState<(typeof AMOUNTS)[number]>("250");
  const tx = useTx();
  if (!IS_DEVNET) return null;
  const left = info.data?.leftToday ? BigInt(info.data.leftToday) : null;
  const limit = info.data?.dailyLimit ? BigInt(info.data.dailyLimit) : null;
  const want = BigInt(pick) * 1_000_000n;
  const amount = left !== null && want > left ? left : want;
  const run = async () => {
    const signer = account.sessionSigner();
    if (!signer || !account.address || amount <= 0n) return;
    await tx.run(() => execute({ computeUnits: 150_000, build: (payer) => dripAndDeposit(account.address as Address, signer, payer, amount) }), { action: "Get test USDC", done: `Added ${usdc(Number(amount) / 1e6)} test USDC`, pending: confirmNote(account.kind, false) });
    void qc.invalidateQueries({ queryKey: ["account"] });
    void qc.invalidateQueries({ queryKey: ["faucet"] });
  };
  return (
    <section className="flex flex-col gap-3 rounded-2xl border border-line p-4" data-testid="faucet-card">
      <div className="flex items-center gap-2">
        <Droplets className="size-[18px] text-primary" aria-hidden />
        <h3 className="font-strong text-[14px] text-text">Test USDC</h3>
        <Badge tone="warn" className="ml-auto">
          Devnet
        </Badge>
      </div>
      <p className="text-[13px] leading-5 text-text-2">
        This is Solana devnet. Test USDC has no value: the faucet pays up to {limit !== null ? usdc(Number(limit) / 1e6) : "1,000"} USDC a day to each key, and your session draws and deposits it in one step, with no prompt and no SOL.
      </p>
      <Segmented label="Amount" size="sm" value={pick} onChange={setPick} options={AMOUNTS.map((a) => ({ value: a, label: `${a} USDC` }))} />
      <Button block loading={tx.busy || (Boolean(drawer) && !info.data)} disabled={!info.data || info.data.available === false || amount <= 0n} onClick={() => void run()} data-testid="faucet-claim">
        {left === 0n ? "Today's test USDC is drawn; more tomorrow (UTC)" : `Add ${usdc(Number(amount) / 1e6)} test USDC`}
      </Button>
      {left !== null && left > 0n && limit !== null && left < limit ? <p className="num text-[12px] text-text-3">{usdc(Number(left) / 1e6)} USDC left today for this session key.</p> : null}
      <TxStatus tx={tx} filledLabel="Added" testId="faucet-tx" />
    </section>
  );
}

/** Wallet accounts: deposit USDC the wallet holds (one wallet confirmation); hidden while it holds none. */
export function WalletDepositCard() {
  const account = useAccount();
  const qc = useQueryClient();
  const wallet = account.session?.kind === "wallet" ? account.session.owner : null;
  const held = useWalletUsdc(wallet);
  const [text, setText] = useState("");
  const tx = useTx();
  // Shown only when the wallet holds USDC to move.
  if (!wallet || !held.data) return null;
  const amount = parseAmount(text, USDC_DECIMALS);
  const tooMuch = amount !== null && held.data !== undefined && amount > held.data;
  const run = async () => {
    if (!amount || !account.address) return;
    const signer = await account.walletSigner();
    const r = await tx.run(() => execute({ computeUnits: 80_000, selfPayer: signer, build: () => deposit(account.address as Address, signer, amount) }), { action: "Deposit USDC", done: `Deposited ${usdc(Number(amount) / 1e6)} USDC`, pending: confirmNote("wallet", true) });
    if (r) {
      setText("");
      void qc.invalidateQueries({ queryKey: ["account"] });
      void qc.invalidateQueries({ queryKey: ["wallet-usdc"] });
    }
  };
  return (
    <section className="flex flex-col gap-3 rounded-2xl border border-line p-4" data-testid="wallet-deposit">
      <div className="flex items-center gap-2">
        <Wallet className="size-[18px] text-primary" aria-hidden />
        <h3 className="font-strong text-[14px] text-text">From your wallet</h3>
      </div>
      <p className="text-[13px] leading-5 text-text-2">Move {IS_DEVNET ? "test " : ""}USDC your wallet holds into the account. Your wallet confirms; Tredio pays the fee.</p>
      <AmountField label="Amount" unit="USDC" value={text} onChange={setText} balance={held.data ?? null} decimals={USDC_DECIMALS} error={tooMuch ? "More than your wallet holds" : null} testId="wallet-deposit-amount" />
      <Button tone="secondary" block disabled={!amount || tooMuch} loading={tx.busy} onClick={() => void run()} data-testid="wallet-deposit-submit">
        Deposit
      </Button>
      <TxStatus tx={tx} filledLabel="Deposited" />
    </section>
  );
}
