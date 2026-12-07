"use client";
import { useEffect, useRef } from "react";
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { NUMBERS, NUMBERS_LEAD } from "@/config/content";
import { explode } from "@/lib/diagram";

gsap.registerPlugin(ScrollTrigger);

const pad = (n) => String(n).padStart(2, "0");

// The numbers as the index taken apart: a stack of plates opens as the section arrives, then each step lifts and darkens
// one plate while its number rolls in below and its story sits beside it.
export default function Numbers() {
  const ref = useRef(null);

  useEffect(() => {
    const root = ref.current;
    // Top plate first in NUMBERS; the diagram builds bottom up.
    const layers = NUMBERS.map((n, i) => ({ title: n.heading, sub: n.number, tex: n.tex, side: i % 2 ? "l" : "r" })).reverse();
    const xp = explode(root.querySelector(".nm-xp"), { layers, rule: 6 });
    const big = root.querySelector(".nm-big");
    // The rolling numbers are added and removed here, outside React, so the element starts empty.
    big.replaceChildren(document.createElement("span"));
    const count = root.querySelector(".nm-count");
    const h = root.querySelector(".nm-copy h3");
    const p = root.querySelector(".nm-text");
    const steps = [...root.querySelectorAll(".nm-steps i")];
    const n = NUMBERS.length;
    let cur = -1;
    const set = (k) => {
      if (k === cur) return;
      const dir = k > cur ? 1 : -1;
      const first = cur < 0;
      cur = k;
      xp.active(n - 1 - k);
      steps.forEach((s, i) => s.classList.toggle("on", i === k));
      count.textContent = `${pad(k + 1)} / ${pad(n)}`;
      const old = big.firstElementChild;
      if (first) {
        old.textContent = NUMBERS[k].number;
      } else {
        const nu = document.createElement("span");
        nu.textContent = NUMBERS[k].number;
        big.appendChild(nu);
        gsap.fromTo(nu, { yPercent: 100 * dir }, { yPercent: 0, duration: 0.7, ease: "power3.out" });
        gsap.to(old, { yPercent: -100 * dir, duration: 0.7, ease: "power3.out", onComplete: () => old.remove() });
      }
      gsap.fromTo(
        [h, p],
        { opacity: 0, y: 12 },
        { opacity: 1, y: 0, duration: 0.5, stagger: 0.06, overwrite: true, onStart: () => ((h.textContent = NUMBERS[k].heading), (p.textContent = NUMBERS[k].content)) },
      );
    };
    set(0);
    const st = ScrollTrigger.create({
      trigger: root,
      start: "top top",
      end: "bottom bottom",
      scrub: true,
      onUpdate: (s) => {
        // The stack opens over the first tenth of the section, then one layer lights per step.
        const wide = window.innerWidth >= 1024;
        xp.gap(`${0.5 + Math.min(1, s.progress / 0.1) * (wide ? 3.6 : 6.4)}vw`);
        set(Math.min(n - 1, Math.floor((Math.max(0, s.progress - 0.06) / 0.94) * n)));
      },
    });
    return () => st.kill();
  }, []);

  return (
    <section ref={ref} id="numbers" className="nm" aria-labelledby="nm-lead">
      <div className="nm-stage">
        <p id="nm-lead" className="serif nm-lead">
          {NUMBERS_LEAD}
        </p>
        <div className="nm-xp" aria-hidden="true" />
        <div className="nm-big" aria-hidden="true" />
        <div className="nm-copy" aria-live="polite">
          <p className="mono nm-count">01 / 05</p>
          <h3>{NUMBERS[0].heading}</h3>
          <p className="nm-text">{NUMBERS[0].content}</p>
        </div>
        <div className="nm-steps" aria-hidden="true">
          {NUMBERS.map((x) => (
            <i key={x.number} />
          ))}
        </div>
        {/* Every number, for readers that do not see the animation. */}
        <ul className="sr-only">
          {NUMBERS.map((x) => (
            <li key={x.number}>
              {x.number}: {x.heading}. {x.content}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
