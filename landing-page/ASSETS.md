# Third-party assets

Images, logos and fonts on this site that come from someone else, where each came from, and the terms that allow its use here.
Everything else is Tredio's own work: the logo and its exports (sources in `assets/brand/`), and the UI scenes rendered from `assets/brand/visuals/studio.html`.

## Fonts

Both families are under the [SIL Open Font License 1.1](https://openfontlicense.org), which allows use, bundling and redistribution, including in commercial products.
The site loads them from Google Fonts at build time through `next/font/google` and serves them itself.

| Font | Use | Source | Licence |
| --- | --- | --- | --- |
| Hanken Grotesk (variable, 100 to 900) | Body, UI and sans headlines | [Google Fonts](https://fonts.google.com/specimen/Hanken+Grotesk), [project](https://github.com/marcologous/hanken-grotesk) | SIL OFL 1.1, Copyright 2021 The Hanken Grotesk Project Authors |
| Newsreader (variable, with optical sizes) | Display lines | [Google Fonts](https://fonts.google.com/specimen/Newsreader), [project](https://github.com/productiontype/Newsreader) | SIL OFL 1.1, Copyright 2020 The Newsreader Project Authors |

## Photos and pictures

Every photo or illustration on the home page is listed here with its source; the rendered scenes are listed after them.

| File | Where it is used | Source |
| --- | --- | --- |
| `public/assets/img/crypto-chart.jpg` | How it works, oracle slide | Unsplash (trading chart on a screen), [Unsplash License](https://unsplash.com/license): free for commercial use, no attribution required |
| `public/assets/img/topics-cells.jpg` | Agents track | Unsplash (fluorescent cell micrograph), [Unsplash License](https://unsplash.com/license) |
| `public/assets/img/topics-islands.jpg` | How it works, radar slide | Generated with Higgsfield |
| `public/assets/img/topics-wave.jpg` | "Theorems about the money" card | Generated with Higgsfield |
| `public/assets/img/attention-cat.jpg` | "Attention, scored 0 to 100" card | Generated with Higgsfield |
| `public/assets/img/rising-chart.jpg` | "Each winning token pays 1 USDC" card | Generated with Higgsfield |
| `public/assets/img/no-gas-cat.jpg` | "SOL you need to trade" card | Generated with Higgsfield |
| `public/assets/img/launch-thumbnails.jpg` | Launch section background | Generated with Higgsfield |
| `public/assets/img/crypto-act-narrative.jpg` | How it works, proof slide | The owner's own, cleared for use |
| `public/assets/img/topics-trend-every-day.jpg` | How it works, markets slide | The owner's own, cleared for use |
| `public/assets/img/attention-eye.jpg` | How it works, account slide | The owner's own, cleared for use |
| `public/assets/img/token-cards.jpg` | Prediction markets track | The owner's own, cleared for use |
| `public/assets/img/ai-thumbnails.jpg` | Social trading track | The owner's own, cleared for use |
| `public/assets/img/topics-tiles.jpg` | Perps track | The owner's own, cleared for use |
| `public/assets/img/market-opens.webp` | "Oracle signers" card | The owner's own, cleared for use |

The pictures marked as the owner's own belong to the owner, who confirmed that Tredio may use them.

## Rendered images

Tredio's own UI scenes, rendered with `assets/brand/export.sh scenes` from `assets/brand/visuals/studio.html`.
Every trend, account name and number in them is illustrative.

- `public/assets/img/hero.webp`: the hero picture.
- `public/assets/img/example-updown.webp`, `example-agents.webp`, `example-heatwave.webp`: the example markets.
- `src/app/opengraph-image.jpg` and `twitter-image.jpg`: the link cards.

## Logos in "Built with"

The "Runs on" group names its tools as text, without their logos.
The "Attention data" group shows each source's own logo file, used unmodified, only to say which sources the index reads, with no claim of endorsement or partnership; the section says so next to the logos.

| File | Source | Terms |
| --- | --- | --- |
| `public/assets/logos/nansen.svg` | [Nansen brand page](https://nansen.ai/brand) | [Nansen API terms](https://www.nansen.ai/legal/api): "Powered by Nansen" attribution with the logo or name. Linked to nansen.ai. |
| `public/assets/logos/coingecko.svg` | [CoinGecko brand kit](https://brand.coingecko.com/resources/brand-kit) | [CoinGecko attribution guide](https://brand.coingecko.com/resources/attribution-guide): logo linked to coingecko.com with "Data powered by" beside it, no implied partnership. The guide asks marketing uses to get in touch first. |
| `public/assets/logos/geckoterminal.svg` | [CoinGecko brand kit](https://brand.coingecko.com/resources/brand-kit) | Same attribution guide, "On-chain data powered by", linked to geckoterminal.com. |
| `public/assets/logos/wikipedia-wordmark.svg` | [Wikimedia Commons](https://commons.wikimedia.org/wiki/File:Wikipedia-wordmark-en_(white).svg) | [Wikimedia trademark policy](https://foundation.wikimedia.org/wiki/Policy:Trademark_policy): unmodified, as a hyperlink to a Wikimedia site, without suggesting endorsement. |
| `public/assets/logos/elfa.svg` | `elfa-lockup.svg` from [elfa.ai](https://www.elfa.ai) | Its [terms](https://www.elfa.ai/terms) require prior written permission to use its marks. The owner has that permission. |
| `public/assets/logos/bluesky.svg` | [Bluesky brand assets](https://bsky.social/about/support/icons) (logo with wordmark, blue) | Its [brand guidelines](https://bsky.social/about/support/branding) grant no trademark licence and ask that its logo is not combined with other logos; here it sits in its own card. The owner has permission to show it. |

Hacker News and GDELT appear only in the legal pages, by name.
