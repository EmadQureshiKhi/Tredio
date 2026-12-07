"use client";
import { useEffect, useRef, useState } from "react";
import { ART, TRACKS } from "@/config/content";
import { CIRCUIT } from "@/lib/diagram";
import { runFx } from "@/lib/fx";

// The four tracks as a mosaic: each tile shows its engraving in blue halftone and turns to the picture itself when
// pointed at, with small halftone tiles and circuit drawings in the gaps. Phones stack the tiles, pictures on.
const HALF = { mode: "dot", cell: 5, fg: "#1D62A6", gamma: 0.95, lo: 0.1 };
const box = (l, t, w, h) => ({ left: `${l}vw`, top: `${t}vw`, width: `${w}vw`, height: `${h}vw` });

const TILES = [
  { style: box(4.6, 0, 26.6, 47), cls: "bt--tall" },
  { style: box(32.4, 0, 40.2, 22.4) },
  { style: box(32.4, 23.6, 24, 23.4) },
  { style: box(73.8, 5.4, 30.6, 31.4), cls: "bt--cut", fx: { gamma: 1.25, lo: 0.2 } },
];
const SMALL = [
  { style: box(57.6, 23.6, 15, 11.6), art: "vesuvius", o: { fx: 0.8, fade: "left" } },
  { style: box(73.8, 38, 11.8, 9), art: "pyramid", o: { fx: 0.3, fade: "bottom" } },
  { style: box(86.8, 38, 17.6, 9), art: "library", o: { fx: 0.75 } },
];
const RULES = [
  { left: 0, right: 0, top: "-.6vw", height: 1 },
  { left: 0, right: 0, top: "47.6vw", height: 1 },
  { left: "4vw", top: "-3vw", bottom: "-7vw", width: 1 },
  { left: "31.8vw", top: "-.6vw", bottom: "-7vw", width: 1 },
  { left: "73.2vw", top: "-3vw", bottom: "-7vw", width: 1 },
  { left: "31.8vw", width: "41.4vw", top: "23vw", height: 1 },
  { left: "73.2vw", right: 0, top: "37.4vw", height: 1 },
  { left: "73.2vw", right: 0, top: "4.8vw", height: 1 },
];
const DRAWINGS = [
  ["chip", { left: "58vw", top: "36.4vw", width: "6.6vw", height: "6.6vw" }],
  ["xbox", { left: "65.4vw", top: "43.6vw", width: "7.2vw", height: "2.2vw" }],
  ["traces", { left: "65vw", top: "36.6vw", width: "8vw", height: "4vw" }],
  ["ticks", { left: "73.8vw", top: "1.7vw", width: "4vw", height: "1.1vw" }],
  ["dial", { left: "1vw", top: "19vw", width: "2vw", height: "4vw" }],
  ["cross", { left: "1.25vw", top: "1.2vw", width: "1.5vw", height: "1.5vw" }],
  ["cross", { left: "1.25vw", top: "44.6vw", width: "1.5vw", height: "1.5vw" }],
  ["frame", { left: "79.4vw", top: "1.2vw", width: "20.6vw", height: "2.2vw" }],
];

export default function Tracks() {
  const ref = useRef(null);
  const [on, setOn] = useState(0);

  useEffect(() => runFx(ref.current), []);

  return (
    <section ref={ref} id="tracks" className="tr" aria-labelledby="tr-heading">
      <div className="tr-head">
        <h2 id="tr-heading" className="eyebrow">
          Tracks
        </h2>
        <p className="mono tr-fig">Fig. 01 to 04</p>
      </div>
      <div className="bento">
        {RULES.map((r, i) => (
          <i key={i} className="rule" style={r} />
        ))}
        {TRACKS.map((t, i) => (
          <article key={t.id} className={`bt ${TILES[i].cls ?? ""}${on === i ? " on" : ""}`} style={TILES[i].style} onMouseEnter={() => setOn(i)}>
            <div className="bt-pic">
              <canvas data-fx="halftone" data-src={ART(t.art)} data-o={JSON.stringify({ ...HALF, fx: t.focus[0], fy: t.focus[1], ...TILES[i].fx })} />
              {/* eslint-disable-next-line @next/next/no-img-element -- crossfades over its own halftone */}
              <img src={ART(t.art)} alt="" loading="lazy" style={{ objectPosition: `${t.focus[0] * 100}% ${t.focus[1] * 100}%` }} />
            </div>
            <span className="bt-no">{t.id}</span>
            <div className="bt-bar">
              <h3>{t.name}</h3>
              <h4>{t.title}</h4>
              <div className="bt-more">
                <p>{t.description}</p>
              </div>
            </div>
          </article>
        ))}
        {SMALL.map((s) => (
          <div key={s.art} className="bs" style={s.style} aria-hidden="true">
            <canvas data-fx="halftone" data-src={ART(s.art)} data-o={JSON.stringify({ mode: "bayer", cell: 3, fg: "#1D62A6", gamma: 0.9, lo: 0.08, ...s.o })} />
          </div>
        ))}
        {DRAWINGS.map(([k, style], i) => (
          <div key={i} className="cir" style={{ position: "absolute", ...style }} aria-hidden="true" dangerouslySetInnerHTML={{ __html: CIRCUIT[k] }} />
        ))}
        <span className="lbl" style={{ left: "58vw", top: "44.6vw" }} aria-hidden="true">
          Fig. 03 / Chip
        </span>
        <span className="lbl" style={{ left: "81.6vw", top: "1.85vw" }} aria-hidden="true">
          Fig. 04 / Agents
        </span>
      </div>
    </section>
  );
}
