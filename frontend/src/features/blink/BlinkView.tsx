"use client";
import { type Address, getBase64EncodedWireTransaction, getCompiledTransactionMessageDecoder, getTransactionDecoder } from "@solana/kit";
import { SolanaSignTransaction } from "@solana/wallet-standard-features";
import type { WalletAccount } from "@wallet-standard/base";
import { Check, Copy, Wallet as WalletIcon, Zap } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Button, Card, cn, ErrorNote, Skeleton } from "@/components/ui";
import { appOrigin } from "@/features/share/share";
import { CHAIN, connect, listWallets, onWalletsChange, type SolanaWallet, WalletRejected } from "@/lib/account/wallets";
import { BACKEND_URL } from "@/lib/config";
import { useCopy } from "@/lib/hooks/useCopy";
import { rpc } from "@/lib/solana/rpc";

/**
 * A Blink viewer for Tredio's own Solana Actions (backend api/blinks.ts), following the Actions spec:
 * it reads a trend's action, shows its card and buttons, connects any Wallet Standard wallet, asks the
 * action for the transaction, has the wallet sign it (the wallet pays the network fee), sends it, and
 * shows the card the action answers once it lands. It renders only actions from Tredio's API, so the
 * page cannot dress up anyone else's transaction.
 */

interface LinkedAction {
  type: "transaction" | "post" | "external-link" | "message";
  label: string;
  href: string;
  parameters?: Array<{ name: string; label?: string; type?: string; required?: boolean; min?: number; max?: number; options?: Array<{ label: string; value: string }> }>;
}
interface Action {
  type: "action" | "completed";
  icon: string;
  title: string;
  description: string;
  label: string;
  disabled?: boolean;
  links?: { actions: LinkedAction[] };
}
type Step = { kind: "idle" } | { kind: "busy"; label: string } | { kind: "error"; message: string } | { kind: "done"; card: Action; signature: string };

const API = BACKEND_URL.replace(/\/$/, "");
const actionUrl = (identifier: string) => `${API}/v1/actions/trend/${encodeURIComponent(identifier)}`;
const resolve = (href: string) => (href.startsWith("/") ? `${API}${href}` : href);
const short = (a: string) => `${a.slice(0, 4)}...${a.slice(-4)}`;

/** Card text with its https links clickable (the action's own text, from Tredio's API). */
function Linked({ text }: { text: string }) {
  return (
    <>
      {text.split(/(https:\/\/[^\s]+[^\s.,;:)])/g).map((part, i) =>
        /^https:\/\//.test(part) ? (
          <a key={i} href={part} className="text-primary underline-offset-4 hover:underline">
            {part.replace(/^https:\/\//, "")}
          </a>
        ) : (
          part
        ),
      )}
    </>
  );
}

async function readJson<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => null)) as (T & { message?: string }) | null;
  if (!res.ok) throw new Error(body?.message ?? `The action answered ${res.status}.`);
  if (!body) throw new Error("The action answered nothing.");
  return body;
}

/** Waits for a signature to confirm, up to a minute. */
async function confirmed(signature: string): Promise<void> {
  for (let i = 0; i < 60; i++) {
    const { value } = await rpc.getSignatureStatuses([signature as never]).send();
    const s = value[0];
    if (s?.err) throw new Error("Solana refused the transaction; nothing moved.");
    if (s?.confirmationStatus === "confirmed" || s?.confirmationStatus === "finalized") return;
    await new Promise((r) => setTimeout(r, 1_000));
  }
  throw new Error("The transaction has not landed after a minute; check your wallet's activity.");
}

export default function BlinkView({ identifier }: { identifier: string }) {
  const [action, setAction] = useState<Action | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [wallets, setWallets] = useState<SolanaWallet[]>([]);
  const [wallet, setWallet] = useState<{ wallet: SolanaWallet; account: WalletAccount } | null>(null);
  const [choosing, setChoosing] = useState<LinkedAction | null>(null);
  const [step, setStep] = useState<Step>({ kind: "idle" });
  const [values, setValues] = useState<Record<string, string>>({});
  const link = useCopy();
  const raw = useCopy();

  const load = useCallback(() => {
    fetch(actionUrl(identifier))
      .then((r) => readJson<Action>(r))
      .then((a) => {
        setLoadError(null);
        setAction(a);
      })
      .catch((e: Error) => setLoadError(e.message));
  }, [identifier]);
  useEffect(load, [load]);
  // Wallets register themselves on the page, some after a moment: keep the list current.
  useEffect(() => {
    const refresh = () => setWallets(listWallets());
    refresh();
    return onWalletsChange(refresh);
  }, []);

  async function run(a: LinkedAction, using = wallet) {
    if (!using) {
      setChoosing(a);
      return;
    }
    setChoosing(null);
    const account = using.account.address as Address;
    try {
      let href = a.href;
      for (const p of a.parameters ?? []) {
        const v = (values[p.name] ?? "").trim();
        if (p.required && !v) throw new Error(`Choose ${p.label ?? p.name}.`);
        href = href.replace(`{${p.name}}`, encodeURIComponent(v));
      }
      setStep({ kind: "busy", label: "Preparing the transaction" });
      const tx = await readJson<{ transaction: string; message?: string; links?: { next?: { type: string; href: string } } }>(
        await fetch(resolve(href), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ account }) }),
      );
      setStep({ kind: "busy", label: `Approve in ${using.wallet.name}` });
      const bytes = Uint8Array.from(atob(tx.transaction), (c) => c.charCodeAt(0));
      let out;
      try {
        [out] = await using.wallet.features[SolanaSignTransaction].signTransaction({ account: using.account, transaction: bytes, chain: CHAIN });
      } catch (e) {
        throw new WalletRejected(/reject|denied|cancel|closed|user/i.test(String((e as Error)?.message ?? e)) ? "The wallet's request was declined. Nothing was sent." : String((e as Error)?.message ?? e));
      }
      const signed = getTransactionDecoder().decode(out!.signedTransaction);
      // The wallet pays: it may add its own priority fee, but it must stay the fee payer and sign.
      if (getCompiledTransactionMessageDecoder().decode(signed.messageBytes).staticAccounts[0] !== account || !signed.signatures[account]) throw new Error(`${using.wallet.name} changed who pays, so the transaction was not sent.`);
      setStep({ kind: "busy", label: "Sending" });
      const signature = await rpc.sendTransaction(getBase64EncodedWireTransaction(signed), { encoding: "base64", preflightCommitment: "confirmed" }).send();
      setStep({ kind: "busy", label: "Waiting for Solana" });
      await confirmed(signature);
      let card: Action = { type: "completed", icon: action!.icon, title: "Done", description: tx.message ?? "", label: "Done" };
      if (tx.links?.next?.type === "post") {
        card = await readJson<Action>(await fetch(resolve(tx.links.next.href), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ account, signature }) })).catch(() => card);
      }
      setStep({ kind: "done", card, signature });
    } catch (e) {
      setStep({ kind: "error", message: (e as Error).message });
    }
  }

  async function choose(w: SolanaWallet) {
    try {
      const account = await connect(w);
      const next = { wallet: w, account };
      setWallet(next);
      if (choosing) await run(choosing, next);
    } catch (e) {
      setStep({ kind: "error", message: (e as Error).message });
    }
  }

  const busy = step.kind === "busy";
  const actions = action?.links?.actions ?? [];
  const quick = actions.filter((a) => a.type === "transaction" && !a.parameters?.length);
  const forms = actions.filter((a) => a.type === "transaction" && a.parameters?.length);
  const links = actions.filter((a) => a.type === "external-link");
  const blinkUrl = `${appOrigin()}/blink/${encodeURIComponent(identifier)}`;

  return (
    <div className="mx-auto flex w-full max-w-[460px] flex-col gap-4 px-4 py-8 sm:py-12" data-testid="blink">
      <div className="flex items-center gap-2 text-[12px] font-strong uppercase tracking-[0.12em] text-primary">
        <Zap className="size-3.5" aria-hidden />
        Blink · Solana Action
      </div>
      <Card className="overflow-hidden">
        {loadError ? (
          <div className="p-5">
            <ErrorNote message={loadError} onRetry={load} />
          </div>
        ) : !action ? (
          <div className="flex flex-col gap-3 p-5">
            <Skeleton className="aspect-square w-full rounded-xl" />
            <Skeleton className="h-6 w-2/3" />
            <Skeleton className="h-16 w-full" />
          </div>
        ) : (
          <>
            {/* eslint-disable-next-line @next/next/no-img-element -- the action's own icon, any origin the action names */}
            <img src={(step.kind === "done" ? step.card.icon : action.icon) || action.icon} alt="" className="aspect-square w-full bg-surface-2 object-cover" />
            <div className="flex flex-col gap-4 p-5">
              <div>
                <h1 className="font-strong text-[17px] leading-6 text-text" data-testid="blink-title">
                  {step.kind === "done" ? step.card.title : action.title}
                </h1>
                <p className="mt-1.5 text-[13.5px] leading-[21px] text-text-2" data-testid="blink-description">
                  <Linked text={step.kind === "done" ? step.card.description : action.description} />
                </p>
              </div>
              {step.kind === "done" ? (
                <div className="flex flex-col gap-2">
                  <a className="text-[12.5px] text-text-3 underline-offset-4 hover:text-text hover:underline" href={`https://explorer.solana.com/tx/${step.signature}?cluster=devnet`} target="_blank" rel="noreferrer" data-testid="blink-signature">
                    Transaction {short(step.signature)} on the Solana Explorer
                  </a>
                  <Button tone="secondary" onClick={() => setStep({ kind: "idle" })}>
                    Trade again
                  </Button>
                </div>
              ) : action.disabled ? null : (
                <div className="flex flex-col gap-2.5">
                  {quick.length ? (
                    <div className="grid grid-cols-2 gap-2">
                      {quick.map((a) => (
                        <Button key={a.href} tone={/^Up|^Long/.test(a.label) ? "up" : /^Down|^Short/.test(a.label) ? "down" : "secondary"} disabled={busy} onClick={() => void run(a)} data-testid="blink-action">
                          {a.label}
                        </Button>
                      ))}
                    </div>
                  ) : null}
                  {forms.map((a) => (
                    <form
                      key={a.href}
                      className="flex flex-col gap-2 rounded-xl border border-line p-3"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void run(a);
                      }}
                    >
                      <div className="grid grid-cols-[1fr_120px] gap-2">
                        {a.parameters!.map((p) =>
                          p.type === "select" ? (
                            <select key={p.name} aria-label={p.label ?? p.name} className="h-10 rounded-[10px] border border-line bg-surface-2 px-2.5 text-[13.5px] text-text" value={values[p.name] ?? ""} onChange={(e) => setValues((v) => ({ ...v, [p.name]: e.target.value }))}>
                              <option value="">{p.label ?? p.name}</option>
                              {p.options?.map((o) => (
                                <option key={o.value} value={o.value}>
                                  {o.label}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <input key={p.name} aria-label={p.label ?? p.name} placeholder="USDC" inputMode="decimal" className="num h-10 rounded-[10px] border border-line bg-surface-2 px-2.5 text-[13.5px] text-text placeholder:text-text-3" value={values[p.name] ?? ""} onChange={(e) => setValues((v) => ({ ...v, [p.name]: e.target.value }))} />
                          ),
                        )}
                      </div>
                      <Button type="submit" tone="secondary" disabled={busy}>
                        {a.label}
                      </Button>
                    </form>
                  ))}
                </div>
              )}
              {links.map((a) => (
                <a key={a.href} href={a.href} className="text-[13px] font-strong text-primary underline-offset-4 hover:underline">
                  {a.label}
                </a>
              ))}
              {busy ? (
                <p className="text-[13px] text-text-2" role="status" data-testid="blink-busy">
                  {step.label}...
                </p>
              ) : null}
              {step.kind === "error" ? <ErrorNote message={step.message} /> : null}
              {choosing && !wallet ? (
                <div className="flex flex-col gap-2 rounded-xl border border-line p-3" data-testid="blink-wallets">
                  <p className="text-[13px] text-text-2">Choose a Solana wallet. It signs this one transaction and pays the network fee (devnet SOL).</p>
                  {wallets.length === 0 ? (
                    <p className="text-[13px] text-text-3">
                      No Solana wallet found in this browser.{" "}
                      <a className="text-primary underline-offset-4 hover:underline" href="https://solflare.com/download" target="_blank" rel="noreferrer">
                        Get Solflare
                      </a>
                      .
                    </p>
                  ) : (
                    wallets.map((w) => (
                      // eslint-disable-next-line @next/next/no-img-element -- a wallet's own data-URL icon
                      <Button key={w.name} tone="secondary" onClick={() => void choose(w)} data-wallet={w.name} icon={w.icon ? <img src={w.icon} alt="" className="size-4 rounded" /> : <WalletIcon className="size-4" aria-hidden />}>
                        {w.name}
                      </Button>
                    ))
                  )}
                </div>
              ) : null}
            </div>
          </>
        )}
      </Card>
      <div className="flex flex-col gap-2 px-1 text-[12.5px] leading-[19px] text-text-3">
        <p>
          {wallet ? (
            <>
              Signing with {wallet.wallet.name}, <span className="num">{short(wallet.account.address)}</span>.{" "}
            </>
          ) : null}
          Your wallet signs one transaction and pays its network fee; it opens your Tredio account and draws test USDC from the faucet when it needs to. Solana devnet: every balance is a test asset.
        </p>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <button type="button" className={cn("inline-flex items-center gap-1.5 font-strong text-text-2 hover:text-text")} onClick={() => void link.copy(blinkUrl, "Blink link copied")}>
            {link.copied ? <Check className="size-3.5 text-up" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
            {link.copied ? "Copied" : "Copy this Blink's link"}
          </button>
          <button type="button" className="inline-flex items-center gap-1.5 font-strong text-text-2 hover:text-text" title="For a wallet or any other Blink client" onClick={() => void raw.copy(`solana-action:${actionUrl(identifier)}`, "Action URL copied")}>
            {raw.copied ? <Check className="size-3.5 text-up" aria-hidden /> : <Zap className="size-3.5" aria-hidden />}
            {raw.copied ? "Copied" : "Copy the action URL"}
          </button>
        </div>
      </div>
    </div>
  );
}
