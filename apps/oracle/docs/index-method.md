# Attention index method

This is how Tredio turns raw attention into the 0 to 100 index the registry stores.
The method lives in one module, `packages/sdk/src/method.ts`, which the coordinator, every signer host and the enclave signer import; the run plan lives in `src/plan.ts`.
Changing the method means the coordinator, the five signer hosts and the enclave (a new image, so a new key) change together.

## Measurements

The backend's collector measures every tracked trend at the pace each source's budget allows and keeps the newest reading per source (`GET /v1/oracle/measurements`).
Every reading records what it counted (`ref`): the keywords its query was built from (or the LunarCrush topic, the Wikipedia article, or the Nansen ticker) and its exact window, which ends at the reading's time.
The requests themselves are built by `packages/sdk/src/readings.ts`, so the collector and every signer send the same request for the same window.

| Source | Measurement | Window | Notes |
| - | - | - | - |
| LunarCrush (X, YouTube, TikTok, Reddit, Instagram, news) | Distinct creators posting about the trend's topic, summed hour by hour | the 24 whole hours ending at least two hours before the reading | Keyed, one account's daily calls, see below |
| GDELT | News articles matching the keywords | the 24 hours ending at the reading (`startdatetime`, `enddatetime`) | Keyless; out of the index since the switch to held readings (weight 0), not collected |
| Bluesky | Distinct people posting about any keyword (posts, before 2026-12-06 14:00 UTC) | the 24 hours ending at the reading (`since`, `until`) | Keyless public AppView, one search per slice of the window (below) |
| Hacker News | Stories and comments mentioning a keyword | the 24 hours ending at the reading (`created_at_i`) | A boost, see below |
| Wikipedia | Human views of the trend's article | one complete UTC day | A slow-moving reference level |
| Nansen (crypto only) | Net smart-money flow in USD | the 24 hours before the call | Shapes the index and gates new crypto trends |

## What a trend may search for

A trend's terms are fixed by its listing on chain (`packages/sdk/src/terms.ts`), so whoever runs the collector or the coordinator cannot widen a query to inflate a count.

- A trend listed from an AI review carries the SHA-256 of the review's request and response bodies on chain.
  Its keywords are exactly the review's keywords for that identifier (normalized as the backend normalizes them), and its article is the review's article when it names one.
  A signer reads the review from the backend (`GET /v1/reviews/<hash>`), keeps it only if both bodies hash to the chain's values, and finds the one item whose identifier is the trend's.
- A trend without a review (an admin's topic), or whose review proposed none of its items under this identifier, binds the spellings of its identifier: each keyword and the article must spell the slug, as a phrase (`Star Wars: Starfighter` and `Star_Wars:_Starfighter` for `topic:star-wars-starfighter`), and a cashtag must be the trend's own ticker.
- A LunarCrush reading counts one topic, fixed by a rule with no choice in it (`lunarcrushTopicOf`): the trend's own cashtag for crypto and equity (`$sol`), else the first keyword its review bound, else its slug's words (`star wars starfighter`).
  LunarCrush answers a topic it does not know under another name (`jensen huang` came back as the `$huang` coin); the reading must name the topic it asked for, so such an answer is no reading, never a zero.
- A Nansen reading must name the trend's ticker (its on-chain asset), and a Wikipedia reading the English Wikipedia.
- While a recorded review cannot be read, the trend's keyword readings cannot be checked and count as unverified.

The collector measures each trend with those bound terms, whatever its metadata says.

## From measurement to a component in [0, 1]

For every count source with clip `C` and saturation `K`:

1. Clip outliers: `x1 = min(x, C)`.
2. Normalize on a log scale: `n = clamp(ln(1 + x1 / u) / ln(1 + K / u), 0, 1)`, with the source's unit `u` (1, and 10 for Bluesky).
   Attention is heavy-tailed, so the log scale keeps niche and mainstream trends on a usable range, and `K` is the level that counts as maximal attention.
   Bluesky counts in units of ten people, so its first few authors on a trend nobody discusses weigh little: one person moves such a trend under half a point, where one account's first post moved it 2.2 points before (below).

Every measurement covers a whole day, so there is no time-of-day adjustment.

The Nansen component is `0.5 + 0.5 * tanh(F / scale)` for net flow `F`: neutral flow scores 0.5, inflows push it toward 1 and outflows toward 0.

## Combining components

1. **Held readings.** A reading counts in full until its source sends a newer one: it neither fades nor expires with age (`METHOD.heldFromSec`, from 2026-12-06 10:00 UTC).
   So an index moves only when a new reading arrives, never with the clock alone.
   A move the clock makes can be computed ahead by anyone who reads the published readings, and perps fill at the next report, so it could be traded before it happened (see "Why readings are held" below).
   A reading that had already left its source's window (`maxAgeSec`) at the switch never counts.
2. **At least two attention sources.** LunarCrush, Wikipedia and Bluesky are the attention sources the method weighs (GDELT is one at weight 0); fewer than two of them with a reading that counts means no measurement.
   The trend is then not reported, its index holds, and the registry's own staleness rules pause trading on it and retire it if it stays that way.
   Hacker News and Nansen never count toward the two.
3. **Nansen** joins as one more component for crypto.
4. **No source above half, Bluesky at most a quarter.** Each component's share of the mean is its weight over the total, except that no share exceeds a half: a capped component's excess goes to the others in proportion to their weights.
   Bluesky, the source anyone can post to, keeps at most a quarter (`maxShare`), also beside a single other source, which then carries the other three quarters; any other two sources sit at a half each.
5. **Hacker News** joins only when the capped mean with it is higher than without it: most topics never reach it, and a zero there says nothing about attention elsewhere.

`index = 100 * sum(share * n)` over the components that count.

| Source | Weight | Clip | Saturation `K` | `maxAgeSec` |
| - | - | - | - | - |
| LunarCrush | 0.6 | 200,000 | 20,000 | 57,600 |
| Bluesky (people, unit 10, at most a quarter) | 0.2 | 1,000 | 1,000 | 7,200 |
| GDELT | 0 (out) | 20,000 | 3,000 | 43,200 |
| Wikipedia | 0.25 | 5,000,000 | 150,000 | 172,800 |
| Nansen (crypto) | 0.2 | | scale 500,000 USD | 43,200 |
| Hacker News (boost) | 0.15 | 5,000 | 300 | 10,800 |

A source reads 1 at its saturation `K`, and the most-discussed trends reach it on several sources at once: on 2026-12-06, 11 of 25 live trends stood above 88 and 9 above 90 (Donald Trump 95.7, Jensen Huang 96.3).
Up series and longs on those have little room to pay, and shorts and Down little to fear from the top; higher saturations would spread them out, but that is a method change (every signer and a new enclave image, switching at one report with trading paused), not made for this build.

`maxAgeSec` comes from one table in the SDK (`SOURCE_MAX_AGE_SEC`), which the oracle, every signer, the backend's queue and the app all read.
Since readings are held it no longer removes a reading from the index: it sets how often the collector refreshes a source, which readings a candidate may list on, and which readings the app shows as held past their window.
The collector refreshes LunarCrush every 6 hours, Bluesky every 30 minutes and Hacker News every hour, and takes each Wikipedia day within five minutes of Wikimedia publishing it (it asks every five minutes until then), so a reading is normally replaced long before its window ends; one that is not (a source down) keeps counting at its last value until the source answers again, and the trend page says so.

The value is rounded to 0.01 points and bounded to [0.01, 100] points, which the registry stores as `points * 1,000,000`.
The registry also clamps each update to `max_move_bps` of the last value (20% on devnet), so a sudden step is spread over a few reports, and while the clamp is catching up a move, perp opens in that move's direction wait.

### Why these weights

- **LunarCrush** carries the most: it counts distinct creators across six networks after its own spam filtering, so one account posting a hundred times counts once an hour, and buying reach means buying many established accounts on several networks.
- **Bluesky** carries the least of the attention sources: anyone can post there for free.
  It counts distinct people posting, in units of ten, and carries at most a quarter of any index (from 2026-12-06 14:00 UTC).
  Until then it counted posts on a scale where the first ones weighed the most, so one account could nudge a trend nobody posts about: on 2026-12-06, from the published readings, one post moved Uber (no Bluesky posts that day) 2.2 points and a hundred 14.9, and single posts had moved Uber's signed index by 1.3 to 2.4 points (an independent review, round 7).
  Now one account counts once however much it posts, and moves such a trend under half a point; ten new people move it about 3.3 points and a hundred about 11.6 (`packages/sdk/test/method.test.ts`), so moving it means making and running many accounts, which Bluesky's sign-up and spam labels make costly but not impossible.
  On busy trends a person moves the index by hundredths of a point.
  A trend nobody discusses anywhere else stays cheap to nudge on any one network; the half cap on one source and the per-report clamp bound that.
- **GDELT** is out (weight 0, and the collector no longer reads it): its exact-phrase counts are single digits for most topics outside the news, and through shared server addresses its API answered only now and then.
  At a weight of 0.3, each reading it came back with stepped an index (Star Wars: Starfighter fell from 74.7 to 51.1 on one article, GTA VI from 93 to 72 on seven).
  At 0.15 the batches it did answer often counted about a tenth of the day before for every topic at once (Taylor Swift 83 articles, then 7; Microsoft 161, then 7), which moved indexes by 4 to 17 points on no change in attention, and each such reading then faded back out over three hours (review of 2026-12-06).

### Why readings are held

Until 2026-12-06 a reading's weight was 1 until the last quarter of its source's window and then fell linearly to 0, so a source that stopped answering left the index gradually.
That made the index move with the clock alone, on a schedule anyone could compute from the readings the API publishes once a report uses them.
An independent review on 2026-12-06 backtested it over the API's own history: when a GDELT reading reached nine hours old with no newer one, the index over the next three hours moved in the computed direction in 36 of 38 cases (from 2026-12-03 07:00 UTC, 36 of 36), by 8 points on average with an error under a point.
Perps fill at the next report after the request, so a 3x position opened at the start of such a fade and closed at its end made about 30% of its margin on average, against the shared pool.
Dropping a reading in one step at its window's end would be traded the same way: a position filled at the report before the step rides it.
So no rule of the method may depend on the time alone: an index changes only when a source sends a new reading.
That reading can still be estimated ahead by anyone who counts the raw source themselves between the source publishing it and the collector taking it: about two hours for LunarCrush (its windows end two hours before they are read, so that late posts settle, and anyone with a LunarCrush key can read the same window first), and since 2026-12-06 under ten minutes for a Wikipedia day, which the collector now takes within five minutes of Wikimedia publishing it (it had taken up to six hours, median three and a half; SECURITY.md, round 7).
Perps fill at the next report after the request, so a lead shorter than the time between reports cannot be traded; a LunarCrush step averaged 0.73 points in the review's sample.
The price is that a source that stops for good keeps its last reading in the index; the team then takes it out with a method change (below), as it did with GDELT.

### Changing the method

Each method keeps the one before it (`METHOD.transition.previous`, dated), so every value reported under any of them can still be recomputed from the readings the API publishes.
The move to LunarCrush (2026-12-04) was blended over 24 hours from 2026-12-04 06:00 UTC; a blend has a direction anyone can compute while it runs, so that one ran with perp opens paused.
Every change since switches at one report (`fromSec` equal to `toSec`): readings held from 2026-12-06 10:00 UTC, with GDELT at weight 0 and the same weights otherwise; Bluesky counting distinct people, in units of ten and at most a quarter of an index, from 2026-12-06 14:00 UTC (a Bluesky reading from before then counted posts and does not count after it, so each trend takes a new one in the minutes after the switch); hashtags searched as words from 2026-12-06 17:30 UTC (the readings section below).
The coordinator, each signer host and the enclave take a new method before its switch time and compute the old one until then, so they can be updated one at a time and never refuse each other; perp opens, new series and book orders are paused across the switch and resumed through the multisig once the first report after it verifies.
On 2026-12-06 they were paused at 09:45 UTC; the 10:00:43 UTC report recomputed to the same index on all 24 live trends from the readings the API publishes, and they resumed at 10:03 UTC through Squads proposal 15.
For the 14:00 UTC switch they were paused at 13:45 UTC and resumed at 15:08 UTC through Squads proposal 17, once every live trend had a count of people in a report (the collector took about 18 minutes for all of them) and the newest report recomputed to the same index on all 24.
For the 17:30 UTC hashtag switch they were paused at 17:15 UTC and resumed at 17:34 UTC through Squads proposal 19, once both trends bound to a hashtag had a reading with the new query in a report (Premier League's Bluesky reading went from 5 people to 1,000 and its index from 71.5 to 91.8 over two reports; Spotify Wrapped's from 10 to 281 and 56.0 to 68.9) and that report recomputed exactly.
A trend only one of two blended methods can measure takes that one's.

### Bluesky readings

A reading is the number of distinct accounts (DIDs) that posted about the trend's keywords in the 24 hours ending at the reading, up to 1,000, where the scale saturates (`countBlueskyAuthors` in `packages/sdk/src/readings.ts`).
The search is the trend's bound keywords ORed in one query, phrases quoted (`blueskyQuery`); cashtags are left out, since the search drops the `$` and `$ONE` would match every post saying "one".
From 2026-12-06 17:30 UTC a hashtag is searched as its word (`#SpotifyWrapped` as `SpotifyWrapped`, which the search also finds inside the tag): Bluesky reads a `#tag` anywhere in a query as a filter on the whole search, so until then a trend bound to a hashtag was counted only over the posts carrying it (Premier League read 5 people and Spotify Wrapped 10 on 2026-12-06, where their phrases alone find hundreds and dozens).
A reading keeps the query of its window's end, so signers count an older one again exactly, and the collector reads a trend again at once when its query has changed.
Bluesky's search answers at most one page of 100 posts, the newest first, and its public AppView refuses the cursor for the next page without an account (403), so a window whose answer says there are more posts is split in two and each half searched, the newer half first, down to one-minute slices; every post seen adds its author.
On the 24 live trends of 2026-12-06 that took 1 to 59 searches a trend, and two counts in a row came back identical on every trend.
Counting stops at 1,000 people or 200 searches; a one-minute slice that still holds more than a page counts the authors its page shows, so an account posting more than a hundred times in one minute hides other people's posts in that minute (the collector notes such a reading as incomplete).
Signers count the same way, so they agree up to posts indexed or deleted between the two counts.

### LunarCrush readings

A reading is the number of distinct creators who posted about the topic in each hour, summed over the 24 whole hours that ended at least two hours before the reading (`topic/:topic/time-series/v1` with `bucket=hour`, `start` and `end`).
LunarCrush keeps classifying posts for hours after they are made, most of them in the first two hours: the hour that had just closed gained 14 to 50% more creators over the following hours, an hour two hours closed about 10%, older hours a few percent (2026-12-04 and 06, from the signers' logs and a second read).
With windows ending an hour back, a spike in a trend's last hours could grow by a third after the collector read it ($orcl: 645 creators when read, 858 three hours on), and signers counting it later refused the index; two hours back, a window counted again comes back within a few percent, a fraction of a point of index.
LunarCrush also sometimes files an older post under a topic late (one creator, twelve hours into a window, for a topic it had just begun to track), which no lag covers: when a live trend gets no report for 20 minutes while the others do, the collector reads its LunarCrush window again at once, at most once in three hours, so signers count the same fresh window instead of refusing until the next six-hourly reading.
An hour in which nobody posted carries no count and adds zero; an answer missing an hour is incomplete and is no reading.

A cashtag topic comes back under its asset's topic (`$sol` as `solana`), which is the asset the ticker names, so it counts; any other topic must come back under its own name.

Tredio uses several accounts' keys, with LunarCrush's permission for the hackathon; each key's account has its own allowance, and every call goes through the usable key with the most calls left, so they drain evenly.
Each answer says how many calls its key has left (`x-rate-limit-day-remaining`); the collector keeps a reserve over all keys (`LUNARCRUSH_RESERVE`, 150) and takes at most eight readings a tick, and the signers stop counting at 60 calls left, so every reading the collector takes, the signers can still count again.
A key whose plan does not cover an endpoint (LunarCrush answers 402 to it but not to another key) sits out a day; a topic every key is refused sits out, and the trend keeps its other sources.
The collector renews a live trend's reading every six hours and a candidate's every twelve, and serves live trends that wait for a second source first.
A reading costs one call at the collector and one at each signer that counts it again: the coordinator asks four signers first (the enclave and three hosts) and the other two only in place of one that refuses, fails or is slow, so a reading normally costs five calls (seven before 2026-12-04, when every signer was asked and a host's counts did not outlive a restart).
A host keeps its counts on disk across restarts, a window is fetched once per signer (apart from one deliberate recount on disagreement, below), and a window that keeps failing costs a signer at most three calls.
Each LunarCrush count is logged by every signer with the time, the key's fingerprint, the value and the hour-by-hour counts, so a signer that counts a window differently from the collector can be told apart afterwards.
On the free plan the calls are a one-time allowance of about a thousand per account, not a daily one (the remaining count fell with every call and did not return): three usable keys held about 2,750 calls on 2026-12-04, about nine days at that pace; with no calls left each trend keeps its last LunarCrush reading (readings are held) until the keys refill or the team takes LunarCrush out with a method change.
Renewing live trends every twelve hours instead (`LUNARCRUSH_REFRESH_SEC`; the 16-hour window allows it) roughly halves the cost; LunarCrush's Light plan (2,000 calls a day) keeps it going for good.

The enclave cannot hold a key in its environment, which its attestation publishes: it reads the keys from Secret Manager through its own attestation (`apps/oracle/src/enclave-secret.ts`).
Google's token service exchanges the launcher's token only through a workload identity provider that trusts production Confidential Space, and Secret Manager releases the keys only to the enclave image's digest, so no other image, nor anyone holding the VM, can read them.

## What a signer checks before it signs

Every signer (the five hosts and the enclave) runs `src/signer-server.ts`:

1. The bytes: this registry, a run id above the chain's, an observation time near its own clock, live trends in their slots, and each index exactly what the method gives for the readings sent along (`src/proposal.ts`).
2. Each reading's window is the method's (24 hours ending at the reading, or one whole UTC day for Wikipedia), and its terms are the ones the trend's listing binds; otherwise the item is refused.
   A reading that names no window or terms at all is refused too (Nansen's flows aside, which cannot be counted again), so the coordinator cannot set an invented reading beside a true one.
3. It counts each reading that can count under the method in force again itself (`readingCounts`: not a source at weight 0, such as GDELT now), over the same window with the same request (`src/verify.ts`): Bluesky, Hacker News and Wikipedia with no key (GDELT too, under a method that weighs it), LunarCrush with `LUNARCRUSH_API_KEYS` on the hosts and the keys Secret Manager releases to the enclave's image (each stops counting when its keys are down to `LUNARCRUSH_MIN_REMAINING` calls together).
   Nansen cannot be counted again (its endpoint has no window and the free plan allows two calls a day), so its readings stay unverified everywhere.
   Each source has its own polite lane (Bluesky 0.35 s apart, Hacker News half a second, Wikimedia 0.6 s with a contact User-Agent, GDELT 6 to 10 s, resting after a refusal), each reading is counted once and kept, and a proposal waits at most `VERIFY_WAIT_MS` (6 s) for the counts; a count that is not back by then, or a source that refused, only leaves that reading unverified, and the count goes on for the next proposal.
4. **Coverage:** the readings it could not count itself at that moment may carry at most half of the index.
   That is the method's cap on one source, so any one source a signer cannot check (Nansen, LunarCrush before the enclave has read its keys, a free source while it refuses a host) is acceptable alone, and unchecked sources carrying more than half are not signed.
   A trend read by Bluesky and one other source puts three quarters on that other source, so a signer that cannot count it at that moment (LunarCrush once its keys run low) refuses the trend until it can.
5. **Agreement:** the index from its own counts (and the proposal's readings where it has none) must be within 1 point of the proposed index.
   A window counted again comes back the same up to posts indexed late or deleted since: on the live trends of 2026-12-03, six of seven Bluesky windows came back identical after 16 and again after 47 minutes and one by a single post in 625, and every Hacker News window came back identical.
   A 1% difference in every source moves the index by under 0.2 points, and one post either way moves a source with ten or more posts by at most 1.3 points of its component (0.65 at the half cap); only single-digit counts can differ by more, and that item then waits for the collector's next reading.
6. **One recount on disagreement:** when its own count of a window would refuse the item and that count is more than 10 minutes old, the signer counts the window once more (at most once per window in 30 minutes) and decides on the new count.
   On 2026-12-04 two signers had counted one window at 833 where the collector had 1,800 and every key later gave 2,086, and they kept refusing that trend for six hours, until the collector's next reading, because a value was kept for good once counted.
   Why they got 833 is not known; every LunarCrush count is now logged with its hours, and the logs since (2026-12-04 19:00 to 2026-12-06 05:00 UTC) show two other causes, both addressed under LunarCrush readings above: a spike in a window's last hours that LunarCrush filled in after the collector read it ($orcl, 645 against 858), and a post filed under a topic twelve hours late (one creator against none).
   The recount bounds how long one such count can refuse a signer; the collector's re-read of a stalled trend bounds how long it can hold the trend.
   A recount not back by the deadline leaves the refusal on the old count; it is never treated as an unchecked source.

7. **No older window:** a reading whose window ends before the newest one this signer already signed for that trend and source is refused (`SignedWindows` in `src/signer-state.ts`).
   A reading counts until its source sends a newer one, so without this the coordinator could carry any past window a signer would count the same, stepping an index back with nothing new arriving or choosing among old windows for a settlement (round 7 of the independent review).
   The same window again is signed: the collector reads a LunarCrush window once more when its count is in doubt, and a Wikipedia day stays the same day until the next.
   A host keeps the record on disk with its counts; the enclave keeps it in memory since its boot. `WINDOW_RULE=log` only logs such a refusal, for a rollout's first cycles.
   The coordinator can still hold a new reading back for a while (it decides when to report), but it cannot go back to an older one.

A signer names every item it refuses (`update 3: ...; update 7: ...`), and the coordinator drops those and asks again for the rest.
A signer also says which refused items it refused only because its own counts were still under way.

### What a count costs a signer

Each value is kept while its reading can count (a reading is held until its source sends a newer one, so a week past its window's end, within the cache's size), in memory and, on a host, on disk (`STATE_DIR`, saved every 30 s and at shutdown), so a restart does not count every live reading again; the enclave has no disk and keeps memory only.
A failed count is asked again on a backoff that doubles per failure: two minutes up to an hour for the free sources (ten minutes for a GDELT answer with nothing in it), fifteen minutes up to six hours for a LunarCrush outage, and six hours for a LunarCrush answer with no reading for the window.
A failure that cost no request (a lane resting after a 429, LunarCrush paused to leave the collector its calls) waits exactly until the rest or the pause ends, an answer that cannot change for its window (a topic answered under another name, a topic every key's plan refuses, a reading with no terms) is not asked again for that window, and a LunarCrush window costs a signer at most three requests.
Every signer's `/health` counts, per source, the requests it sent, the values it found, its failures by reason, the answers it gave without a request, its cache hits and its recounts, and each LunarCrush key by the first 8 hex characters of its SHA-256 (never the key).

## Which signers sign

The coordinator sends each proposal to a primary set first: as many signers as the registry's threshold, the enclave and then the hosts in `SIGNER_URLS` order (or `SIGNER_PRIMARY_URLS`), the same set every time, so each reading is counted by the same signers.
The others are asked one at a time, each the moment a primary refuses, fails or has not answered within `SIGNER_HEDGE_MS` (8 s), and the report goes out as soon as a threshold of distinct keys signed.
A primary that refused an item only while its own counts were under way is not stood in for: the item is dropped and offered again at the next run, by when that signer has counted it.
A signer whose key is not in the registry's set (read from each signer's `/health`) is asked last.
Every signer counts and checks everything it signs itself; none relies on another's count.
The signatures that go on chain are the first threshold to arrive, normally the primaries', so signers 4 and 5 appear in the public audit only when they stood in for one.

## Run ids

A report's run id must be above the registry's last one (the program refuses any other), and a signer refuses one more than 64 ahead of the chain's or its own clock.
The coordinator starts each run at the larger of the chain's last run id plus one and the observation time, and gives every set of bytes it asks for its own run id: a retry without the items a signer refused, and the batch after one that did not land, each take the next id.
Each signer records every run id it signs with the SHA-256 of the exact bytes (a host on disk, written before the signature leaves; the enclave in memory, since its key is new at every boot) and refuses other bytes under a run id it already signed; asking again for the same bytes gets the same signature.
It does not refuse lower run ids: the registry takes only increasing ids anyway, so refusing them would protect nothing and would stop a signer after a step back in the coordinator's clock.
A host whose record is lost (a new volume, a damaged file) refuses every run id it could have signed before (up to the larger of the chain's last run id and the time it started, plus 64), about a minute of refusals.

## What a run reports

- A run samples trends whose Up/Down series wait on a settlement observation first, then up to two new candidates while live slots are free, then the trends observed longest ago.
- A measured trend is reported when its heartbeat (420 s) is due, when it moved at least 1%, when a series waits on its settlement, or when a perp request on it waits for the next report (a request is refunded after 180 s, sooner than a steady trend's heartbeat); trends past half their heartbeat ride along when a report goes out anyway.
- A candidate is offered by the backend's queue only with two live attention sources, and lists when its index is at least 5 points; a crypto candidate also needs smart-money net inflow of at least 100,000 USD, unless an admin kept the topic.
- A topic that retired lists again as `<base>.2` up to `<base>.9`.
- The first observation at or after a registered series expiry settles that series on chain.
- A run with nothing to report sends no transaction.
