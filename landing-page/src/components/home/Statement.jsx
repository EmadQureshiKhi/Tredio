"use client";
import { useEffect, useRef } from "react";
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { ART, STATEMENT } from "@/config/content";

gsap.registerPlugin(ScrollTrigger);

// The four lines after the hero. Words fill in as the block scrolls past, and once a line reaches the word named in
// STATEMENT a small picture opens inside it.
export default function Statement() {
  const ref = useRef(null);

  useEffect(() => {
    const words = [...ref.current.querySelectorAll(".st-w")];
    const pills = [...ref.current.querySelectorAll(".st-pill")];
    const st = ScrollTrigger.create({
      trigger: ref.current,
      start: "top 62%",
      end: "bottom 78%",
      scrub: true,
      onUpdate: (s) => {
        const n = Math.round(s.progress * words.length);
        words.forEach((w, i) => w.classList.toggle("on", i < n));
        pills.forEach((p) => p.classList.toggle("on", p.previousElementSibling.classList.contains("on")));
      },
    });
    return () => st.kill();
  }, []);

  return (
    <section ref={ref} id="about-intro" className="st" aria-label="Trade what the internet watches. Scored 0 to 100. Signed on Solana. Settled in USDC.">
      <h2 aria-hidden="true">
        {STATEMENT.map(({ line, after, art }) => (
          <span key={line} className="st-ln">
            {line.split(" ").map((w, k) => (
              <span key={k}>
                <span className="st-w">{w}</span>
                {k + 1 === after && (
                  <span className="st-pill">
                    {/* eslint-disable-next-line @next/next/no-img-element -- a few pixels tall, inside the text */}
                    <img src={ART(art)} alt="" loading="lazy" />
                  </span>
                )}{" "}
              </span>
            ))}
          </span>
        ))}
      </h2>
    </section>
  );
}
