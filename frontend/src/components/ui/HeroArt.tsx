import { cn } from "./cn";

/** The owner's engravings and sky painting (landing-page/ASSETS.md), as halftone in public/art: `<name>.webp` for the light theme, `<name>-dark.webp` for the dark one. */
export type Art = "eye" | "athena" | "beam" | "harbor" | "helmet" | "library" | "pyramid" | "temple" | "hall" | "rider" | "pool";

/**
 * A page hero's picture: an engraving in halftone dots fading in from the right, ink dots on the light theme
 * and pale dots (sized by the picture's light, so it reads the right way round) on the dark one. Put it first
 * inside a `relative overflow-hidden` hero; the hero's other children sit above it (globals.css).
 */
export function HeroArt({ art, position, className }: { art: Art; position?: string; className?: string }) {
  return (
    <div aria-hidden className={cn("hero-art", className)} style={position ? ({ "--art-pos": position } as React.CSSProperties) : undefined}>
      {/* eslint-disable-next-line @next/next/no-img-element -- a decorative background, already sized for the app */}
      <img className="art-light" src={`/art/${art}.webp`} alt="" decoding="async" />
      {/* eslint-disable-next-line @next/next/no-img-element -- the same picture for the dark theme */}
      <img className="art-dark" src={`/art/${art}-dark.webp`} alt="" decoding="async" />
    </div>
  );
}
