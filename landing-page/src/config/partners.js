// The "Built with" section: what Tredio runs on and where its attention data comes from.
// Logo files live in public/assets/logos, each taken unmodified from the vendor's own brand kit, site or repository,
// with sources and terms in ASSETS.md. Lean publishes no logo for dark backgrounds and Solana Verify has no mark,
// so both are set as names.
// `ratio` is the logo file's width / height, so every logo can be sized to the same optical area;
// `scale` corrects for padding and visual weight inside each file; `withName` sets a symbol-only mark beside the name.
export const STACK = [
  {
    name: "Solana",
    role: "Accounts, markets, the index and settlement",
    logo: { src: "/assets/logos/solana-light.svg", ratio: 646 / 96, scale: 0.92 },
    href: "https://solana.com",
  },
  {
    name: "Solflare",
    role: "The first wallet Tredio offers",
    logo: { src: "/assets/logos/solflare-light.svg", ratio: 169 / 40, scale: 0.96 },
    href: "https://solflare.com",
  },
  {
    name: "Helius",
    role: "RPC for the app and every service",
    logo: { src: "/assets/logos/helius-light.svg", ratio: 562 / 118, scale: 0.9 },
    href: "https://www.helius.dev",
  },
  {
    name: "Anchor",
    role: "The framework of both programs",
    logo: { src: "/assets/logos/anchor-light.svg", ratio: 542 / 108, scale: 0.9 },
    href: "https://www.anchor-lang.com",
  },
  { name: "Solana Verify", role: "Reproducible builds of the programs", href: "https://github.com/Ellipsis-Labs/solana-verifiable-build" },
  { name: "Lean 4", role: "Proofs about the money rules", href: "https://lean-lang.org" },
];

// Attention data sources. CoinGecko's attribution guide asks for its logos to link to its sites with
// "Data powered by" beside them; Wikimedia allows its marks only as a link to a Wikimedia site.
// LunarCrush's terms ask for attribution wherever its data shows ("Social data from LunarCrush"); LunarCrush allowed
// its logo, shown as its brand kit's white horizontal lockup.
export const DATA_SOURCES = [
  {
    name: "LunarCrush",
    role: "Social data from LunarCrush: creators on X, YouTube, TikTok, Reddit, Instagram and news",
    logo: { src: "/assets/logos/lunarcrush-white.svg", ratio: 570 / 136, scale: 0.95 },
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
    role: "Trending coins for the radar, data powered by CoinGecko",
    logo: { src: "/assets/logos/coingecko.svg", ratio: 1000 / 219, scale: 0.94 },
    href: "https://www.coingecko.com/",
  },
  {
    name: "GeckoTerminal",
    role: "Trending pools for the radar, on-chain data powered by GeckoTerminal",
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
    role: "Distinct people posting",
    logo: { src: "/assets/logos/bluesky.svg", ratio: 1148 / 252, scale: 0.86 },
    href: "https://bsky.app",
  },
];
