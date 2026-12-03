"use client";
import { ColorType, createChart, type IChartApi, type ISeriesApi, LineSeries, LineStyle, type Time, TickMarkType } from "lightweight-charts";
import { useEffect, useRef } from "react";
import { pct } from "@/lib/format";
import type { SeriesPoint } from "./Chart";

const css = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const local = (time: Time) => new Date((time as number) * 1000);
const clock = (d: Date) => d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
function tickMark(time: Time, type: TickMarkType): string {
  const d = local(time);
  if (type === TickMarkType.Year) return String(d.getFullYear());
  if (type === TickMarkType.Month) return d.toLocaleDateString(undefined, { month: "short" });
  if (type === TickMarkType.DayOfMonth) return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  return clock(d);
}
const crosshairTime = (time: Time) => `${local(time).toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${clock(local(time))}`;

/** Sorted, one point per second, as the library requires. */
const rows = (points: readonly SeriesPoint[]) => {
  const out: Array<{ time: Time; value: number }> = [];
  for (const p of [...points].sort((a, b) => a.t - b.t)) {
    if (out.length && (out[out.length - 1]!.time as number) === p.t) out[out.length - 1] = { time: p.t as Time, value: p.v };
    else out.push({ time: p.t as Time, value: p.v });
  }
  return out;
};

/**
 * Two series on one percent axis: the attention index (the brand color) and a price (neutral),
 * each as percent change from the start of the window, with a dotted zero line.
 */
export function CompareChart({ first, second, height = 180, label }: { first: readonly SeriesPoint[]; second: readonly SeriesPoint[]; height?: number; label: string }) {
  const el = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<[ISeriesApi<"Line">, ISeriesApi<"Line">] | null>(null);
  const initialHeight = useRef(height);

  useEffect(() => {
    const host = el.current;
    if (!host) return;
    const chart = createChart(host, {
      height: initialHeight.current,
      layout: { background: { type: ColorType.Solid, color: "transparent" }, fontFamily: getComputedStyle(document.body).fontFamily, attributionLogo: false },
      grid: { vertLines: { visible: false } },
      rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.14, bottom: 0.1 }, entireTextOnly: true },
      timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false, tickMarkFormatter: tickMark, allowBoldLabels: false },
      handleScroll: false,
      handleScale: false,
      localization: { timeFormatter: crosshairTime, priceFormatter: (v: number) => pct(v, 1) },
    });
    const options = { lineWidth: 2 as const, priceLineVisible: false, lastValueVisible: false, crosshairMarkerRadius: 3 };
    const a = chart.addSeries(LineSeries, options);
    const b = chart.addSeries(LineSeries, options);
    const zero = a.createPriceLine({ price: 0, lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: false, color: "transparent" });
    chartRef.current = chart;
    seriesRef.current = [a, b];
    const paint = () => {
      const strong = css("--line-strong");
      chart.applyOptions({
        layout: { textColor: css("--text-3") },
        grid: { horzLines: { color: css("--line") } },
        crosshair: { vertLine: { color: strong, labelBackgroundColor: css("--surface-3") }, horzLine: { color: strong, labelBackgroundColor: css("--surface-3") } },
      });
      a.applyOptions({ color: css("--primary") });
      b.applyOptions({ color: css("--text-2") });
      zero.applyOptions({ color: css("--text-3") });
    };
    paint();
    const resize = new ResizeObserver(() => chart.applyOptions({ width: host.clientWidth }));
    resize.observe(host);
    const theme = new MutationObserver(paint);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    const media = window.matchMedia("(prefers-color-scheme: light)");
    media.addEventListener("change", paint);
    return () => {
      resize.disconnect();
      theme.disconnect();
      media.removeEventListener("change", paint);
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
    };
  }, []);

  useEffect(() => {
    chartRef.current?.applyOptions({ height });
  }, [height]);

  useEffect(() => {
    const s = seriesRef.current;
    if (!s) return;
    s[0].setData(rows(first));
    s[1].setData(rows(second));
    chartRef.current?.timeScale().fitContent();
  }, [first, second]);

  return <div ref={el} role="img" aria-label={label} className="w-full" style={{ height }} />;
}
