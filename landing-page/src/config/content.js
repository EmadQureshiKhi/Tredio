// Home page copy and pictures, shared by the wide and the phone layouts so both always say the same thing.
// The engravings in public/assets/art are the owner's own; where every picture comes from is in ASSETS.md.

export const ART = (name) => `/assets/art/${name}.webp`;

// The statement after the hero: each line fills in as it scrolls past, then a picture opens after the word named.
export const STATEMENT = [
  { line: "Trade what the internet watches.", after: 3, art: "vesuvius" },
  { line: "Scored 0 to 100.", after: 1, art: "pyramid" },
  { line: "Signed on Solana.", after: 2, art: "library" },
  { line: "Settled in USDC.", after: 2, art: "harbor" },
];

// How it works: five scenes in a row, each with an engraving.
export const HOW_IT_WORKS = [
  {
    art: "vesuvius",
    heading: "A topic starts trending. Tredio's radar spots it and proposes a market.",
    label: "Radar",
    detail: "Signals",
    description: "Social posts, news, pageviews and on-chain flows feed it, around the clock.",
  },
  {
    art: "beam",
    heading: "Six oracle signers each score its attention from 0 to 100, and four must agree before Solana records it.",
    label: "Oracle",
    detail: "4 of 6 signers",
    description: "The program checks every signature over the exact report bytes, an hourly public audit checks them again, and one signer runs in a hardware enclave Google attests.",
  },
  {
    art: "harbor",
    heading: "Take a side on where the attention goes: Up or Down on the order book, an attention perp, or its coin.",
    label: "Markets",
    detail: "USDC",
    description: "Up/Down series, perps up to 3x and trend coins, all in one Solana program.",
  },
  {
    art: "hall",
    heading: "Connect Solflare or use a passkey. One approval opens a week of trading without prompts.",
    label: "Account",
    detail: "Session key",
    description: "The session's limits live on chain, and Tredio pays the fees, so you never need SOL.",
  },
  {
    art: "library",
    heading: "Every trade settles on Solana, and anyone can check the programs, the index and the vault.",
    label: "Proof",
    detail: "Open source",
    description: "Reproducible builds, IDLs on chain, and a public check that the vault covers what it owes.",
  },
];

// The four tracks Tredio fits. `focus` places the picture in its tile (0 to 1 across and down).
export const TRACKS = [
  {
    id: "01",
    name: "Perps",
    title: "Long or short a narrative, up to 3x.",
    description:
      "Attention perps fill at the next signed oracle report, not at a price anyone has already seen. Funding moves with the skew between longs and shorts, and keepers liquidate positions that fall under their margin.",
    art: "harbor",
    focus: [0.3, 0.3],
  },
  {
    id: "02",
    name: "Prediction markets",
    title: "Will attention close above where it opened?",
    description:
      "Every trend runs 24-hour and 7-day Up/Down series on Tredio's own on-chain order book. A complete set costs 1 USDC, the winning side redeems for 1 USDC, and every open series holds exactly 1 USDC per set.",
    art: "pool",
    focus: [0.5, 0.45],
  },
  {
    id: "03",
    name: "Social trading",
    title: "Your calls build a record. Good records get followed.",
    description:
      "Post calls on trends and the leaderboard keeps score. Followers copy a trader's perps within their own caps, leaders can sell early access to their signals, and whoever surfaced a trend first earns a share of its fees.",
    art: "rider",
    focus: [0.74, 0.3],
  },
  {
    id: "04",
    name: "Agents",
    title: "Agents read the index and trade by the rules you set.",
    description:
      "An MCP server and a pay-per-call x402 API give agents the index and the markets. Autopilot trades your rules through a session key the program caps by action, by day and by time.",
    art: "athena",
    focus: [0.22, 0.25],
  },
];

// Example markets: illustrations of the three market kinds, not live trends (the app lists those).
export const EXAMPLES = [
  {
    ticker: "SOLANA",
    assetClass: "Crypto",
    marketType: "Up / Down",
    network: "Solana devnet",
    quote:
      "Solana is all over the feed. Will its attention index close the day above where it opened? Buy UP or DOWN on the order book: each winning token redeems for 1 USDC, each losing one for nothing.",
    art: "temple",
  },
  {
    ticker: "AI AGENTS",
    assetClass: "Narrative",
    marketType: "Attention perp",
    network: "Solana devnet",
    quote:
      "A narrative has no ticker, but its attention does. Go long up to 3x while the story spreads, or short it as the feed moves on. Orders fill at the next oracle report.",
    art: "helmet",
  },
  {
    ticker: "HEATWAVE",
    assetClass: "Topic",
    marketType: "Trend coin",
    network: "Solana devnet",
    quote:
      "A heatwave takes over the timeline. Back it early with its own coin on a bonding curve, and watch the floor rise with its peak attention.",
    art: "pyramid",
  },
];

export const NUMBERS_LEAD = "Attention has a price. Now it has a market.";

// The numbers, top plate first; `tex` is the drawing on the plate of the exploded index.
export const NUMBERS = [
  {
    number: "100",
    heading: "Attention, scored 0 to 100",
    content: "Five sources become one index. The oracle checks it every minute and records it on Solana when it moves, and at least every seven minutes.",
    tex: "wave",
  },
  {
    number: "6",
    heading: "Oracle signers, and four must agree",
    content: "The registry accepts a report only with four of its six signers' Ed25519 signatures over its exact bytes. One signs from inside a hardware enclave, and anyone can check its attestation.",
    tex: "signers",
  },
  {
    number: "1",
    heading: "Each winning token pays 1 USDC",
    content: "UP and DOWN trade between 0 and 1 USDC. At settlement the winning side pays 1 USDC a token, the other side nothing.",
    tex: "book",
  },
  {
    number: "0",
    heading: "SOL you need to trade",
    content: "Tredio's sponsor pays every fee and rent, after checking each instruction. You approve once, and a session trades within its limits.",
    tex: "chip",
  },
  {
    number: "20",
    heading: "Theorems about the money",
    content: "A Lean model proves the money rules: complete sets stay fully backed, fills and settlements conserve USDC, and payouts stay bounded.",
    tex: "vault",
  },
];
