// Home page copy, shared by the desktop and phone layouts so both always say the same thing.
// Where each picture in public/assets/img comes from is in ASSETS.md.

// How it works: the slider after the hero (phones show it as its own slider).
export const HOW_IT_WORKS = [
  {
    image: "/assets/img/topics-islands.jpg",
    heading: "A topic starts trending. Tredio's radar spots it and proposes a market.",
    label: "Radar",
    detail: "Signals",
    description: "Social posts, news, pageviews and on-chain flows feed it, around the clock.",
  },
  {
    image: "/assets/img/crypto-chart.jpg",
    heading: "Six oracle signers each score its attention from 0 to 100, and four must agree before Solana records it.",
    label: "Oracle",
    detail: "4 of 6 signers",
    description: "The program checks every signature over the exact report bytes, an hourly public audit checks them again, and one signer runs in a hardware enclave Google attests.",
  },
  {
    image: "/assets/img/topics-trend-every-day.jpg",
    heading: "Take a side on where the attention goes: Up or Down on the order book, an attention perp, or its coin.",
    label: "Markets",
    detail: "USDC",
    description: "Up/Down series, perps up to 3x and trend coins, all in one Solana program.",
  },
  {
    image: "/assets/img/attention-eye.jpg",
    heading: "Connect Solflare or use a passkey. One approval opens a week of trading without prompts.",
    label: "Account",
    detail: "Session key",
    description: "The session's limits live on chain, and Tredio pays the fees, so you never need SOL.",
  },
  {
    image: "/assets/img/crypto-act-narrative.jpg",
    heading: "Every trade settles on Solana, and anyone can check the programs, the index and the vault.",
    label: "Proof",
    detail: "Open source",
    description: "Reproducible builds, IDLs on chain, and a public check that the vault covers what it owes.",
  },
];

// The four tracks Tredio fits, as cards.
export const TRACKS = [
  {
    id: "01",
    name: "Perps",
    background: "bg-[#6F61D1]",
    title: "Long or short a narrative, up to 3x.",
    description:
      "Attention perps fill at the next signed oracle report, not at a price anyone has already seen. Funding moves with the skew between longs and shorts, and keepers liquidate positions that fall under their margin.",
    image: "/assets/img/topics-tiles.jpg",
    alt: "A field of dark glass tiles rising in blocks under a soft light",
  },
  {
    id: "02",
    name: "Prediction markets",
    background: "bg-[#4C4496]",
    title: "Will attention close above where it opened?",
    description:
      "Every trend runs 24-hour and 7-day Up/Down series on Tredio's own on-chain order book. A complete set costs 1 USDC, the winning side redeems for 1 USDC, and every open series holds exactly 1 USDC per set.",
    image: "/assets/img/token-cards.jpg",
    alt: "Coin cards in pastel colours fanned out in a circle on black",
  },
  {
    id: "03",
    name: "Social trading",
    background: "bg-[#281F5E]",
    title: "Your calls build a record. Good records get followed.",
    description:
      "Post calls on trends and the leaderboard keeps score. Followers copy a trader's perps within their own caps, leaders can sell early access to their signals, and whoever surfaced a trend first earns a share of its fees.",
    image: "/assets/img/ai-thumbnails.jpg",
    alt: "Hundreds of small portrait thumbnails scattered in clusters across a white page",
  },
  {
    id: "04",
    name: "Agents",
    background: "bg-[#110F28]",
    title: "Agents read the index and trade by the rules you set.",
    description:
      "An MCP server and a pay-per-call x402 API give agents the index and the markets. Autopilot trades your rules through a session key the program caps by action, by day and by time.",
    image: "/assets/img/topics-cells.jpg",
    alt: "Glowing violet and blue cells spread across black, each one on its own",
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
    image: "/assets/img/example-updown.webp",
    alt: "A Solana Up/Down market: UP at 0.62 USDC, DOWN at 0.38 USDC, attention index 71.4, beside its order book with house quotes tagged",
  },
  {
    ticker: "AI AGENTS",
    assetClass: "Narrative",
    marketType: "Attention perp",
    network: "Solana devnet",
    quote:
      "A narrative has no ticker, but its attention does. Go long up to 3x while the story spreads, or short it as the feed moves on. Orders fill at the next oracle report.",
    image: "/assets/img/example-agents.webp",
    alt: "An AI agents attention perp: a 3x long ticket beside the rising index",
  },
  {
    ticker: "HEATWAVE",
    assetClass: "Topic",
    marketType: "Trend coin",
    network: "Solana devnet",
    quote:
      "A heatwave takes over the timeline. Back it early with its own coin on a bonding curve, and watch the floor rise with its peak attention.",
    image: "/assets/img/example-heatwave.webp",
    alt: "A heatwave trend coin on its bonding curve with its rising floor, beside an oracle report signed by 4 of 6 signers",
  },
];

// The numbers section.
export const NUMBERS = [
  {
    number: "100",
    heading: "Attention, scored 0 to 100",
    content: "Six sources become one index. The oracle checks it every minute and records it on Solana when it moves, and at least every seven minutes.",
    image: "/assets/img/attention-cat.jpg",
    alt: "An illustrated lavender cat in a hoodie trading Up and Down at a desk in a library",
  },
  {
    number: "6",
    heading: "Oracle signers, and four must agree",
    content: "The registry accepts a report only with four of its six signers' Ed25519 signatures over its exact bytes. One signs from inside a hardware enclave, and anyone can check its attestation.",
    image: "/assets/img/market-opens.webp",
    alt: "World map with clocks in several time zones",
  },
  {
    number: "1",
    heading: "Each winning token pays 1 USDC",
    content: "UP and DOWN trade between 0 and 1 USDC. At settlement the winning side pays 1 USDC a token, the other side nothing.",
    image: "/assets/img/rising-chart.jpg",
    alt: "A glowing line chart rising through glass panes",
  },
  {
    number: "0",
    heading: "SOL you need to trade",
    content: "Tredio's sponsor pays every fee and rent, after checking each instruction. You approve once, and a session trades within its limits.",
    image: "/assets/img/no-gas-cat.jpg",
    alt: "An illustrated lavender cat in a hoodie being patted on the head beside a glowing phone in a cheering stadium",
  },
  {
    number: "15",
    heading: "Theorems about the money",
    content: "A Lean model proves the money rules: complete sets stay fully backed, fills and settlements conserve USDC, and payouts stay bounded.",
    image: "/assets/img/topics-wave.jpg",
    alt: "A wave of violet and lime particles flowing across a dark field",
  },
];
