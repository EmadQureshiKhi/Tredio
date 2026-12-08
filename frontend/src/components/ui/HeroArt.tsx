"use client";
import { useEffect, useRef } from "react";
import { cn } from "./cn";

/** The owner's engravings and sky painting (landing-page/ASSETS.md), resized for the app in public/art. */
export type Art = "eye" | "athena" | "beam" | "harbor" | "helmet" | "library" | "pyramid" | "temple" | "hall" | "rider";

/**
 * A page hero's picture: an engraving in grey halftone dots fading in from the right, under a soft sky light
 * that follows the pointer across the hero. Put it first inside a `relative overflow-hidden` hero; the
 * hero's other children sit above it (globals.css).
 */
export function HeroArt({ art, position, className }: { art: Art; position?: string; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    const host = el?.parentElement;
    if (!el || !host || window.matchMedia("(pointer: coarse)").matches) return;
    let frame = 0;
    const move = (e: PointerEvent) => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const r = el.getBoundingClientRect();
        el.style.setProperty("--mx", `${Math.round(((e.clientX - r.left) / r.width) * 100)}%`);
        el.style.setProperty("--my", `${Math.round(((e.clientY - r.top) / r.height) * 100)}%`);
      });
    };
    const leave = () => {
      el.style.removeProperty("--mx");
      el.style.removeProperty("--my");
    };
    host.addEventListener("pointermove", move);
    host.addEventListener("pointerleave", leave);
    return () => {
      cancelAnimationFrame(frame);
      host.removeEventListener("pointermove", move);
      host.removeEventListener("pointerleave", leave);
    };
  }, []);
  return (
    <div ref={ref} aria-hidden className={cn("hero-art", className)} style={position ? ({ "--art-pos": position } as React.CSSProperties) : undefined}>
      {/* eslint-disable-next-line @next/next/no-img-element -- a decorative background, already sized for the app */}
      <img src={`/art/${art}.webp`} alt="" decoding="async" />
      <span className="hero-art-light" />
    </div>
  );
}
