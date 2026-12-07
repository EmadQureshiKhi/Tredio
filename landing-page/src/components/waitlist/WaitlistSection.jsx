"use client";
import { useEffect, useRef } from "react";
import WaitlistForm from "./WaitlistForm";
import { ART } from "@/config/content";
import { runFx } from "@/lib/fx";

const STATUE = JSON.stringify({ fx: 0.27, fy: 0.22, zoom: 1.35, contrast: 1.7, shift: 0.045 });

// Just before the footer: where the site stands today and the inline Mainnet waitlist form, beside Athena drawn in a
// flickering black and white. The menu's "Waitlist" item scrolls here.
export default function WaitlistSection() {
  const ref = useRef(null);
  useEffect(() => runFx(ref.current), []);

  return (
    <section ref={ref} id="waitlist" aria-labelledby="waitlist-heading" className="wl">
      <div className="wl-glow" aria-hidden="true" />
      <div className="wl-statue" aria-hidden="true">
        <canvas data-fx="glitch" data-src={ART("athena")} data-o={STATUE} />
      </div>
      <div className="wl-in">
        <div>
          <p className="eyebrow">Mainnet waitlist</p>
          <h2 id="waitlist-heading">
            Tredio is live on Solana devnet. <span>Mainnet is next.</span>
          </h2>
          <p className="lead">
            Every market you can trade today runs on Solana devnet with test USDC. Leave your email and you will hear the moment real attention markets open on mainnet, with early access to the beta.
          </p>
        </div>
        <div>
          <WaitlistForm tone="dark" />
        </div>
      </div>
    </section>
  );
}
