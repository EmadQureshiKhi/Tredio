import Link from "next/link";
import LegalPage, { ExternalLink } from "@/components/legal/LegalPage";
import { legalMetadata } from "@/config/legal";
import { DEPLOYMENT, SECURITY_EMAIL, explorer } from "@/config/deployment";

// The policy the programs' security.txt names (policy: https://tredio.bid/security).
export const metadata = legalMetadata({
  path: "/security",
  title: "Security",
  description: "How to report a security issue in Tredio's Solana programs, services or app, what is in scope, and how to check the deployed programs yourself.",
});

const Email = () => <a href={`mailto:${SECURITY_EMAIL}`}>{SECURITY_EMAIL}</a>;
const Addr = ({ a }) => (
  <a href={explorer(a)} target="_blank" rel="noopener noreferrer" className="font-mono text-[0.92em] [overflow-wrap:anywhere]">
    {a}
  </a>
);

const sections = [
  {
    id: "report",
    title: "Report an issue",
    body: (
      <>
        <p>
          Write to <Email /> before you share a security issue anywhere else. A person reads every report. Please
          include what you found, the steps or transactions that show it, what an attacker could gain, and how to
          reach you.
        </p>
        <p>
          We reply as soon as we can, keep you posted while we work on a fix, and credit you when it ships unless you
          would rather we did not.
        </p>
      </>
    ),
  },
  {
    id: "scope",
    title: "What is in scope",
    body: (
      <>
        <ul>
          <li>
            Tredio&apos;s Solana programs: <code>tredio</code> (accounts, sessions, the registry, series, the order book,
            perps and coins) and <code>tredio_faucet</code> (test USDC on devnet).
          </li>
          <li>The sponsor that pays fees, the oracle signers and coordinator, the keeper, the indexer and the backend API.</li>
          <li>The app at app.tredio.bid, including passkey and wallet sign-in and session keys.</li>
        </ul>
        <p>
          Out of scope: denial of service by volume, findings that need a compromised device or wallet, social
          engineering, and reports from automated scanners without a working example.
        </p>
      </>
    ),
  },
  {
    id: "rules",
    title: "Testing in good faith",
    body: (
      <>
        <p>Tredio runs on Solana devnet, where every asset is a test asset. While you research:</p>
        <ul>
          <li>test on devnet only, and with accounts you own;</li>
          <li>do not access, change or drain other people&apos;s accounts beyond what proves the issue;</li>
          <li>do not degrade the service for others, for example by draining the sponsor&apos;s budget on purpose;</li>
          <li>give us reasonable time to fix an issue before you publish it.</li>
        </ul>
        <p>
          If you follow these rules, we will not pursue or support legal action against you for your research. There
          is no paid bounty while Tredio runs on devnet.
        </p>
      </>
    ),
  },
  {
    id: "enforced",
    title: "What the programs enforce",
    body: (
      <ul>
        <li>
          The registry records an index report only when a threshold of distinct members of its signer set (4 of 6
          today) signed its exact bytes, checked through Solana&apos;s Ed25519 precompile. One signer runs in Google
          Cloud Confidential Space with its key made in memory; <code>pnpm verify:enclave</code> checks Google&apos;s
          attestation of it from public data, and anyone can pull the exact image the attestation names. Signers answer
          only requests the coordinator signed.
        </li>
        <li>
          A trading account is owned by a wallet or a passkey (checked through the secp256r1 precompile). A session key
          may only do the actions it was granted, until its end time, within a daily USDC cap.
        </li>
        <li>
          Every open Up/Down series holds 1 USDC per complete set, the vault covers every balance the program records,
          and the perps pool covers its open positions closed at today&apos;s index; <code>pnpm verify</code> in the
          repository checks all three on devnet.
        </li>
        <li>Only the program&apos;s upgrade authority can initialise its configuration.</li>
        <li>
          No single key can change the code: both programs&apos; upgrade authority is a Squads multisig that needs two of
          its three members to approve a release, and <code>pnpm verify</code> reads its members and threshold from the
          chain. On devnet the team holds all three member keys; independent members come with mainnet.
        </li>
      </ul>
    ),
  },
  {
    id: "verify",
    title: "Check the deployed programs",
    body: (
      <>
        {DEPLOYMENT ? (
          <>
            <p>
              On Solana {DEPLOYMENT.cluster}, the <code>tredio</code> program is <Addr a={DEPLOYMENT.programs.tredio} /> and
              the faucet is <Addr a={DEPLOYMENT.programs.faucet} />. Both run builds anyone can reproduce with{" "}
              <ExternalLink href="https://github.com/Ellipsis-Labs/solana-verifiable-build">solana-verify</ExternalLink>,
              and their IDLs are published on chain.
            </p>
            <ul>
              <li>
                <code>tredio</code> executable sha256: <code className="[overflow-wrap:anywhere]">{DEPLOYMENT.builds.tredio}</code>
              </li>
              <li>
                <code>tredio_faucet</code> executable sha256:{" "}
                <code className="[overflow-wrap:anywhere]">{DEPLOYMENT.builds.tredio_faucet}</code>
              </li>
            </ul>
          </>
        ) : (
          <p>Both programs run builds anyone can reproduce with solana-verify, and their IDLs are published on chain.</p>
        )}
        <p>
          The source code and the steps to rebuild it are on the <Link href="/source">source page</Link>.
        </p>
      </>
    ),
  },
  {
    id: "audits",
    title: "Audits",
    body: (
      <p>
        No third party has audited Tredio yet. The programs are checked by invariant fuzzing, static analysis,
        Clippy&apos;s security lints, dependency audits and a Lean model of the money rules; SECURITY.md in the
        repository lists what each check covers and what it found.
      </p>
    ),
  },
];

export default function SecurityPage() {
  return (
    <LegalPage
      path="/security"
      kicker="Security"
      title="Security"
      intro="How to report a security issue, what is in scope, and how to check the programs that run Tredio."
      sections={sections}
    />
  );
}
