import Link from "next/link";
import LegalPage, { Contact, Table } from "@/components/legal/LegalPage";
import { legalMetadata } from "@/config/legal";

export const metadata = legalMetadata({
  path: "/cookies",
  title: "Cookie policy",
  description:
    "Tredio sets no cookies and runs no analytics. This page lists the browser storage the app uses to work.",
});

const sections = [
  {
    id: "no-cookies",
    title: "No cookies, no trackers",
    body: (
      <>
        <p>
          The website at tredio.bid and the app at app.tredio.bid <strong>set no cookies</strong>. They run no
          analytics, advertising or social-media trackers, and they do not load third-party scripts that could set
          their own. That is why you will not see a cookie banner here.
        </p>
        <p>
          If we ever add analytics or anything else that is not strictly necessary, we will update this page first
          and ask for your consent where the law requires it.
        </p>
      </>
    ),
  },
  {
    id: "storage",
    title: "Browser storage the app uses",
    body: (
      <>
        <p>
          The app keeps a few items in your browser&apos;s own storage so that it works. They stay on your device,
          are only readable by app.tredio.bid, and are strictly necessary for the features you use:
        </p>
        <Table
          head={["Name", "Where", "What it is for", "How long"]}
          rows={[
            ["Account and session store", "IndexedDB", "Who owns your trading account (a wallet or a passkey) and your session key, whose private half the browser cannot export, so you trade on Solana devnet without a prompt each time.", "Until the session ends or you clear site data"],
            ["Private key store", "IndexedDB", "The keys that sign your calls and posts and open your private data, wrapped under a key the browser cannot export.", "Until you clear site data"],
            [<code key="t">tredio.api-token</code>, "Local storage", "Your sign-in token for the Tredio backend.", "Until it expires or you sign out"],
            [<code key="a">tredio.account-hint</code>, "Local storage", "Whether this browser holds a Tredio account, so the first screen shows the right layout while your session loads.", "Until you sign out or clear site data"],
            [<code key="w">tredio.wallet-name</code>, "Local storage", "Which wallet you connected with, so the app offers it first next time.", "Until you clear site data"],
            [<code key="p">tredio.passkeys</code>, "Local storage", "The public keys of passkeys used on this device, so signing in again needs no key recovery.", "Until you clear site data"],
            [<code key="e">tredio.theme</code>, "Local storage", "Light or dark theme, if you picked one.", "Until you change it or clear site data"],
            [<code key="f">tredio.push.topics</code>, "Local storage", "Which notification topics you turned on.", "Until you change them or clear site data"],
            [<code key="g">tredio.push.added</code>, "Local storage", "Notification topics added after you chose your list, so each is added once.", "Until you clear site data"],
            [<code key="h">tredio.waitlist</code>, "Local storage", "The email you joined the Mainnet waitlist with, and whether you closed its banner, so the app shows that you joined.", "Until you clear site data"],
          ]}
        />
        <p>
          Your wallet&apos;s keys stay in your wallet, and your passkey is kept by your device or password manager, never by Tredio. The marketing website at
          tredio.bid stores nothing in your browser.
        </p>
      </>
    ),
  },
  {
    id: "control",
    title: "How to remove it",
    body: (
      <p>
        You can clear all of it at any time in your browser&apos;s settings (site data for app.tredio.bid). You will
        then need your wallet or passkey to sign in again, and nothing else is lost: your account and assets live on Solana, not in your browser,
        and your private data is stored encrypted by the backend. More about what we store is in the{" "}
        <Link href="/privacy">privacy policy</Link>.
      </p>
    ),
  },
  {
    id: "contact",
    title: "Contact",
    body: (
      <p>
        Questions about this policy: <Contact />.
      </p>
    ),
  },
];

export default function CookiesPage() {
  return (
    <LegalPage
      path="/cookies"
      title="Cookie policy"
      intro="Short, because there is not much to say: Tredio uses no cookies."
      sections={sections}
    />
  );
}
