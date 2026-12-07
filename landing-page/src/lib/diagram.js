// Line drawings for the home page: the textures on the plates of the exploded diagram, the diagram itself, and the
// small technical drawings (a chip, traces, ticks) set between pictures. All static SVG strings, made here.

const P = (d) => `<svg viewBox="0 0 100 100" fill="none" stroke="currentColor" stroke-width=".55" preserveAspectRatio="none">${d}</svg>`;
const dots = (n, r = 0.9) => {
  let s = "";
  for (let y = 1; y <= n; y++) for (let x = 1; x <= n; x++) s += `<circle cx="${(x * 100) / (n + 1)}" cy="${(y * 100) / (n + 1)}" r="${r}" fill="currentColor" stroke="none"/>`;
  return s;
};

export const TEX = {
  // The open web: scattered sources wired to the middle.
  sources: P(`${[[16, 18], [44, 12], [78, 20], [86, 52], [70, 82], [34, 86], [12, 58]].map(([x, y]) => `<rect x="${x - 5}" y="${y - 5}" width="10" height="10"/><path d="M${x} ${y}L50 50"/>`).join("")}<circle cx="50" cy="50" r="6"/><circle cx="50" cy="50" r="1.6" fill="currentColor"/>`),
  grid: P(dots(9)),
  // Six signers, four of them filled.
  signers: P(`${[[26, 30], [50, 30], [74, 30], [26, 70], [50, 70], [74, 70]].map(([x, y], i) => `<circle cx="${x}" cy="${y}" r="8" ${i < 4 ? 'fill="currentColor" fill-opacity=".85"' : ""}/>`).join("")}<path d="M26 38v24M50 38v24M74 38v24M34 30h8M58 30h8M34 70h8M58 70h8"/><rect x="8" y="8" width="84" height="84" stroke-dasharray="2 2"/>`),
  chip: P(`<rect x="24" y="24" width="52" height="52"/><rect x="36" y="36" width="28" height="28" fill="currentColor" fill-opacity=".25"/>${[30, 40, 50, 60, 70].map((v) => `<path d="M${v} 24V12M${v} 76v12M24 ${v}H12M76 ${v}h12"/>`).join("")}`),
  // An order book: bids and asks out from the centre line.
  book: P(`<path d="M50 10v80"/>${[14, 24, 34, 44].map((y, i) => `<rect x="${50 - (34 - i * 7)}" y="${y}" width="${34 - i * 7}" height="6" fill="currentColor" fill-opacity=".35"/>`).join("")}${[54, 64, 74, 84].map((y, i) => `<rect x="50" y="${y}" width="${14 + i * 8}" height="6" fill="currentColor" fill-opacity=".35"/>`).join("")}`),
  // The index rising across ticks.
  wave: P(`<path d="M8 74 20 66 30 70 42 52 52 58 64 38 74 44 92 20" stroke-width="1.1"/><path d="M8 88h84M8 12v76"/>${[20, 32, 44, 56, 68, 80].map((x) => `<path d="M${x} 88v-3"/>`).join("")}<circle cx="92" cy="20" r="2.4" fill="currentColor"/>`),
  coin: P(`<circle cx="50" cy="50" r="30"/><circle cx="50" cy="50" r="21"/><circle cx="50" cy="50" r="5" fill="currentColor"/><path d="M8 90Q50 86 92 14" stroke-dasharray="2 2"/>`),
  vault: P(`<path d="M14 30V14h16M70 14h16v16M86 70v16H70M30 86H14V70"/><rect x="32" y="32" width="36" height="36"/><path d="M32 50h36M50 32v36"/><circle cx="50" cy="50" r="7" fill="currentColor" fill-opacity=".5"/>`),
};

/**
 * Builds an exploded stack of plates inside `el`, bottom to top: layers are { title, sub, tex, side: "l" | "r", rule }.
 * The gap, plate size and thickness are the CSS variables --xp-gap, --xp-size and --xp-thick on `el`.
 */
export function explode(el, { layers, rule = 5 }) {
  const n = layers.length;
  el.classList.add("xp");
  el.innerHTML =
    `<div class="xp-stage" style="--xp-drop:calc(${(n - 1) / 2} * var(--xp-gap,5vw) * .8387)">${layers
      .map((l, i) => `<div class="xp-plate" data-i="${i}" style="--i:${i}"><div class="xp-top">${TEX[l.tex] ?? ""}</div><div class="xp-side xp-side--f"></div><div class="xp-side xp-side--r"></div></div>`)
      .join("")}</div>` +
    layers
      .map((l, i) => {
        const side = l.side || (i % 2 ? "l" : "r");
        const y = `calc(50% + ${(n - 1) / 2 - i} * var(--xp-gap,5vw) * .8387)`;
        const x = "calc(50% + var(--xp-size,22vw) * .7071 + .5vw)";
        return `<div class="xp-co" data-i="${i}" data-side="${side}" style="top:${y};${side === "r" ? `left:${x}` : `right:${x}`}"><span class="xp-dot"></span><span class="xp-rule" style="width:${l.rule ?? rule}vw"></span><span class="xp-txt"><b>${l.title}</b>${l.sub ? `<i>${l.sub}</i>` : ""}</span></div>`;
      })
      .join("");
  const plates = [...el.querySelectorAll(".xp-plate")];
  const callouts = [...el.querySelectorAll(".xp-co")];
  return {
    plates,
    callouts,
    active(i) {
      plates.forEach((p, k) => p.classList.toggle("on", k === i));
      callouts.forEach((c, k) => c.classList.toggle("on", k === i));
    },
    gap(v) {
      el.style.setProperty("--xp-gap", v);
    },
  };
}

// Small technical drawings, after circuit diagrams.
export const CIRCUIT = {
  chip: `<svg viewBox="0 0 120 120" fill="none" stroke="currentColor"><rect x="34" y="34" width="52" height="52" rx="3"/><rect x="44" y="44" width="32" height="32" rx="1.5"/>${[42, 52, 60, 68, 78].map((v) => `<path d="M${v} 34V22M${v} 86v12M34 ${v}H22M86 ${v}h12"/>`).join("")}<circle cx="49" cy="49" r="1.6" fill="currentColor"/><path d="M0 60h22M98 60h22"/></svg>`,
  xbox: `<svg viewBox="0 0 150 46" fill="none" stroke="currentColor">${[0, 52, 104].map((x) => `<rect x="${x + 1}" y="1" width="44" height="44"/><path d="M${x + 1} 1l44 44M${x + 45} 1l-44 44"/>`).join("")}</svg>`,
  traces: `<svg viewBox="0 0 240 120" fill="none" stroke="currentColor"><path d="M0 20h70l22 22h60l18-18h70M0 60h40l20 20h90l24-24h66M0 100h110l16-16h114"/><circle cx="92" cy="42" r="3"/><circle cx="150" cy="80" r="3"/><circle cx="126" cy="84" r="3"/><circle cx="40" cy="60" r="3"/><rect x="196" y="12" width="14" height="14"/></svg>`,
  ticks: `<svg viewBox="0 0 80 22" fill="none" stroke="currentColor">${Array.from({ length: 20 }, (_, i) => `<path d="M${2 + i * 4} ${i % 5 ? 8 : 0}V22"/>`).join("")}</svg>`,
  cross: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M12 0v24M0 12h24"/><circle cx="12" cy="12" r="5"/></svg>`,
  dial: `<svg viewBox="0 0 60 120" fill="none" stroke="currentColor"><rect x="1" y="1" width="58" height="118" rx="29"/><circle cx="30" cy="30" r="17"/><rect x="24" y="16" width="12" height="28" rx="6"/><circle cx="30" cy="90" r="17"/><rect x="16" y="85" width="28" height="10" rx="5"/></svg>`,
  frame: `<svg viewBox="0 0 400 46" fill="none" stroke="currentColor" preserveAspectRatio="none"><path d="M0 1h400M0 45h400M30 1l26 44M370 1l-26 44"/></svg>`,
};
