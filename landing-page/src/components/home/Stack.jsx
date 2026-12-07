"use client";
import { useEffect, useRef } from "react";
import Image from "next/image";
import { DATA_SOURCES, STACK } from "@/config/partners";

// Logos are sized to the same optical area, so a wide wordmark and a compact one carry equal weight.
const LOGO_AREA = 6400;

function Mark({ item }) {
  if (!item.logo) {
    return <span className="font-third text-[clamp(20px,1.7vw,30px)] leading-none tracking-[-0.01em] text-white">{item.name}</span>;
  }
  const { src, ratio, scale = 1, minWidth = 0, withName = false } = item.logo;
  if (withName) {
    // A symbol on its own says nothing yet, so it sits at the name's cap height plus a little, beside the name.
    return (
      <span className="flex items-center gap-[0.45em] font-third text-[clamp(20px,1.7vw,30px)] leading-none tracking-[-0.01em] text-white">
        <Image src={src} alt="" width={Math.round(40 * ratio)} height={40} className="h-[1.3em] w-auto" />
        {item.name}
      </span>
    );
  }
  const width = Math.max(minWidth, Math.round(Math.sqrt(LOGO_AREA * ratio) * scale));
  return (
    <Image
      src={src}
      alt={item.name}
      width={width}
      height={Math.round(width / ratio)}
      className="h-auto max-w-[82%] [width:calc(var(--logo-w)*var(--logo-scale))] min-w-[var(--logo-min)]"
      style={{ "--logo-w": `${width}px`, "--logo-min": minWidth ? `${minWidth}px` : "0px" }}
    />
  );
}

function Card({ item }) {
  const body = (
    <>
      <div className="flex flex-1 items-center justify-center px-4">
        <Mark item={item} />
      </div>
      <p className="px-4 pb-4 text-center font-body text-[12px] leading-[1.35] text-white/55 sm:text-[13px]">{item.role}</p>
    </>
  );
  const className =
    "bw-cell flex min-h-[148px] flex-col rounded-2xl border border-white/[0.08] bg-white/[0.03] pt-5 transition-colors sm:min-h-[172px] lg:min-h-[clamp(172px,12vw,220px)]";
  if (!item.href) return <li className={className}>{body}</li>;
  return (
    <li className="flex">
      <a
        href={item.href}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`${item.name} (${item.role})`}
        className={`${className} w-full hover:border-[#9C93E8]/40 hover:bg-white/[0.05] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9C93E8]`}
      >
        {body}
      </a>
    </li>
  );
}

function Group({ title, items }) {
  return (
    <div className="mt-14 first-of-type:mt-0 lg:mt-[4.5vw]">
      <h3 className="mb-5 font-body text-[12px] font-semibold uppercase tracking-[0.18em] text-white/55">{title}</h3>
      <ul className="bw-grid relative z-[1] grid grid-cols-2 gap-3 [--logo-scale:0.8] sm:grid-cols-3 sm:gap-4 sm:[--logo-scale:0.9] lg:[--logo-scale:1]">
        {items.map((item) => (
          <Card key={item.name} item={item} />
        ))}
      </ul>
    </div>
  );
}

// Traces between the cells, one per column, drawn from where the cells are: each runs up from a cell to the one above
// it (across the two groups too), with solder pads at both ends and a pulse travelling up, from the data to the stack.
function drawTraces(box, svg) {
  const base = box.getBoundingClientRect();
  const cells = [...box.querySelectorAll(".bw-cell")].map((el) => {
    const r = el.getBoundingClientRect();
    return { x: r.left - base.left + r.width / 2, top: r.top - base.top, bottom: r.bottom - base.top };
  });
  const cols = new Map();
  cells.forEach((c) => {
    const key = Math.round(c.x / 8);
    if (!cols.has(key)) cols.set(key, []);
    cols.get(key).push(c);
  });
  const parts = [];
  let n = 0;
  cols.forEach((col) => {
    col.sort((a, b) => a.top - b.top);
    for (let i = 1; i < col.length; i++) {
      const a = col[i - 1];
      const b = col[i];
      const y0 = b.top;
      const y1 = a.bottom;
      const len = y0 - y1;
      if (len < 6) continue;
      // Across the wider gap between the groups, a small jog halfway, as on a board.
      const jog = n % 2 ? 14 : -14;
      const mid = y1 + len * 0.5;
      const long = len > 40;
      const d = long ? `M${b.x} ${y0}V${mid + 7}l${jog} -7V${y1 + 10}l${-jog} -7V${y1}` : `M${b.x} ${y0}V${y1}`;
      const total = long ? len + 2 * Math.hypot(14, 7) - 14 : len;
      parts.push(
        `<path class="tr-line" d="${d}"/><path class="tr-pulse" d="${d}" style="--len:${-(total + 40)}px;--dur:${2.2 + (n % 3) * 0.5}s;--delay:${(n * 0.37) % 2.4}s" stroke-dasharray="18 ${Math.round(total + 40)}"/>` +
          `<circle class="tr-pad" cx="${b.x}" cy="${y0}" r="3"/><circle class="tr-pad" cx="${a.x}" cy="${y1}" r="3"/>`,
      );
      n++;
    }
  });
  svg.setAttribute("viewBox", `0 0 ${base.width} ${base.height}`);
  svg.innerHTML = parts.join("");
}

// "Built with": the network and services Tredio runs on, and the sources its attention index reads. Cells light up
// under the cursor (the light spills onto their neighbours), and pulses run up the traces from the data to the stack.
export default function Stack() {
  const boxRef = useRef(null);
  const svgRef = useRef(null);

  useEffect(() => {
    const box = boxRef.current;
    const svg = svgRef.current;
    const draw = () => drawTraces(box, svg);
    draw();
    const ro = new ResizeObserver(draw);
    ro.observe(box);
    let raf = 0;
    const move = (e) => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        box.querySelectorAll(".bw-cell").forEach((c) => {
          const r = c.getBoundingClientRect();
          c.style.setProperty("--mx", `${e.clientX - r.left}px`);
          c.style.setProperty("--my", `${e.clientY - r.top}px`);
        });
      });
    };
    const enter = () => box.classList.add("bw-lit");
    const leave = () => box.classList.remove("bw-lit");
    const fine = window.matchMedia("(hover: hover)").matches;
    if (fine) {
      box.addEventListener("pointermove", move);
      box.addEventListener("pointerenter", enter);
      box.addEventListener("pointerleave", leave);
    }
    return () => {
      ro.disconnect();
      cancelAnimationFrame(raf);
      box.removeEventListener("pointermove", move);
      box.removeEventListener("pointerenter", enter);
      box.removeEventListener("pointerleave", leave);
    };
  }, []);

  return (
    <section id="stack" aria-labelledby="stack-heading" className="relative z-[1] w-full bg-[#09090B] text-white">
      <div className="mx-auto w-full max-w-[1600px] px-6 py-24 sm:px-[6vw] lg:px-[4vw] lg:py-[8vw]">
        <div className="grid items-end gap-6 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,0.9fr)] lg:gap-[6vw]">
          <div>
            <p className="font-body text-[12px] font-semibold uppercase tracking-[0.18em] text-[#C9C3F5]">Built with</p>
            <h2 id="stack-heading" className="mt-5 text-balance font-third text-[clamp(38px,4.6vw,84px)] leading-[1.02] tracking-[-0.02em]">
              Built on Solana. Fed by the open web.
            </h2>
          </div>
          <p className="max-w-[560px] text-pretty font-body text-[clamp(16px,1.15vw,19px)] leading-[1.6] text-white/70">
            Tredio runs on these networks and services, and its attention index reads these sources. Names and logos belong to
            their owners, and showing them here does not mean they endorse Tredio.
          </p>
        </div>

        <div ref={boxRef} className="relative mt-14 lg:mt-[5vw]">
          <svg ref={svgRef} className="bw-traces" aria-hidden="true" />
          <Group title="Runs on" items={STACK} />
          <Group title="Attention data" items={DATA_SOURCES} />
        </div>
      </div>
    </section>
  );
}
