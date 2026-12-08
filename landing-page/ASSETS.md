# Third-party assets

Images, logos and fonts on this site that come from someone else, where each came from, and the terms that allow its use here.
Everything else is Tredio's own work: the logo and its exports (sources in `assets/brand/`), and the UI scenes rendered from `assets/brand/visuals/studio.html`.

## Fonts

All three families are under the [SIL Open Font License 1.1](https://openfontlicense.org), which allows use, bundling and redistribution, including in commercial products.
The site loads them from Google Fonts at build time through `next/font/google` and serves them itself.

| Font | Use | Source | Licence |
| --- | --- | --- | --- |
| Hanken Grotesk (variable, 100 to 900) | Body, UI and sans headlines | [Google Fonts](https://fonts.google.com/specimen/Hanken+Grotesk), [project](https://github.com/marcologous/hanken-grotesk) | SIL OFL 1.1, Copyright 2021 The Hanken Grotesk Project Authors |
| Newsreader (variable, with optical sizes) | Display lines | [Google Fonts](https://fonts.google.com/specimen/Newsreader), [project](https://github.com/productiontype/Newsreader) | SIL OFL 1.1, Copyright 2020 The Newsreader Project Authors |
| JetBrains Mono (400, 500) | Small technical labels and the dotted ASCII drawings | [Google Fonts](https://fonts.google.com/specimen/JetBrains+Mono), [project](https://github.com/JetBrains/JetBrainsMono) | SIL OFL 1.1, Copyright 2020 The JetBrains Mono Project Authors |

## Photos and pictures

Every picture on the home page is listed here with its source; the rendered scenes are listed after them.

| File | Where it is used | Source |
| --- | --- | --- |
| `public/assets/art/*.webp` (twelve engravings: athena, beam, hall, harbor, helmet, island, library, pool, pyramid, rider, temple, vesuvius) | Statement pictures, How it works, Tracks, Markets, Launch backdrop, the waitlist statue, and the halftone and ASCII drawings made from them in the browser | The owner's own, cleared for use |
| `public/assets/img/eye-in-the-clouds.webp` | The hero | Provided by the owner for the site; upscaled four times with [Real-ESRGAN](https://github.com/xinntao/Real-ESRGAN) (model realesrgan-x4plus, BSD-3-Clause) and saved at 4200 px wide |
| `public/assets/img/menu-sky.webp` | The menu panel | Cut from the upscaled painting (sky only) |
| `public/assets/img/launch-thumbnails.jpg` | Launch, the panel that opens on hover | Generated with Higgsfield |

The pictures marked as the owner's own belong to the owner, who confirmed that Tredio may use them.

## Rendered images

Tredio's own UI scenes, rendered with `assets/brand/export.sh scenes` from `assets/brand/visuals/studio.html`.
Every trend, account name and number in them is illustrative.

- `public/assets/img/hero.webp`: the film card's still, shown if the film cannot play.
- `src/app/opengraph-image.jpg` and `twitter-image.jpg`: the link cards.

## The hero film

`public/assets/video/hero-film.mp4` (50 s) and its poster `public/assets/img/hero-film-poster.webp` are rendered from code (`internal/landing-video`, not tracked).
The trends and index values in it are devnet's at the time of rendering.

- Music: "Electro Dreams" by Arulo, from Mixkit, under the Mixkit Stock Music Free License (https://mixkit.co/license/#musicFree); its first 50 s, faded at the end.
- Sound effects: Mixkit's "Fast small sweep transition", "Explainer video pops whoosh light pop", "Modern click box check", "Interface device click" and "Coins sound", under the Mixkit Sound Effects Free License (https://mixkit.co/license/#sfxFree).
- The four sounds under the opening words come from the owner's own film soundtrack.
- Market marks on the cards come from Simple Icons (CC0); the marks themselves are trademarks of their owners (OpenAI, NVIDIA, Epic Games, the Premier League, Rockstar Games, Sony, Nintendo, Google, Spotify, Reddit, Uber, Microsoft, Oracle).
- The Solana and Solflare logos are their own files, as in "Built with".

## Logos in "Built with"

The "Runs on" group shows each tool's own logo file, used unmodified; Lean publishes no logo for dark backgrounds and Solana Verify has no mark, so both are set as names.
The "Attention data" group shows each source's own logo file, used unmodified, only to say which sources the index and the radar read (CoinGecko and GeckoTerminal feed the radar only).
Neither group claims endorsement or partnership, and the section says so next to the logos.
The owner has said they have permission to show these logos; Solflare's terms ask for prior written consent and Solana's guidelines ask for written permission before its mark is shown beside other logos.

| File | Source | Terms |
| --- | --- | --- |
| `public/assets/logos/solana-light.svg` | [Solana branding](https://solana.com/branding), the file the page serves ([solana-com repository](https://github.com/solana-foundation/solana-com/blob/d4df6abe988133891ad42482bd3bd61fa25b87e8/apps/web/public/src/img/branding/solanaLogo.svg)) | [Brand permissions](https://solana.com/branding#permissions): unaltered, with its clear space, no implied sponsorship; written permission to combine it with other logos. |
| `public/assets/logos/solflare-light.svg` | [solflare.com](https://www.solflare.com), the site's own footer wordmark | [Solflare terms](https://www.solflare.com/terms/): prior written consent for its marks, no implied endorsement. |
| `public/assets/logos/helius-light.svg` | [Helius brand page](https://www.helius.dev/brand) | Horizontal lockup, light variant for contrast, clear space of the mark's height. |
| `public/assets/logos/anchor-light.svg` | [Anchor repository](https://github.com/otter-sec/anchor/blob/c0feeeef951119a027d8368a92ba041196a0a001/docs-v2/src/assets/wordmark-dark.svg) (the docs' dark-theme wordmark) | No brand guidelines; Apache-2.0 grants no trademark rights beyond naming the origin. |
| `public/assets/logos/lunarcrush-white.svg` | [LunarCrush brand kit](https://lunarcrush.com/brand) ([file](https://lunarcrush.com/landing-assets/v2/brand-kit/logo-lunarcrush-horizontal-white.svg)) | Its brand page: white on dark, clear space of the icon's height, at least 100 px wide, never recoloured, stretched or given effects. LunarCrush allowed Tredio to show it. |
| `public/assets/logos/nansen.svg` | [Nansen brand page](https://nansen.ai/brand) | [Nansen API terms](https://www.nansen.ai/legal/api): "Powered by Nansen" attribution with the logo or name. Linked to nansen.ai. |
| `public/assets/logos/coingecko.svg` | [CoinGecko brand kit](https://brand.coingecko.com/resources/brand-kit) | [CoinGecko attribution guide](https://brand.coingecko.com/resources/attribution-guide): logo linked to coingecko.com with "Data powered by" beside it, no implied partnership. The guide asks marketing uses to get in touch first. |
| `public/assets/logos/geckoterminal.svg` | [CoinGecko brand kit](https://brand.coingecko.com/resources/brand-kit) | Same attribution guide, "On-chain data powered by", linked to geckoterminal.com. |
| `public/assets/logos/wikipedia-wordmark.svg` | [Wikimedia Commons](https://commons.wikimedia.org/wiki/File:Wikipedia-wordmark-en_(white).svg) | [Wikimedia trademark policy](https://foundation.wikimedia.org/wiki/Policy:Trademark_policy): unmodified, as a hyperlink to a Wikimedia site, without suggesting endorsement. |
| `public/assets/logos/bluesky.svg` | [Bluesky brand assets](https://bsky.social/about/support/icons) (logo with wordmark, blue) | Its [brand guidelines](https://bsky.social/about/support/branding) grant no trademark licence and ask that its logo is not combined with other logos; here it sits in its own card. The owner has permission to show it. |

LunarCrush shows its logo beside "Social data from LunarCrush", as its terms ask, with LunarCrush's permission; Hacker News appears only in the legal pages, by name.
