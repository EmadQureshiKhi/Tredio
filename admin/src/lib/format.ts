import { useEffect, useState } from "react";

/** A Solana address (or any long key) for tight spaces, cut in the middle. */
export function shortAddress(account: string): string {
  return account.length > 16 ? `${account.slice(0, 4)}…${account.slice(-4)}` : account;
}

/** SOL with sensible precision: "12.3 SOL", "0.482 SOL". */
export function formatSol(sol: number | null): string {
  if (sol === null || !Number.isFinite(sol)) return "?";
  return `${sol.toLocaleString("en-US", { maximumFractionDigits: sol >= 100 ? 0 : sol >= 10 ? 2 : 3 })} SOL`;
}

const numberFormat = new Intl.NumberFormat("en-US");
export const formatNumber = (n: number) => numberFormat.format(n);

/** "1 signup", "2,400 signups": a count with its noun. */
export const plural = (n: number, one: string, many = `${one}s`) => `${formatNumber(n)} ${n === 1 ? one : many}`;

/** "just now", "42s ago", "5m ago", "3h ago", "2d ago"; future times read "in 5m". */
export function formatAge(timeMs: number, nowMs: number): string {
  const diff = Math.round((nowMs - timeMs) / 1000);
  const abs = Math.abs(diff);
  if (abs < 5) return "just now";
  const unit = abs < 60 ? `${abs}s` : abs < 3600 ? `${Math.floor(abs / 60)}m` : abs < 86_400 ? `${Math.floor(abs / 3600)}h` : `${Math.floor(abs / 86_400)}d`;
  return diff >= 0 ? `${unit} ago` : `in ${unit}`;
}

const dateFormat = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
export const formatDate = (timeMs: number) => dateFormat.format(timeMs);

/** 850 -> "850 ms", 4200 -> "4.2 s", 125000 -> "2m 5s". */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const s = Math.round(ms / 1000);
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/** The value a moment after it stops changing, so a search box does not ask the backend on each keystroke. */
export function useDebounced<T>(value: T, ms = 250): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return debounced;
}

/** The current time, refreshed every `intervalMs`, for relative timestamps. */
export function useNow(intervalMs = 10_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

/** Only http(s) links are rendered; anything else from a source reference is shown as text. */
export function safeHttpUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

export function wikipediaUrl(article: string): string {
  return `https://en.wikipedia.org/wiki/${encodeURIComponent(article.replace(/ /g, "_"))}`;
}
