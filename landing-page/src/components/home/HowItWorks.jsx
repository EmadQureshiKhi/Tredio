"use client";
import { useEffect, useRef, useState } from "react";
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { useLenis } from "lenis/react";
import { ART, HOW_IT_WORKS } from "@/config/content";
import { runFx } from "@/lib/fx";

gsap.registerPlugin(ScrollTrigger);

const ROMAN = ["I", "II", "III", "IV", "V"];
const ASCII = JSON.stringify({ cell: 12, fg: "#9C93E8", invert: true, gamma: 1.25, lo: 0.12 });

// How it works. Wide screens: a tall section with a sticky stage. The jet flies left across the top on its flare while
// five scenes slide beneath it, and behind them the current scene is drawn again in dots. Phones stack the scenes.
export default function HowItWorks() {
  const ref = useRef(null);
  const goRef = useRef(() => {});
  const [step, setStep] = useState(0);
  const lenis = useLenis();

  useEffect(() => {
    const root = ref.current;
    const stop = runFx(root);
    const mm = gsap.matchMedia();
    mm.add("(min-width: 1024px)", () => {
      const track = root.querySelector(".hw-track");
      const cards = [...root.querySelectorAll(".hw-card")];
      const ticks = [...root.querySelectorAll(".hw-ticks b")];
      const arts = [...root.querySelectorAll(".hw-ascii canvas")];
      const jet = root.querySelector(".hw-jet");
      const n = cards.length;
      let cur = -1;
      const st = ScrollTrigger.create({
        trigger: root,
        start: "top top",
        end: "bottom bottom",
        scrub: true,
        onUpdate: (s) => {
          const pos = s.progress * (n - 1);
          const stepPx = (52.2 * window.innerWidth) / 100;
          gsap.set(track, { x: -pos * stepPx });
          cards.forEach((c, i) => {
            const d = Math.min(1, Math.abs(i - pos));
            gsap.set(c, { scale: 1 - d * 0.09, opacity: 1 - d * 0.55 });
            gsap.set(c.querySelector("img"), { xPercent: (i - pos) * 5 });
          });
          ticks.forEach((t, i) => gsap.set(t, { scaleX: clamp01(pos - i + 1) }));
          // The jet's nose travels from the right of the screen to its left edge; its flare trails off to the right.
          gsap.set(jet, { x: `${62 - s.progress * 66}vw`, y: Math.sin(s.progress * 9) * 4 });
          const k = Math.round(pos);
          if (k !== cur) {
            cur = k;
            arts.forEach((a, i) => a.classList.toggle("on", i === k));
            setStep(k);
          }
        },
      });
      goRef.current = (i) => {
        const top = root.getBoundingClientRect().top + window.scrollY;
        const span = root.offsetHeight - window.innerHeight;
        lenis?.scrollTo(top + (Math.max(0, Math.min(n - 1, i)) / (n - 1)) * span, { duration: 1.1 });
      };
      return () => st.kill();
    });
    return () => {
      mm.revert();
      stop();
    };
  }, [lenis]);

  return (
    <section ref={ref} id="about" className="hw" aria-labelledby="hw-heading">
      <div className="hw-stage">
        <div className="hw-ascii" aria-hidden="true">
          {HOW_IT_WORKS.map((h) => (
            <canvas key={h.art} data-fx="ascii" data-src={ART(h.art)} data-o={ASCII} />
          ))}
        </div>
        <p id="hw-heading" className="eyebrow hw-eye">
          How it works
        </p>
        <div className="hw-jet" aria-hidden="true">
          {/* eslint-disable-next-line @next/next/no-img-element -- a wide transparent strip, sized by the stage */}
          <img src="/assets/img/jet-strip.webp" alt="" width={1590} height={240} />
        </div>
        <div className="hw-track">
          {HOW_IT_WORKS.map((h, i) => (
            <article key={h.label} className="hw-card">
              {/* eslint-disable-next-line @next/next/no-img-element -- moved by the scroll, larger than its card */}
              <img src={ART(h.art)} alt="" loading="lazy" />
              <span className="hw-num" aria-hidden="true">
                {ROMAN[i]}
              </span>
              <div className="hw-meta">
                <span>{h.label}</span>
                <span>{h.detail}</span>
              </div>
              <div className="hw-txt">
                <h3>{h.heading}</h3>
                <p>{h.description}</p>
              </div>
            </article>
          ))}
        </div>
        <div className="hw-nav">
          <button type="button" className="rbtn" aria-label="Previous step" onClick={() => goRef.current(step - 1)}>
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M10 3 5 8l5 5" fill="none" stroke="currentColor" strokeWidth="1.5" />
            </svg>
          </button>
          <button type="button" className="rbtn" aria-label="Next step" onClick={() => goRef.current(step + 1)}>
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M6 3l5 5-5 5" fill="none" stroke="currentColor" strokeWidth="1.5" />
            </svg>
          </button>
          <div className="hw-ticks" aria-hidden="true">
            {HOW_IT_WORKS.map((h) => (
              <i key={h.label}>
                <b />
              </i>
            ))}
          </div>
          <span className="mono hw-count" aria-live="polite">
            {ROMAN[step]} / V
          </span>
        </div>
      </div>
    </section>
  );
}

const clamp01 = (v) => Math.max(0, Math.min(1, v));
