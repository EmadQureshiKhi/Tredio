"use client";
import { useState } from "react";
import { APP_URL } from "@/config/links";
import { ART, EXAMPLES } from "@/config/content";

// The three kinds of market as columns: the one you point at opens to its engraving, its terms and its story.
// They illustrate the market types; the app lists the live trends. Phones show all three open, one under another.
const TINTS = ["#8E84E0", "#7D72D6", "#6F61D1"];

export default function Markets() {
  const [on, setOn] = useState(0);

  return (
    <section id="examples" className="mk" aria-labelledby="mk-heading">
      <div className="mk-head">
        <div>
          <p className="eyebrow">Markets</p>
          <h2 id="mk-heading">Three ways to trade a trend.</h2>
        </div>
        <a href={APP_URL} target="_blank" rel="noopener noreferrer" className="pill-btn mk-live">
          See the live trends
        </a>
      </div>
      <div className="mk-cols">
        {EXAMPLES.map((e, i) => (
          <article
            key={e.ticker}
            className={`mc${on === i ? " on" : ""}`}
            style={{ "--tint": TINTS[i] }}
            onMouseEnter={() => setOn(i)}
            onFocus={() => setOn(i)}
            tabIndex={0}
            aria-label={`${e.ticker}: ${e.marketType}`}
          >
            <div className="mc-img">
              {/* eslint-disable-next-line @next/next/no-img-element -- wider than its column, revealed as it opens */}
              <img src={ART(e.art)} alt="" loading="lazy" />
            </div>
            <div className="mc-tint" />
            <div className="mc-top">
              <p className="eyebrow">Market 0{i + 1}</p>
              <h3>{e.ticker}</h3>
            </div>
            <span className="mc-go" aria-hidden="true">
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                <path d="M8 2v12M2 8h12" />
              </svg>
            </span>
            <span className="mc-vname" aria-hidden="true">
              {e.ticker}
            </span>
            <span className="mc-no" aria-hidden="true">
              0{i + 1}
            </span>
            <div className="mc-body">
              <dl className="mc-spec">
                <dt>Asset class</dt>
                <dd>{e.assetClass}</dd>
                <dt>Market type</dt>
                <dd>{e.marketType}</dd>
                <dt>Network</dt>
                <dd>{e.network}</dd>
              </dl>
              <p>{e.quote}</p>
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}
