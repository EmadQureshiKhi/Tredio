// The "Built with" section: what Tredio runs on and where its attention data comes from.
// The stack is set as names; the data sources' logo files live in public/assets/logos, each taken
// unmodified from the vendor's own brand kit or site, with sources and terms in ASSETS.md.
// `ratio` is the logo file's width / height, so every logo can be sized to the same optical area;
// `scale` corrects for padding and visual weight inside each file; `withName` sets a symbol-only mark beside the name.
export const STACK = [
  { name: "Solana", role: "Accounts, markets, the index and settlement", href: "https://solana.com" },
  { name: "Solflare", role: "The first wallet Tredio offers", href: "https://solflare.com" },
  { name: "Helius", role: "RPC for the app and every service", href: "https://www.helius.dev" },
  { name: "Anchor", role: "The framework of both programs", href: "https://www.anchor-lang.com" },
  { name: "Solana Verify", role: "Reproducible builds of the programs", href: "https://github.com/Ellipsis-Labs/solana-verifiable-build" },
  { name: "Lean 4", role: "Proofs about the money rules", href: "https://lean-lang.org" },
];

// Attention data sources. CoinGecko's attribution guide asks for its logos to link to its sites with
// "Data powered by" beside them; Wikimedia allows its marks only as a link to a Wikimedia site.
// LunarCrush's terms ask for attribution wherever its data shows; it is set by name, without a logo.
export const DATA_SOURCES = [
  {
    name: "LunarCrush",
    role: "Social data from LunarCrush: creators on X, YouTube, TikTok, Reddit, Instagram and news",
    href: "https://lunarcrush.com",
  },
  {
    name: "Nansen",
    role: "Smart-money data powered by Nansen",
    logo: { src: "/assets/logos/nansen.svg", ratio: 117.98 / 47.85, scale: 1.3 },
    href: "https://www.nansen.ai",
  },
  {
    name: "CoinGecko",
    role: "Data powered by CoinGecko",
    logo: { src: "/assets/logos/coingecko.svg", ratio: 1000 / 219, scale: 0.94 },
    href: "https://www.coingecko.com/",
  },
  {
    name: "GeckoTerminal",
    role: "On-chain data powered by GeckoTerminal",
    logo: { src: "/assets/logos/geckoterminal.svg", ratio: 1002 / 191, scale: 0.94 },
    href: "https://www.geckoterminal.com/",
  },
  {
    name: "Wikipedia",
    role: "Pageviews",
    logo: { src: "/assets/logos/wikipedia-wordmark.svg", ratio: 119 / 18, scale: 0.78 },
    href: "https://www.wikipedia.org/",
  },
  {
    name: "Bluesky",
    role: "Posts and trending topics",
    logo: { src: "/assets/logos/bluesky.svg", ratio: 1148 / 252, scale: 0.86 },
    href: "https://bsky.app",
  },
];
