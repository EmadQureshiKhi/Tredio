// Canvas effects drawn live from the site's own engravings (public/assets/art): halftone dots or an ordered dither,
// ASCII, and a black-and-white glitch. Each returns a dispose function; `runFx(root)` starts every
// <canvas data-fx="halftone|ascii|glitch" data-src="..." data-o='{...}'> under `root` as it nears the screen.

const B4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
const cache = new Map();

export function loadImg(src) {
  if (!cache.has(src)) {
    cache.set(
      src,
      new Promise((resolve, reject) => {
        const i = new Image();
        i.decoding = "async";
        i.onload = () => resolve(i);
        i.onerror = reject;
        i.src = src;
      }),
    );
  }
  return cache.get(src);
}

function size(cv) {
  const r = cv.getBoundingClientRect();
  const d = Math.min(window.devicePixelRatio || 1, 2);
  cv.width = Math.max(2, Math.round(r.width * d));
  cv.height = Math.max(2, Math.round(r.height * d));
  return { w: cv.width, h: cv.height, d };
}

function coverRect(iw, ih, w, h, fx = 0.5, fy = 0.5, zoom = 1) {
  const s = Math.max(w / iw, h / ih) * zoom;
  return [(w - iw * s) * fx, (h - ih * s) * fy, iw * s, ih * s];
}

function sample(img, cols, rows, o) {
  const c = document.createElement("canvas");
  c.width = cols;
  c.height = rows;
  const x = c.getContext("2d", { willReadFrequently: true });
  x.drawImage(img, ...coverRect(img.naturalWidth, img.naturalHeight, cols, rows, o.fx, o.fy, o.zoom));
  return x.getImageData(0, 0, cols, rows).data;
}

// Redraws when the canvas changes size by more than a pixel or two.
function onResize(cv, fn) {
  let t;
  let w = cv.clientWidth;
  let h = cv.clientHeight;
  const ro = new ResizeObserver(() => {
    if (Math.abs(cv.clientWidth - w) < 2 && Math.abs(cv.clientHeight - h) < 2) return;
    w = cv.clientWidth;
    h = cv.clientHeight;
    clearTimeout(t);
    t = setTimeout(fn, 120);
  });
  ro.observe(cv);
  return () => (clearTimeout(t), ro.disconnect());
}

// Fades the ink toward one or more edges.
function ramp(o, u, t) {
  if (!o.fade) return 1;
  const f =
    o.fade === "left" ? u : o.fade === "right" ? 1 - u : o.fade === "top" ? t : o.fade === "bottom" ? 1 - t : o.fade === "edges" ? Math.min(1, Math.min(u, 1 - u, t, 1 - t) * 4) : 1;
  return Math.pow(Math.max(0, Math.min(1, f * (o.fadeGain ?? 1.4))), o.fadePow ?? 1.2);
}

const lum = (px, i, g) => Math.pow((px[i] * 0.299 + px[i + 1] * 0.587 + px[i + 2] * 0.114) / 255, g);

/** Halftone: `dot` draws round dots sized by tone, `bayer` an ordered dither of square pixels. */
export async function halftone(cv, src, opts = {}) {
  const o = { cell: 6, fg: "#101417", bg: null, mode: "dot", invert: false, gamma: 1, lo: 0, hi: 1, fx: 0.5, fy: 0.5, zoom: 1, ...opts };
  const img = await loadImg(src);
  const draw = () => {
    const { w, h, d } = size(cv);
    const ctx = cv.getContext("2d");
    const cell = o.cell * d;
    const cols = Math.ceil(w / cell);
    const rows = Math.ceil(h / cell);
    const px = sample(img, cols, rows, o);
    ctx.clearRect(0, 0, w, h);
    if (o.bg) {
      ctx.fillStyle = o.bg;
      ctx.fillRect(0, 0, w, h);
    }
    ctx.fillStyle = o.fg;
    for (let y = 0; y < rows; y++)
      for (let x = 0; x < cols; x++) {
        const i = (y * cols + x) * 4;
        const l = lum(px, i, o.gamma);
        let v = ((o.invert ? l : 1 - l) - o.lo) / (o.hi - o.lo);
        v *= ramp(o, x / (cols - 1), y / (rows - 1));
        if (v <= 0.03) continue;
        if (v > 1) v = 1;
        if (o.mode === "bayer") {
          if (v > (B4[(y & 3) * 4 + (x & 3)] + 0.5) / 16) ctx.fillRect(x * cell, y * cell, cell * 0.8, cell * 0.8);
        } else {
          ctx.beginPath();
          ctx.arc(x * cell + cell / 2, y * cell + cell / 2, v * cell * 0.66, 0, 6.2832);
          ctx.fill();
        }
      }
  };
  draw();
  return onResize(cv, draw);
}

/** ASCII: one character a cell, denser characters for more ink. */
export async function ascii(cv, src, opts = {}) {
  const o = { cell: 11, chars: " .,:;-=+*x#%@", fg: "#DACEC1", invert: true, gamma: 1, lo: 0, hi: 1, fx: 0.5, fy: 0.5, zoom: 1, weight: 500, ...opts };
  const img = await loadImg(src);
  const family = getComputedStyle(document.documentElement).getPropertyValue("--font-mono").trim() || "ui-monospace";
  await document.fonts.load(`${o.weight} 12px ${family}`).catch(() => {});
  const draw = () => {
    const { w, h, d } = size(cv);
    const ctx = cv.getContext("2d");
    const ch = o.cell * d;
    const cw = ch * 0.62;
    const cols = Math.ceil(w / cw);
    const rows = Math.ceil(h / ch);
    const px = sample(img, cols, rows, o);
    ctx.clearRect(0, 0, w, h);
    ctx.font = `${o.weight} ${ch}px ${family}, ui-monospace, monospace`;
    ctx.textBaseline = "top";
    ctx.fillStyle = o.fg;
    const n = o.chars.length - 1;
    for (let y = 0; y < rows; y++)
      for (let x = 0; x < cols; x++) {
        const i = (y * cols + x) * 4;
        const l = lum(px, i, o.gamma);
        let v = ((o.invert ? l : 1 - l) - o.lo) / (o.hi - o.lo);
        v *= ramp(o, x / (cols - 1), y / (rows - 1));
        if (v <= 0.04) continue;
        const c = o.chars[Math.min(n, Math.round(Math.min(1, v) * n))];
        if (c !== " ") ctx.fillText(c, x * cw, y * ch);
      }
  };
  draw();
  return onResize(cv, draw);
}

const rng = (a) => () => ((a = (a + 0x6d2b79f5) | 0), ((Math.imul(a ^ (a >>> 15), 1 | a) ^ (a + Math.imul(a ^ (a >>> 7), 61 | a))) >>> 0) / 4294967296);

/** Glitch: the picture in hard black and white, torn into bands with smeared streaks and scanlines, flickering now and then. */
export async function glitch(cv, src, opts = {}) {
  const o = { invert: true, contrast: 1.5, bright: 1.05, bands: 30, shift: 0.05, smear: 9, scan: 3, fx: 0.5, fy: 0.5, zoom: 1, animate: true, seed: 7, ...opts };
  const img = await loadImg(src);
  let base;
  let dpr = 1;
  const build = () => {
    const { w, h, d } = size(cv);
    dpr = d;
    base = document.createElement("canvas");
    base.width = w;
    base.height = h;
    const b = base.getContext("2d");
    b.filter = `grayscale(1) ${o.invert ? "invert(1) " : ""}contrast(${o.contrast}) brightness(${o.bright})`;
    b.drawImage(img, ...coverRect(img.naturalWidth, img.naturalHeight, w, h, o.fx, o.fy, o.zoom));
  };
  const frame = (seed, amp = 1) => {
    const ctx = cv.getContext("2d");
    const w = cv.width;
    const h = cv.height;
    const r = rng(seed);
    ctx.clearRect(0, 0, w, h);
    let y = 0;
    while (y < h) {
      const bh = Math.max(2, Math.round(r() * r() * (h / o.bands) * 3));
      const dx = r() < 0.2 ? (r() - 0.5) * 2 * o.shift * w * amp : (r() - 0.5) * 0.004 * w;
      ctx.drawImage(base, 0, y, w, bh, dx, y, w, bh);
      if (r() * 100 < o.smear) {
        const sx = Math.round(w * (0.15 + r() * 0.7));
        const len = w * (0.06 + r() * 0.3) * (r() < 0.5 ? -1 : 1);
        ctx.globalAlpha = 0.8;
        ctx.drawImage(base, sx, y, 2, bh, Math.min(sx, sx + len), y, Math.abs(len), bh);
        ctx.globalAlpha = 1;
      }
      y += bh;
    }
    for (let k = 0; k < 26; k++) {
      ctx.fillStyle = r() < 0.5 ? "rgba(255,255,255,.75)" : "rgba(0,0,0,.9)";
      ctx.fillRect(r() * w, r() * h, (2 + r() * 26) * dpr, (1 + r() * 2) * dpr);
    }
    ctx.fillStyle = "rgba(0,0,0,.3)";
    for (let yy = 0; yy < h; yy += o.scan * dpr) ctx.fillRect(0, yy, w, dpr);
  };
  build();
  frame(o.seed);
  const stopResize = onResize(cv, () => (build(), frame(o.seed)));
  let timer;
  let io;
  if (o.animate && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
    let burst = 0;
    let vis = true;
    io = new IntersectionObserver(([e]) => (vis = e.isIntersecting));
    io.observe(cv);
    timer = setInterval(() => {
      if (!vis || document.hidden) return;
      if (burst > 0) {
        burst--;
        frame(o.seed + 1 + Math.floor(Math.random() * 999), 1.6);
        if (!burst) frame(o.seed);
      } else if (Math.random() < 0.07) burst = 2 + Math.floor(Math.random() * 3);
    }, 90);
  }
  return () => {
    stopResize();
    clearInterval(timer);
    io?.disconnect();
  };
}

const RUN = { halftone, ascii, glitch };

/** Starts every effect canvas under `root` once it comes within a screen of view; returns a function that stops them all. */
export function runFx(root) {
  const disposers = [];
  let alive = true;
  const io = new IntersectionObserver(
    (entries) =>
      entries.forEach((e) => {
        if (!e.isIntersecting) return;
        io.unobserve(e.target);
        const cv = e.target;
        RUN[cv.dataset.fx]?.(cv, cv.dataset.src, cv.dataset.o ? JSON.parse(cv.dataset.o) : {})
          .then((dispose) => (alive ? disposers.push(dispose) : dispose()))
          .catch(() => {});
      }),
    { rootMargin: "60% 0px" },
  );
  root.querySelectorAll("canvas[data-fx]").forEach((cv) => io.observe(cv));
  return () => {
    alive = false;
    io.disconnect();
    disposers.forEach((d) => d());
  };
}
