# Attention index method

This is how Tredio turns raw attention into the 0 to 100 index the registry stores.
The method lives in one module, `packages/sdk/src/method.ts`, which the coordinator, every signer host and the enclave signer import; the run plan lives in `src/plan.ts`.
Changing the method means the coordinator, the five signer hosts and the enclave (a new image, so a new key) change together.

## Measurements

The backend's collector measures every tracked trend at the pace each source's budget allows and keeps the newest reading per source (`GET /v1/oracle/measurements`).
Every reading records what it counted (`ref`): the keywords its query was built from (or the Wikipedia article, or the Nansen ticker) and its exact window, which ends at the reading's time.
The requests themselves are built by `packages/sdk/src/readings.ts`, so the collector and every signer send the same request for the same window.

| Source | Measurement | Window | Notes |
| - | - | - | - |
| Elfa (X and Telegram) | Mentions of the trend's keywords | the 24 hours ending at the reading | Keyed, paced by the backend |
| GDELT | News articles matching the keywords | the 24 hours ending at the reading (`startdatetime`, `enddatetime`) | Keyless |
| Bluesky | Posts matching any keyword | the 24 hours ending at the reading (`since`, `until`) | Keyless public AppView |
| Hacker News | Stories and comments mentioning a keyword | the 24 hours ending at the reading (`created_at_i`) | A boost, see below |
| Wikipedia | Human views of the trend's article | one complete UTC day | A slow-moving reference level |
| Nansen (crypto only) | Net smart-money flow in USD | the 24 hours before the call | Shapes the index and gates new crypto trends |

## What a trend may search for

A trend's terms are fixed by its listing on chain (`packages/sdk/src/terms.ts`), so whoever runs the collector or the coordinator cannot widen a query to inflate a count.

- A trend listed from an AI review carries the SHA-256 of the review's request and response bodies on chain.
  Its keywords are exactly the review's keywords for that identifier (normalized as the backend normalizes them), and its article is the review's article when it names one.
  A signer reads the review from the backend (`GET /v1/reviews/<hash>`), keeps it only if both bodies hash to the chain's values, and finds the one item whose identifier is the trend's.
- A trend without a review (an admin's topic), or whose review proposed none of its items under this identifier, binds the spellings of its identifier: each keyword and the article must spell the slug, as a phrase (`Star Wars: Starfighter` and `Star_Wars:_Starfighter` for `topic:star-wars-starfighter`), and a cashtag must be the trend's own ticker.
- A Nansen reading must name the trend's ticker (its on-chain asset), and a Wikipedia reading the English Wikipedia.
- While a recorded review cannot be read, the trend's keyword readings cannot be checked and count as unverified.

The collector measures each trend with those bound terms, whatever its metadata says.

## From measurement to a component in [0, 1]

For every count source with clip `C` and saturation `K`:

1. Clip outliers: `x1 = min(x, C)`.
2. Normalize on a log scale: `n = clamp(ln(1 + x1) / ln(1 + K), 0, 1)`.
   Attention is heavy-tailed, so the log scale keeps niche and mainstream trends on a usable range, and `K` is the level that counts as maximal attention.

Every measurement covers a whole day, so there is no time-of-day adjustment.

The Nansen component is `0.5 + 0.5 * tanh(F / scale)` for net flow `F`: neutral flow scores 0.5, inflows push it toward 1 and outflows toward 0.

## Combining components

1. **Fade.** A reading's weight is its source's weight times a factor that is 1 until the last quarter of its source's window (`maxAgeSec`) and then falls linearly to 0 at `maxAgeSec`.
   A source that stops answering leaves the index gradually, not at a moment anyone can time.
2. **At least two attention sources.** Elfa, GDELT, Wikipedia and Bluesky are the attention sources; fewer than two of them with a live reading means no measurement.
   The trend is then not reported, its index holds, and the registry's own staleness rules pause trading on it and retire it if it stays that way.
   Hacker News and Nansen never count toward the two.
3. **Nansen** joins as one more component for crypto.
4. **No source above half.** Each component's share of the mean is its weight over the total, except that no share exceeds a half: a capped component's excess goes to the others in proportion to their weights.
   The fade comes first and the cap second, so the index stays continuous as a third source fades out.
   With exactly two sources both sit at a half until one expires, and the trend then holds instead of jumping to the one left.
5. **Hacker News** joins only when the capped mean with it is higher than without it: most topics never reach it, and a zero there says nothing about attention elsewhere.

`index = 100 * sum(share * n)` over the components that count.

| Source | Weight | Clip | Saturation `K` | `maxAgeSec` | Fades from |
| - | - | - | - | - | - |
| Elfa | 0.6 | 10,000 | 5,000 | 43,200 | 32,400 |
| Bluesky | 0.35 | 10,000 | 1,000 | 7,200 | 5,400 |
| GDELT | 0.3 | 20,000 | 3,000 | 43,200 | 32,400 |
| Wikipedia | 0.25 | 5,000,000 | 150,000 | 172,800 | 129,600 |
| Nansen (crypto) | 0.2 | | scale 500,000 USD | 43,200 | 32,400 |
| Hacker News (boost) | 0.15 | 5,000 | 300 | 10,800 | 8,100 |

`maxAgeSec` comes from one table in the SDK (`SOURCE_MAX_AGE_SEC`), which the oracle, every signer, the backend's queue and the app all read.
GDELT counts a full day of articles, so a 12-hour-old count still describes the day, and its API often refuses shared server addresses.
The collector refreshes Bluesky every 30 minutes and Hacker News every hour, so those readings normally never reach their fade.

The value is rounded to 0.01 points and bounded to [0.01, 100] points, which the registry stores as `points * 1,000,000`.
The registry also clamps each update to `max_move_bps` of the last value, so a sudden step is spread over a few reports.

## What a signer checks before it signs

Every signer (the five hosts and the enclave) runs `src/signer-server.ts`:

1. The bytes: this registry, a run id above the chain's, an observation time near its own clock, live trends in their slots, and each index exactly what the method gives for the readings sent along (`src/proposal.ts`).
2. Each reading's window is the method's (24 hours ending at the reading, or one whole UTC day for Wikipedia), and its terms are the ones the trend's listing binds; otherwise the item is refused.
   A reading that names no window or terms at all is refused too (Nansen's flows aside, which cannot be counted again), so the coordinator cannot set an invented reading beside a true one; the five hosts enforce this, and the enclave takes it with its next image.
3. It counts each reading again itself, over the same window with the same request (`src/verify.ts`): Bluesky, Hacker News, GDELT and Wikipedia with no key, Elfa only on a host given its own `ELFA_API_KEYS`.
   Nansen cannot be counted again (its endpoint has no window and the free plan allows two calls a day), so its readings stay unverified everywhere.
   Each source has its own polite lane (Bluesky a second apart, Hacker News half a second, Wikimedia 0.6 s with a contact User-Agent, GDELT 6 to 10 s, resting after a refusal), each reading is counted once and kept, and a proposal waits at most `VERIFY_WAIT_MS` (6 s) for the counts; a count that is not back by then, or a source that refused, only leaves that reading unverified, and the count goes on for the next proposal.
4. **Coverage:** the readings it could not count itself at that moment may carry at most half of the index.
   That is the method's cap on one source, so any one source a signer cannot check (Elfa for the keyless enclave, GDELT while it refuses a host, Nansen) is acceptable alone, and unchecked sources carrying more than half are not signed.
5. **Agreement:** the index from its own counts (and the proposal's readings where it has none) must be within 1 point of the proposed index.
   A window counted again comes back the same up to posts indexed late or deleted since: on the live trends of 2026-12-03, six of seven Bluesky windows came back identical after 16 and again after 47 minutes and one by a single post in 625, and every Hacker News window came back identical.
   A 1% difference in every source moves the index by under 0.2 points, and one post either way moves a source with ten or more posts by at most 1.3 points of its component (0.65 at the half cap); only single-digit counts can differ by more, and that item then waits for the collector's next reading.

A signer names every item it refuses (`update 3: ...; update 7: ...`), and the coordinator drops those and asks again for the rest.

## What a run reports

- A run samples trends whose Up/Down series wait on a settlement observation first, then up to two new candidates while live slots are free, then the trends observed longest ago.
- A measured trend is reported when its heartbeat (420 s) is due, when it moved at least 1%, when a series waits on its settlement, or when a perp request on it waits for the next report (a request is refunded after 180 s, sooner than a steady trend's heartbeat); trends past half their heartbeat ride along when a report goes out anyway.
- A candidate is offered by the backend's queue only with two live attention sources, and lists when its index is at least 5 points; a crypto candidate also needs smart-money net inflow of at least 100,000 USD, unless an admin kept the topic.
- A topic that retired lists again as `<base>.2` up to `<base>.9`.
- The first observation at or after a registered series expiry settles that series on chain.
- A run with nothing to report sends no transaction.
