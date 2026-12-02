import LegalPage, { ExternalLink } from "@/components/legal/LegalPage";
import { legalMetadata } from "@/config/legal";
import { DEPLOYMENT, SECURITY_EMAIL, SOURCE_URL, explorer } from "@/config/deployment";

// Where the programs' security.txt sends people for the code (source_code: https://tredio.bid/source).
export const metadata = legalMetadata({
  path: "/source",
  title: "Source code",
  description: "Where Tredio's source code lives, and how to rebuild the Solana programs and check that the deployed bytes match.",
});

const Addr = ({ a }) => (
  <a href={explorer(a)} target="_blank" rel="noopener noreferrer" className="font-mono text-[0.92em] [overflow-wrap:anywhere]">
    {a}
  </a>
);

const sections = [
  {
    id: "repository",
    title: "The repository",
    body: SOURCE_URL ? (
      <p>
        Tredio&apos;s source code, the programs, services, app and this website included, is at{" "}
        <ExternalLink href={SOURCE_URL}>{SOURCE_URL.replace(/^https?:\/\//, "")}</ExternalLink>.
      </p>
    ) : (
      <p>
        The public repository is being prepared. Until it is published here, write to{" "}
        <a href={`mailto:${SECURITY_EMAIL}`}>{SECURITY_EMAIL}</a> for access to the source of the deployed programs.
      </p>
    ),
  },
  {
    id: "programs",
    title: "The deployed programs",
    body: DEPLOYMENT ? (
      <>
        <p>On Solana {DEPLOYMENT.cluster}:</p>
        <ul>
          <li>
            <code>tredio</code>: <Addr a={DEPLOYMENT.programs.tredio} />
          </li>
          <li>
            <code>tredio_faucet</code>: <Addr a={DEPLOYMENT.programs.faucet} />
          </li>
          <li>
            the attention index registry: <Addr a={DEPLOYMENT.accounts.registry} />, trusting{" "}
            {DEPLOYMENT.oracle.threshold} of {DEPLOYMENT.oracle.signers.length} signers
          </li>
        </ul>
      </>
    ) : (
      <p>The program addresses are listed in the repository&apos;s deployment record.</p>
    ),
  },
  {
    id: "rebuild",
    title: "Rebuild and compare",
    body: (
      <>
        <p>
          Each program is built in the Solana Foundation&apos;s verifiable-build image with{" "}
          <ExternalLink href="https://github.com/Ellipsis-Labs/solana-verifiable-build">solana-verify</ExternalLink>, so
          the same commit always gives the same bytes. To check one:
        </p>
        <pre className="overflow-x-auto rounded-xl border border-white/10 bg-white/[0.03] p-4 text-[12px] leading-[1.7]">
          <code>{`solana-verify build --library-name tredio \\
  --cargo-build-sbf-args=--tools-version=v1.57 "$PWD/programs"
solana-verify get-executable-hash programs/target/deploy/tredio.so
solana-verify get-program-hash ${DEPLOYMENT?.programs.tredio ?? "<program id>"} --url devnet`}</code>
        </pre>
        {DEPLOYMENT && (
          <p>
            Both hashes should be <code className="[overflow-wrap:anywhere]">{DEPLOYMENT.builds.tredio}</code> for{" "}
            <code>tredio</code>, and <code className="[overflow-wrap:anywhere]">{DEPLOYMENT.builds.tredio_faucet}</code>{" "}
            for <code>tredio_faucet</code>.
          </p>
        )}
        <p>
          The IDLs are on chain through the program metadata program, so explorers and clients can decode every
          instruction and account.
        </p>
      </>
    ),
  },
];

export default function SourcePage() {
  return (
    <LegalPage
      path="/source"
      kicker="Source"
      title="Source code"
      intro="Where the code lives, and how to check that what runs on Solana is what it says."
      sections={sections}
      showUpdated={false}
    />
  );
}
