import { ImageResponse } from "next/og";
import { trendCard, trendName } from "@/features/share/data";
import { C, DISPLAY, Frame, ogFonts, Pill, signedPct, softOf, Spark, titleSize, toneOf } from "@/features/share/og";
import { assetClassLabel } from "@/lib/format";

/**
 * The square image a trend's Blink shows (Blink clients draw the action's icon square): the trend, its
 * attention index, the last day's line and its change. It sits under the action's live title, so it is
 * drawn from fresh data and cached for a minute at most, never served stale.
 */
export const dynamic = "force-dynamic";
const SIZE = { width: 1080, height: 1080 } as const;
const CACHE = { "cache-control": "public, max-age=60, s-maxage=60" };

export async function GET(_req: Request, { params }: { params: Promise<{ identifier: string }> }) {
  const identifier = decodeURIComponent((await params).identifier);
  const t = await trendCard(identifier, true);
  if (!t) {
    return new ImageResponse(
      (
        <Frame eyebrow="Attention index">
          <div style={{ display: "flex", flexDirection: "column", marginTop: 96 }}>
            <div style={{ display: "flex", fontFamily: DISPLAY, fontSize: 92, lineHeight: 1.05 }}>Not trending yet</div>
            <div style={{ display: "flex", marginTop: 26, fontSize: 32, color: C.text2 }}>{identifier.slice(0, 48)}</div>
          </div>
        </Frame>
      ),
      { ...SIZE, fonts: ogFonts, headers: CACHE },
    );
  }
  const name = trendName(t);
  const spark = t.spark && t.spark.length > 1 ? t.spark : [t.index, t.index];
  const status = t.status === "retired" ? "Retired" : t.status === "cooling" ? "Cooling" : "Live";
  return new ImageResponse(
    (
      <Frame eyebrow={<>{assetClassLabel(t.assetClass)} · attention</>} footer="Trade it on Solana devnet">
        <div style={{ display: "flex", flexDirection: "column", marginTop: 64 }}>
          <div style={{ display: "flex", fontFamily: DISPLAY, fontSize: titleSize(name, 92), lineHeight: 1.04, maxWidth: 940, letterSpacing: "-0.01em" }}>{name}</div>
        </div>
        <div style={{ display: "flex", flexDirection: "column", flex: 1, justifyContent: "flex-end", paddingBottom: 40 }}>
          <div style={{ display: "flex", marginBottom: 36 }}>
            <Spark values={spark} width={952} height={300} strokeWidth={6} />
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 14, fontSize: 26, color: C.text3, letterSpacing: "0.08em", textTransform: "uppercase" }}>
            <div style={{ display: "flex", width: 14, height: 14, borderRadius: 14, background: t.status === "active" ? C.up : t.status === "cooling" ? C.warn : C.text3 }} />
            {status} · index 0 to 100
          </div>
          <div style={{ display: "flex", alignItems: "flex-end", gap: 26, marginTop: 8 }}>
            <div style={{ display: "flex", fontFamily: DISPLAY, fontSize: 220, lineHeight: 0.9, letterSpacing: "-0.02em" }}>{t.index.toFixed(1)}</div>
            <div style={{ display: "flex", marginBottom: 22 }}>
              <Pill color={toneOf(t.change24h)} background={softOf(t.change24h)} size={30}>
                {signedPct(t.change24h)} 24h
              </Pill>
            </div>
          </div>
        </div>
      </Frame>
    ),
    { ...SIZE, fonts: ogFonts, headers: CACHE },
  );
}
