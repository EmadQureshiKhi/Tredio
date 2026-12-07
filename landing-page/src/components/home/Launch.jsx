"use client";
import { useEffect, useRef } from "react";
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { APP_URL } from "@/config/links";
import { ART } from "@/config/content";

gsap.registerPlugin(ScrollTrigger);

const OPEN = "polygon(41% 0%, 61.5% 0%, 95.75% 100%, 3.75% 100%)";
const SHUT = "polygon(50% 0%, 50% 0%, 50% 100%, 50% 100%)";

// The way into the app: the ruined temple at sunset with LAUNCH glowing over it. Pointing at the middle opens a beam of
// the feed itself (a wall of the pictures people post) with the call to action on it. Phones show both, one above the other.
export default function Launch() {
  const ref = useRef(null);

  useEffect(() => {
    const root = ref.current;
    const sec = root.querySelector(".ln");
    const panel = root.querySelector(".ln-panel");
    const hit = root.querySelector(".ln-hit");
    const open = () => {
      sec.classList.add("on");
      gsap.to(panel, { clipPath: OPEN, duration: 0.45, ease: "power2.out", overwrite: true });
    };
    const shut = () => {
      sec.classList.remove("on");
      gsap.to(panel, { clipPath: SHUT, duration: 0.45, ease: "power2.inOut", overwrite: true });
    };
    hit.addEventListener("mouseenter", open);
    hit.addEventListener("mouseleave", shut);
    hit.addEventListener("focus", open);
    hit.addEventListener("blur", shut);
    // The section slides up over the one before it.
    const ctx = gsap.context(() => {
      gsap.fromTo(root, { yPercent: -50 }, { yPercent: 0, ease: "none", scrollTrigger: { trigger: root, start: "top bottom", end: "bottom 50%", scrub: true } });
    });
    return () => {
      ctx.revert();
      hit.removeEventListener("mouseenter", open);
      hit.removeEventListener("mouseleave", shut);
      hit.removeEventListener("focus", open);
      hit.removeEventListener("blur", shut);
    };
  }, []);

  return (
    <div ref={ref} id="launch" className="ln-root max-lg:!transform-none">
      <section className="ln" aria-labelledby="ln-heading">
        <div className="ln-bg">
          {/* eslint-disable-next-line @next/next/no-img-element -- full-bleed backdrop, scaled on hover */}
          <img src={ART("island")} alt="" loading="lazy" />
        </div>
        <div className="ln-word" aria-hidden="true">
          LAUNCH
        </div>
        <div className="ln-panel">
          {/* eslint-disable-next-line @next/next/no-img-element -- revealed by the beam */}
          <img src="/assets/img/launch-thumbnails.jpg" alt="" loading="lazy" />
          <div className="ln-copy">
            <h2 id="ln-heading">Ready to trade the feed?</h2>
            <p>
              Something is trending right now. Connect Solflare or a passkey and trade it on Solana devnet, <span className="whitespace-nowrap">no SOL needed.</span>
            </p>
            <a href={APP_URL} target="_blank" rel="noopener noreferrer" className="ln-go">
              Launch App
              <i>
                <svg viewBox="0 0 16 16" fill="none" stroke="#000" strokeWidth="1.6" aria-hidden="true">
                  <path d="M2 8h11M9 3.5 13.5 8 9 12.5" />
                </svg>
              </i>
            </a>
          </div>
        </div>
        <a className="ln-hit" href={APP_URL} target="_blank" rel="noopener noreferrer" aria-label="Launch the Tredio app" />
      </section>
    </div>
  );
}
