import React from "react";
import Link from "next/link";
import { CONTACT_EMAIL, LEGAL_LINKS, NAV_ITEMS, X_HANDLE, X_URL } from "@/config/links";
import { LOCKUP_T, LOCKUP_VIEWBOX, LOCKUP_WORD } from "@/components/brand/Logo";

export default function MobileFooter() {
  return (
    <footer className="bg-[#1E1E1E] text-white px-6 pt-14 pb-10">
      <div className="mb-12">
        <p className="font-third text-[clamp(36px,10vw,56px)] leading-[1.08] tracking-[-0.01em] mb-6">
          Trade the World&apos;s
          <br />
          Attention
        </p>
        <div className="space-y-1 text-[15px] text-gray-300">
          <p>Attention markets on Solana</p>
          <p>Settled in USDC</p>
        </div>
        <a
          href={`mailto:${CONTACT_EMAIL}`}
          className="mt-4 inline-block text-[15px] text-white underline decoration-white/30 underline-offset-4"
        >
          {CONTACT_EMAIL}
        </a>
        <a href={X_URL} target="_blank" rel="noopener noreferrer" className="mt-2 flex w-fit items-center gap-2 text-[15px] text-white underline decoration-white/30 underline-offset-4">
          <svg viewBox="0 0 24 24" aria-hidden className="size-[0.9em] fill-current"><path d="M18.9 1.2h3.7l-8 9.1 9.4 12.5h-7.4l-5.8-7.6-6.6 7.6H.5l8.6-9.8L0 1.2h7.6l5.2 6.9 6.1-6.9Zm-1.3 19.4h2L6.5 3.3H4.3l13.3 17.3Z" /></svg>
          {X_HANDLE}
        </a>
      </div>

      <div className="mb-12">
        <h2 className="text-[12px] font-semibold uppercase tracking-[0.18em] text-white/60 mb-4">Explore</h2>
        <nav aria-label="Explore" className="font-display">
          {NAV_ITEMS.map((item) =>
            item.scrollTo ? (
              // Opens the home page section from any page; on the home page it just scrolls.
              <Link key={item.title} href={`/${item.scrollTo}`} className="block py-1 text-[clamp(24px,7vw,36px)] leading-[1.25]">
                {item.title}
              </Link>
            ) : (
              <a
                key={item.title}
                href={item.href}
                target="_blank"
                rel="noopener noreferrer"
                className="block py-1 text-[clamp(24px,7vw,36px)] leading-[1.25]"
              >
                {item.title}
              </a>
            ),
          )}
        </nav>
      </div>

      <nav aria-label="Legal" className="flex flex-col gap-2 border-t border-white/10 pt-8 text-[12px] font-semibold uppercase tracking-[0.12em]">
        {LEGAL_LINKS.map((item) => (
          <Link key={item.href} href={item.href} className="block w-fit py-1.5 text-white/80 hover:text-white">
            {item.title}
          </Link>
        ))}
      </nav>

      <div className="mt-12 flex flex-col items-center gap-6">
        <svg viewBox={LOCKUP_VIEWBOX} className="h-auto w-[clamp(200px,62vw,320px)] text-white" aria-hidden="true">
          <path d={LOCKUP_T} fill="#9C93E8" />
          <path d={LOCKUP_WORD} fill="currentColor" />
        </svg>
        <p className="text-[12px] uppercase tracking-[0.12em] text-white/60">&copy; 2026 Tredio</p>
      </div>
    </footer>
  );
}
