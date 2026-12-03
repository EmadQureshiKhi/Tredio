import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { AccountRole, type Address, getAddressDecoder, getAddressEncoder, type Instruction, type KeyPairSigner, type TransactionSigner } from "@solana/kit";
import { type OwnerApproval, type OwnerApprovalRequest, ownerApprovalDigest, pdas, tredio } from "@tredio/sdk/browser";
import type { WalletAccount } from "@wallet-standard/base";
import { ownerApprovals } from "@/lib/api";
import { CLUSTER, PASSKEY_RP_ID } from "@/lib/config";
import { base64Decode, base64Encode, hexDecode, hexEncode, randomBytes, utf8 } from "@/lib/solana/encoding";
import { budget, execute, FIRST_INSTRUCTION, lookupTables, MAX_TRANSACTION_BYTES, type Sent, SPONSOR, sponsorSigner, transactionSize } from "@/lib/solana/tx";
import { fetchTradingAccounts, readAccount } from "@/lib/trade/reads";
import { type ActivationTicket, addressed, type OwnerAction, ownerActions, ownerChallenge, type OwnerRequest, passkeyOwnerCall, ticketInstruction, walletOwnerCall } from "./owner";
import { passkeysAvailable } from "./passkeys";
import { solvedTicket } from "./puzzle";
import { ALL_ACTIONS, addressOf, newSessionKeyPair, SESSION_DAILY_CAP, SESSION_DAYS, signerOf, signText as sessionSignText } from "./session-key";
import { clearPrivateKeys, clearSession, derivePrivateKeys, knownPasskey, loadPrivateKeys, loadSession, type Owner, type PrivateKeys, rememberPasskey, savePrivateKeys, saveSession, type StoredSession } from "./store";
import { assert, candidatePasskeys, createPasskey, approvalOf } from "./webauthn";
import { connect, disconnect, findWallet, type SolanaWallet, signText as walletSignText, walletSigner, WalletError } from "./wallets";

/** Compute units a passkey sign-up (opening, ticket, secp256r1 check and the session grant) gets. */
const SIGN_UP_UNITS = 120_000;

/**
 * The account layer. A Tredio account is a trading account on Solana (programs/tredio), a PDA
 * owned by one of:
 *
 * - A wallet (`["acct", wallet]`): Solflare, Phantom or any Wallet Standard wallet. It signs the
 *   account's opening and its session grant (one prompt), and owner requests (withdrawals, session
 *   changes) itself.
 * - A passkey (`["acct", sha256(passkey)]`): a WebAuthn P-256 key. It signs owner requests as
 *   assertions the program checks through the secp256r1 precompile; nothing else holds the account.
 *
 * Either way the app trades through a session key made on this device (session-key.ts): a week
 * long, every trading action, 500 USDC a day, enforced on chain, signing without prompts. The
 * sponsor pays every fee and rent, so nobody needs SOL; the backend's activation ticket lets it pay
 * for a new account.
 */

export type Ceremony = (
  | { flow: "wallet"; step: "connect" | "approve" | "sync" | "done" }
  | { flow: "sign-up"; step: "passkey" | "confirm" | "account" | "sync" | "done" }
  | { flow: "sign-in"; step: "find" | "confirm" | "session" | "sync" | "done" }
  | { flow: "renew"; step: "confirm" | "session" | "sync" | "done" }
) & {
  /** The share of the sign-up puzzle solved, while it runs long enough to mention (lib/account/puzzle.ts). */
  check?: number;
};

export type CeremonyStep = Ceremony["step"];
/** Hears each stage of a ceremony as it starts, for the account sheet's checklist. */
export type Progress = (c: Ceremony) => void;

export interface ActiveAccount {
  kind: "wallet" | "passkey";
  /** The trading account (a PDA): what every screen calls the account. */
  address: string;
  /** The wallet's address, or the passkey's compressed public key (hex). */
  owner: string;
  /** The session key's address. */
  sessionKey: string;
  /** When the trading session ends (unix seconds). */
  validUntil: number;
  /** USDC (raw) the session may move out per UTC day. */
  dailyLimit: bigint;
  walletName: string | null;
  credentialId: string | null;
}

/** A transaction the account sent: its signature, logs and the program's events. */
export type TxResult = Sent;

/** What a trade's instruction builder gets: the account, the key that signs for it, and who pays rent. */
export interface TradeContext {
  account: Address;
  signer: TransactionSigner;
  payer: TransactionSigner;
}

/** The trading session ended (or this device lost it); one prompt starts a new one. */
export class SessionExpiredError extends Error {}
/** A passkey answered, but no Tredio account exists for it. */
export class AccountNotFoundError extends Error {}

/** Extra instructions and fee options for an owner request (see `AccountService.owner`). */
export interface OwnerOptions {
  after?: (ctx: { holder: TransactionSigner; payer: TransactionSigner }) => Promise<Instruction[]>;
  selfPay?: boolean;
  computeUnits?: number;
}

/** The caller identity and vault key on this device. */
export interface PrivateIdentity {
  /** The identity's id: its Ed25519 public key as a base58 address (what the API names callers by). */
  id: string;
  /** Signs `message` (UTF-8) with the identity key; the signature is base64. */
  sign(message: string): Promise<string>;
  vaultKey: CryptoKey;
}

function identityOf(keys: PrivateKeys): PrivateIdentity {
  const seed = keys.identitySeed;
  return { id: getAddressDecoder().decode(ed25519.getPublicKey(seed)), sign: async (message) => base64Encode(ed25519.sign(utf8(message), seed)), vaultKey: keys.vaultKey };
}

const nowSec = () => Math.floor(Date.now() / 1000);
const addressBytes = (a: string) => Uint8Array.from(getAddressEncoder().encode(a as Address));
const WALLET_PICK = "tredio.wallet-name";

/** The message a wallet signs to derive its private-data keys: the same every time, for this account only. */
const privateKeysMessage = (account: string) => `Tredio private keys\naccount: ${account}\nThis signature unlocks your caller identity and notes on this device. It moves nothing.`;

export class AccountService {
  private meta: StoredSession | null = null;
  private keyPair: CryptoKeyPair | null = null;
  private sessionSigner: KeyPairSigner | null = null;
  private wallet: { wallet: SolanaWallet; account: WalletAccount } | null = null;
  private identity: PrivateIdentity | null = null;
  /** The session this device had when it ended, so renewing knows the account. */
  private ended: StoredSession | null = null;
  private restoring: Promise<ActiveAccount | null> | null = null;

  get active(): ActiveAccount | null {
    const m = this.meta;
    if (!m || !this.keyPair) return null;
    return {
      kind: m.owner.kind,
      address: m.account,
      owner: m.owner.kind === "wallet" ? m.owner.wallet : m.owner.passkey,
      sessionKey: m.sessionKey,
      validUntil: m.expires,
      dailyLimit: BigInt(m.dailyCap),
      walletName: m.owner.kind === "wallet" ? m.owner.walletName : null,
      credentialId: m.owner.kind === "passkey" ? m.owner.credentialId : null,
    };
  }

  get privateIdentity(): PrivateIdentity | null {
    return this.identity;
  }

  /** The account a session that ended belonged to (for the renew screen). */
  get endedAccount(): string | null {
    return this.ended?.account ?? null;
  }
  get endedKind(): "wallet" | "passkey" | null {
    return this.ended?.owner.kind ?? null;
  }

  /** Restores what this device holds, without a prompt. Concurrent calls share one restore. */
  restore(): Promise<ActiveAccount | null> {
    this.restoring ??= this.restoreOnce().finally(() => {
      this.restoring = null;
    });
    return this.restoring;
  }

  private async restoreOnce(): Promise<ActiveAccount | null> {
    const stored = await loadSession();
    if (!stored) return null;
    const onChain = await this.readSession(stored.meta.account as Address, stored.meta.sessionKey);
    if (onChain === undefined) {
      // The chain could not be read: trust what this device holds until a trade says otherwise.
      await this.use(stored.meta, stored.keyPair);
    } else if (!onChain || Number(onChain.expires) <= nowSec()) {
      this.ended = stored.meta;
      throw new SessionExpiredError("Your trading session ended.");
    } else {
      await this.use({ ...stored.meta, expires: Number(onChain.expires), dailyCap: onChain.dailyCap.toString(), allowed: onChain.allowed }, stored.keyPair);
    }
    const keys = await loadPrivateKeys(stored.meta.account);
    if (keys) this.identity = identityOf(keys);
    return this.active;
  }

  private async use(meta: StoredSession, keyPair: CryptoKeyPair) {
    this.meta = meta;
    this.keyPair = keyPair;
    this.sessionSigner = await signerOf(keyPair);
    this.ended = null;
  }

  /** The account's session for `key` as the program holds it; null without one, undefined when the chain could not be read. */
  async readSession(account: Address, key: string): Promise<tredio.Session | null | undefined> {
    try {
      const a = await readAccount(account);
      return a ? (a.sessions.find((s) => s.key === key) ?? null) : null;
    } catch {
      return undefined;
    }
  }

  private readAccount(account: Address) {
    return readAccount(account);
  }

  // --- Wallets -----------------------------------------------------------------------------------

  /**
   * Connects a wallet and makes its account the app's: opens the account if it has none (the
   * sponsor pays with the API's ticket) and grants this device a session, in one transaction the
   * wallet signs once.
   */
  async connectWallet(name: string, progress: Progress): Promise<ActiveAccount> {
    const wallet = findWallet(name);
    if (!wallet) throw new WalletError(`${name} is not available in this browser.`);
    progress({ flow: "wallet", step: "connect" });
    const account = await connect(wallet);
    this.wallet = { wallet, account };
    rememberWallet(wallet.name);
    const owner = account.address as Address;
    const acct = await pdas.walletAccount(owner);
    const existing = await this.readAccount(acct);
    const keyPair = await newSessionKeyPair();
    const session = await addressOf(keyPair);
    const expires = nowSec() + SESSION_DAYS * 86_400;
    const grant = ownerActions.grant(session, expires, ALL_ACTIONS, SESSION_DAILY_CAP);
    progress({ flow: "wallet", step: "approve" });
    const ticket: ActivationTicket | null = existing ? null : await solvedTicket({ wallet: owner }, (check) => progress({ flow: "wallet", step: "approve", check }));
    const signer = walletSigner(wallet, account);
    if (ticket) progress({ flow: "wallet", step: "approve" });
    await execute({
      computeUnits: 120_000,
      selfPayer: signer,
      selfPay: !existing && !ticket,
      build: async (payer) => {
        const ixs: Instruction[] = [];
        if (!existing) {
          if (ticket && payer.address !== owner) ixs.push(ticketInstruction(ticket, addressBytes(owner)));
          ixs.push(await tredio.getOpenWalletAccountInstructionAsync({ wallet: signer, payer, ticketExpires: BigInt(ticket?.expiresAt ?? 0) }));
        }
        for (const revoke of existing ? roomFor(existing, nowSec()) : []) ixs.push(...(await walletOwnerCall({ account: acct, wallet: signer, payer, action: ownerActions.revoke(revoke) })));
        ixs.push(...(await walletOwnerCall({ account: acct, wallet: signer, payer, action: grant })));
        return ixs;
      },
    });
    const meta: StoredSession = { account: acct, owner: { kind: "wallet", wallet: owner, walletName: wallet.name }, sessionKey: session, expires, dailyCap: SESSION_DAILY_CAP.toString(), allowed: ALL_ACTIONS };
    await saveSession(meta, keyPair);
    await this.use(meta, keyPair);
    this.identity = null;
    return this.active!;
  }

  /** The wallet that owns the active account, connected (a prompt only when the wallet asks for one). */
  private async ownerWallet(): Promise<{ wallet: SolanaWallet; account: WalletAccount }> {
    const m = this.meta ?? this.ended;
    if (!m || m.owner.kind !== "wallet") throw new Error("This account is not owned by a wallet.");
    const want = m.owner.wallet;
    if (this.wallet?.account.address === want) return this.wallet;
    const wallet = findWallet(m.owner.walletName) ?? null;
    if (!wallet) throw new WalletError(`${m.owner.walletName} is not available in this browser. Open Tredio where it is installed.`);
    const account = await connect(wallet, true).catch(() => connect(wallet));
    if (account.address !== want) throw new WalletError(`${wallet.name} is on another account. Switch it to ${want.slice(0, 4)}...${want.slice(-4)} and try again.`);
    this.wallet = { wallet, account };
    return this.wallet;
  }

  // --- Passkeys ----------------------------------------------------------------------------------

  /**
   * Creates a passkey and its account: one prompt makes the passkey, a second signs the account's
   * first request (this device's session), and the sponsor opens the account with both in one
   * transaction.
   */
  async signUp(progress: Progress): Promise<ActiveAccount> {
    await this.requirePasskeys();
    progress({ flow: "sign-up", step: "passkey" });
    const label = `Tredio ${new Date().toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}`;
    const created = await createPasskey({ id: PASSKEY_RP_ID, name: "Tredio" }, label);
    const passkeyHex = hexEncode(created.passkey);
    rememberPasskey(created.credentialId, passkeyHex);
    const acct = await pdas.passkeyAccount(created.passkey);
    // The sign-up puzzle runs while the person answers the second prompt; a slow device shows its
    // progress under whichever step is current.
    let at: Ceremony = { flow: "sign-up", step: "passkey" };
    const ticketing = solvedTicket({ passkey: passkeyHex }, (check) => progress({ ...at, check }));
    ticketing.catch(() => undefined);
    const keyPair = await newSessionKeyPair();
    const sessionSigner = await signerOf(keyPair);
    const expires = nowSec() + SESSION_DAYS * 86_400;
    const grant = ownerActions.grant(sessionSigner.address, expires, ALL_ACTIONS, SESSION_DAILY_CAP);
    progress((at = { flow: "sign-up", step: "confirm" }));
    const assertion = await assert(PASSKEY_RP_ID, ownerChallenge(acct, 0n, grant), created.credentialId);
    progress((at = { flow: "sign-up", step: "account" }));
    const ticket = await ticketing;
    if (!ticket) throw new Error("Tredio's API is not issuing activation tickets here, so a passkey account cannot be opened. Connect a wallet instead.");
    const seed = sha256(created.passkey);
    // The session key signs the opening too (an extra account the program ignores): the sponsor
    // pays only for transactions someone besides itself signed.
    const open = async (payer: TransactionSigner): Promise<Instruction[]> => {
      const ix = await tredio.getOpenPasskeyAccountInstructionAsync({ payer, passkey: created.passkey, ownerSeed: seed, ticketExpires: BigInt(ticket.expiresAt) });
      return [ticketInstruction(ticket, seed), { ...ix, accounts: [...ix.accounts, { address: sessionSigner.address, role: AccountRole.READONLY_SIGNER, signer: sessionSigner } as never] }];
    };
    // `first`: where precompile indices start counting, after the compute-budget instructions or at 0 without them.
    const both = (first: number) => async (payer: TransactionSigner) => [...(await open(payer)), ...(await passkeyOwnerCall({ account: acct, passkey: created.passkey, assertion, signer: sessionSigner, payer, action: grant, at: 2, first }))];
    // One transaction: through the deployment's lookup table with a compute budget, which fits
    // whatever client data the browser returns; without the table, only when it fits with no budget;
    // otherwise the opening, then the grant.
    const tables = await lookupTables().catch(() => null);
    if (tables && transactionSize([...budget(SIGN_UP_UNITS), ...(await both(FIRST_INSTRUCTION)(sponsorSigner()))], SPONSOR, tables) <= MAX_TRANSACTION_BYTES) {
      await execute({ computeUnits: SIGN_UP_UNITS, lookupTables: true, build: both(FIRST_INSTRUCTION) });
    } else if (transactionSize(await both(0)(sponsorSigner())) <= MAX_TRANSACTION_BYTES) {
      await execute({ noBudget: true, build: both(0) });
    } else {
      await execute({ computeUnits: 60_000, build: open });
      await execute({ computeUnits: 80_000, build: async (payer) => passkeyOwnerCall({ account: acct, passkey: created.passkey, assertion, signer: sessionSigner, payer, action: grant }) });
    }
    const meta: StoredSession = { account: acct, owner: { kind: "passkey", passkey: passkeyHex, credentialId: created.credentialId }, sessionKey: sessionSigner.address, expires, dailyCap: SESSION_DAILY_CAP.toString(), allowed: ALL_ACTIONS };
    await saveSession(meta, keyPair);
    await this.use(meta, keyPair);
    await this.capturePrivate(acct, created.prf.private ?? assertion.prf.private);
    return this.active!;
  }

  /**
   * Signs in with a passkey on a device without a session: the first prompt finds the account
   * (WebAuthn reveals a key only at creation, so it is recovered from the signature), the second
   * grants this device a session.
   */
  async signIn(progress: Progress): Promise<ActiveAccount> {
    await this.requirePasskeys();
    progress({ flow: "sign-in", step: "find" });
    const first = await assert(PASSKEY_RP_ID, randomBytes(32));
    const known = knownPasskey(first.credentialId);
    const candidates = known ? [hexDecode(known)] : candidatePasskeys(first);
    const accounts = await Promise.all(candidates.map((p) => pdas.passkeyAccount(p)));
    const found = await fetchTradingAccounts(accounts);
    const i = found.findIndex((a, k) => a.exists && hexEncode(Uint8Array.from(a.data.passkey)) === hexEncode(candidates[k]!));
    if (i < 0) throw new AccountNotFoundError("This passkey has no Tredio account yet. Create one instead.");
    const passkey = candidates[i]!;
    rememberPasskey(first.credentialId, hexEncode(passkey));
    await this.capturePrivate(accounts[i]!, first.prf.private);
    return this.startPasskeySession(accounts[i]!, passkey, first.credentialId, "sign-in", progress, null);
  }

  /** One prompt: a new week-long session for the account this device had. */
  async renewSession(progress: Progress): Promise<ActiveAccount> {
    const m = this.meta ?? this.ended ?? (await loadSession())?.meta ?? null;
    if (!m) throw new Error("Sign in first.");
    const stored = await loadSession();
    const keyPair = stored && stored.meta.account === m.account ? stored.keyPair : null;
    if (m.owner.kind === "passkey") return this.startPasskeySession(m.account as Address, hexDecode(m.owner.passkey), m.owner.credentialId, "renew", progress, keyPair);
    progress({ flow: "renew", step: "confirm" });
    const w = await this.ownerWallet();
    const kp = keyPair ?? (await newSessionKeyPair());
    const session = await addressOf(kp);
    const expires = nowSec() + SESSION_DAYS * 86_400;
    const existing = await this.readAccount(m.account as Address);
    const signer = walletSigner(w.wallet, w.account);
    progress({ flow: "renew", step: "session" });
    await execute({
      computeUnits: 80_000,
      selfPayer: signer,
      build: async (payer) => {
        const ixs: Instruction[] = [];
        for (const revoke of existing ? roomFor(existing, nowSec(), session) : []) ixs.push(...(await walletOwnerCall({ account: m.account as Address, wallet: signer, payer, action: ownerActions.revoke(revoke) })));
        ixs.push(...(await walletOwnerCall({ account: m.account as Address, wallet: signer, payer, action: ownerActions.grant(session, expires, ALL_ACTIONS, SESSION_DAILY_CAP) })));
        return ixs;
      },
    });
    const meta: StoredSession = { ...m, sessionKey: session, expires, dailyCap: SESSION_DAILY_CAP.toString(), allowed: ALL_ACTIONS };
    await saveSession(meta, kp);
    await this.use(meta, kp);
    return this.active!;
  }

  /**
   * Grants a session (renewing `keyPair` in place when given) with one passkey prompt, or two when
   * every session slot holds an active session and the soonest to end must be revoked first.
   */
  private async startPasskeySession(acct: Address, passkey: Uint8Array, credentialId: string, flow: "sign-in" | "renew", progress: Progress, keyPair: CryptoKeyPair | null): Promise<ActiveAccount> {
    const kp = keyPair ?? (await newSessionKeyPair());
    const signer = await signerOf(kp);
    const expires = nowSec() + SESSION_DAYS * 86_400;
    const onChain = await this.readAccount(acct);
    if (!onChain) throw new AccountNotFoundError("This passkey's account was not found.");
    const actions: OwnerAction[] = [...roomFor(onChain, nowSec(), signer.address).map((k) => ownerActions.revoke(k)), ownerActions.grant(signer.address, expires, ALL_ACTIONS, SESSION_DAILY_CAP)];
    let nonce = onChain.nonce;
    for (const action of actions) {
      progress({ flow, step: "confirm" });
      const assertion = await assert(PASSKEY_RP_ID, ownerChallenge(acct, nonce, action), credentialId);
      progress({ flow, step: "session" });
      await execute({ computeUnits: 80_000, build: async (payer) => passkeyOwnerCall({ account: acct, passkey, assertion, signer, payer, action }) });
      nonce += 1n;
    }
    const meta: StoredSession = { account: acct, owner: { kind: "passkey", passkey: hexEncode(passkey), credentialId }, sessionKey: signer.address, expires, dailyCap: SESSION_DAILY_CAP.toString(), allowed: ALL_ACTIONS };
    await saveSession(meta, kp);
    await this.use(meta, kp);
    return this.active!;
  }

  private async requirePasskeys() {
    const check = await passkeysAvailable();
    if (!check.ok) throw new Error(check.reason);
  }

  // --- Acting for the account --------------------------------------------------------------------

  /** Prompt-free: a trade signed by the session key, within its actions and daily cap. */
  async trade(build: (ctx: TradeContext) => Promise<Instruction[]>, computeUnits = 300_000): Promise<TxResult> {
    const m = this.meta;
    const signer = this.sessionSigner;
    if (!m || !signer) throw new SessionExpiredError("Sign in to trade.");
    if (m.expires <= nowSec()) {
      this.ended = m;
      this.meta = null;
      throw new SessionExpiredError("Your trading session ended.");
    }
    return execute({ computeUnits, build: (payer) => build({ account: m.account as Address, signer, payer }) });
  }

  /**
   * One owner prompt: a session change or a withdrawal, signed by the wallet (which may pay for
   * itself if the sponsor cannot) or by the passkey (read the nonce fresh, sign, send).
   * `destination` is the wallet a withdrawal goes to (a wallet owner's own by default).
   * `opts.after` adds instructions after the owner call in the same transaction, given the key that
   * signs beside the owner (the wallet, or the session key for a passkey) and the fee payer; with
   * it, a passkey owner's withdrawal goes to that key, so the instructions can move what it received.
   * `opts.selfPay` has a wallet owner pay the fee itself.
   */
  async owner(request: OwnerRequest | OwnerAction, destination?: Address | null, opts: OwnerOptions = {}): Promise<TxResult> {
    const m = this.meta;
    if (!m) throw new SessionExpiredError("Sign in first.");
    const acct = m.account as Address;
    const after = opts.after ?? (async () => []);
    if (m.owner.kind === "wallet") {
      const w = await this.ownerWallet();
      const signer = walletSigner(w.wallet, w.account);
      const action = await addressed(request, destination ?? (w.account.address as Address));
      const sent = await execute({
        computeUnits: opts.computeUnits ?? 80_000,
        selfPayer: signer,
        selfPay: opts.selfPay,
        build: async (payer) => [...(await walletOwnerCall({ account: acct, wallet: signer, payer, action, destination })), ...(await after({ holder: signer, payer }))],
      });
      if (action.__kind === "RevokeSession" && action.session === m.sessionKey) await this.forgetSession();
      return sent;
    }
    const onChain = await this.readAccount(acct);
    if (!onChain) throw new AccountNotFoundError("This account was not found on chain.");
    // Any key may carry the request; the session key does when this device holds one. The
    // destination is settled before the passkey signs, since the signature covers it.
    const signer = this.sessionSigner ?? (await signerOf(await newSessionKeyPair()));
    const to = opts.after && request.__kind === "Withdraw" ? signer.address : (destination ?? null);
    const action = await addressed(request, to);
    const assertion = await assert(PASSKEY_RP_ID, ownerChallenge(acct, onChain.nonce, action), m.owner.credentialId);
    const passkey = hexDecode(m.owner.passkey);
    const sent = await execute({
      computeUnits: opts.computeUnits ?? 80_000,
      build: async (payer) => [...(await passkeyOwnerCall({ account: acct, passkey, assertion, signer, payer, action, destination: to })), ...(await after({ holder: signer, payer }))],
    });
    if (action.__kind === "RevokeSession" && action.session === m.sessionKey) await this.forgetSession();
    return sent;
  }

  /** The wallet signer of a wallet-owned account (deposits from the wallet's own USDC). */
  async walletSigner(): Promise<TransactionSigner> {
    const w = await this.ownerWallet();
    return walletSigner(w.wallet, w.account);
  }

  /** The session signer (prompt-free; also the key that draws faucet USDC). */
  get session(): KeyPairSigner | null {
    return this.sessionSigner;
  }

  /** One owner prompt: approves an API action a session alone may not take (a follow, enabling a rule, a link). */
  async approve(request: OwnerApprovalRequest): Promise<OwnerApproval> {
    const m = this.meta;
    if (!m) throw new SessionExpiredError("Sign in first.");
    const challenge = await ownerApprovals.challenge(request.action);
    if (challenge.cluster !== CLUSTER) throw new Error(`Tredio's server runs on ${challenge.cluster}, but this app is on ${CLUSTER}.`);
    const digest = ownerApprovalDigest({ cluster: CLUSTER, account: m.account, request, nonce: challenge.nonce, expiresAt: challenge.expiresAt });
    if (m.owner.kind === "wallet") {
      const w = await this.ownerWallet();
      return { kind: "wallet", nonce: challenge.nonce, signature: await walletSignText(w.wallet, w.account, `Tredio approval\n${hexEncode(digest)}`) };
    }
    const a = await assert(PASSKEY_RP_ID, digest, m.owner.credentialId);
    return { kind: "passkey", nonce: challenge.nonce, ...approvalOf(a) };
  }

  /** Signs Tredio's sign-in message with the session key (no prompt). */
  async signForApi(message: (signer: string) => string): Promise<{ signer: string; signature: string }> {
    if (!this.meta || !this.keyPair) throw new SessionExpiredError("Sign in first.");
    const signer = this.meta.sessionKey;
    return { signer, signature: await sessionSignText(this.keyPair, message(signer)) };
  }

  /** One prompt: rebuilds the caller identity and vault key on this device. */
  async unlockPrivate(): Promise<PrivateIdentity> {
    const m = this.meta;
    if (!m) throw new Error("Sign in first.");
    if (m.owner.kind === "wallet") {
      const w = await this.ownerWallet();
      const sig = base64Decode(await walletSignText(w.wallet, w.account, privateKeysMessage(m.account)));
      await this.capturePrivate(m.account, sha256(sig));
    } else {
      const r = await assert(PASSKEY_RP_ID, randomBytes(32), m.owner.credentialId);
      await this.capturePrivate(m.account, r.prf.private);
      if (!this.identity) throw new Error("This passkey provider does not support the passkey extension Tredio needs for private keys (PRF). iCloud Keychain, Google Password Manager and 1Password do.");
    }
    return this.identity!;
  }

  private async capturePrivate(account: string, secret: Uint8Array | null) {
    if (!secret) return;
    const keys = await derivePrivateKeys(secret);
    secret.fill(0);
    await savePrivateKeys(account, keys).catch(() => undefined);
    this.identity = identityOf(keys);
  }

  private async forgetSession() {
    this.ended = this.meta;
    this.meta = null;
    this.keyPair = null;
    this.sessionSigner = null;
    await clearSession();
  }

  /** Signs out on this device: forgets the session, the private keys and the wallet connection. */
  async logout() {
    const w = this.wallet;
    this.meta = null;
    this.keyPair = null;
    this.sessionSigner = null;
    this.identity = null;
    this.ended = null;
    this.wallet = null;
    await clearSession();
    await clearPrivateKeys();
    // Last: a wallet may take its time to answer, and the session key is already gone.
    if (w) await disconnect(w.wallet).catch(() => undefined);
  }
}

/**
 * Sessions to revoke so one more fits: none while a slot is free or expired (a grant takes it), or
 * when `keep` already holds one (a renewal); otherwise the active session that ends soonest.
 */
export function roomFor(a: Pick<tredio.TradingAccount, "sessions">, now: number, keep?: string): Address[] {
  const empty = "11111111111111111111111111111111";
  if (keep && a.sessions.some((s) => s.key === keep)) return [];
  if (a.sessions.some((s) => s.key === empty || Number(s.expires) < now)) return [];
  const soonest = [...a.sessions].sort((x, y) => Number(x.expires) - Number(y.expires))[0];
  return soonest ? [soonest.key] : [];
}

function rememberWallet(name: string) {
  try {
    localStorage.setItem(WALLET_PICK, name);
  } catch {
    // Storage blocked.
  }
}

/** The wallet this device last connected, to list it first. */
export function lastWallet(): string | null {
  try {
    return localStorage.getItem(WALLET_PICK);
  } catch {
    return null;
  }
}

export type { Owner };
