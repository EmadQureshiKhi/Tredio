"use client";
import { ArrowUpFromLine, LogIn } from "lucide-react";
import { Button, ButtonLink, Card, CardHeader, ExplorerLink, Row, Skeleton } from "@/components/ui";
import { PageHeader } from "@/features/autopilot/shared/kit";
import { useAccount } from "@/lib/account/AccountProvider";
import { DEPLOYMENT, explorerAddress, IS_DEVNET } from "@/lib/config";
import { shortAddress } from "@/lib/format";
import { BalanceTile, FaucetCard, WalletDepositCard } from "./funding";

/**
 * Funds in and out. Every Tredio market settles in USDC held for the account in the program's
 * vault. On devnet the USDC is a test token from the faucet program; a wallet owner can also
 * deposit USDC its wallet holds. Withdrawals are owner requests: to the owning wallet, or (passkey
 * accounts) to any address, from Settings.
 */
export default function DepositPage() {
  const account = useAccount();
  return (
    <div className="mx-auto flex w-full max-w-[640px] flex-col gap-6">
      <PageHeader
        art="library" title="Add funds" description="Every market on Tredio settles in USDC, held for your account by the Tredio program on Solana. You never need SOL: Tredio pays the fees." />
      {!account.ready ? (
        <Skeleton className="h-64 rounded-2xl" />
      ) : !account.authenticated ? (
        <Card className="flex flex-col items-center gap-3 px-6 py-12 text-center">
          <p className="font-strong text-[16px] text-text">{account.status === "session-expired" ? "Renew your session to add funds" : "Sign in to add funds"}</p>
          <p className="max-w-md text-[14px] leading-[22px] text-text-2">Connect a Solana wallet or use a passkey. Your trading account opens with the first confirmation, and Tredio pays its rent.</p>
          <Button size="lg" className="mt-2" icon={<LogIn className="size-[18px]" aria-hidden />} onClick={account.login}>
            {account.status === "session-expired" ? "Renew session" : "Sign in"}
          </Button>
        </Card>
      ) : (
        <>
          <BalanceTile />
          <FaucetCard />
          <WalletDepositCard />
          <section className="flex flex-col gap-3 rounded-2xl border border-line p-4">
            <div className="flex items-center gap-2">
              <ArrowUpFromLine className="size-[18px] text-primary" aria-hidden />
              <h3 className="font-strong text-[14px] text-text">Withdraw</h3>
            </div>
            <p className="text-[13px] leading-5 text-text-2">
              {account.kind === "wallet" ? "USDC goes back to your wallet. Your wallet approves each withdrawal; your session never can." : "USDC goes to any Solana address you name. Your passkey approves each withdrawal; your session never can."}
            </p>
            <ButtonLink href="/settings#account" tone="secondary" block>
              Withdraw in Settings
            </ButtonLink>
          </section>
        </>
      )}
      <Card>
        <CardHeader title="Where the USDC sits" subtitle="Every balance is a number in your trading account, backed one to one by the program's vault." />
        <div className="flex flex-col gap-2.5 px-5 pb-5 pt-2">
          <Row label={IS_DEVNET ? "Test USDC mint" : "USDC mint"} value={<ExplorerLink href={explorerAddress(DEPLOYMENT.accounts.usdcMint)} className="num font-mono text-[12.5px] text-text-2">{shortAddress(DEPLOYMENT.accounts.usdcMint)}</ExplorerLink>} />
          <Row label="Vault" value={<ExplorerLink href={explorerAddress(DEPLOYMENT.accounts.vault)} className="num font-mono text-[12.5px] text-text-2">{shortAddress(DEPLOYMENT.accounts.vault)}</ExplorerLink>} />
          {IS_DEVNET ? <Row label="Faucet program" value={<ExplorerLink href={explorerAddress(DEPLOYMENT.programs.faucet)} className="num font-mono text-[12.5px] text-text-2">{shortAddress(DEPLOYMENT.programs.faucet)}</ExplorerLink>} /> : null}
          {account.address ? <Row label="Your account" value={<ExplorerLink href={explorerAddress(account.address)} className="num font-mono text-[12.5px] text-text-2">{shortAddress(account.address)}</ExplorerLink>} /> : null}
        </div>
      </Card>
    </div>
  );
}
