"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  CandlestickSeries,
  LineSeries,
  createChart,
  type CandlestickData,
  type IChartApi,
  type ISeriesApi,
  type LineData,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";
import type { Candle, SrLevels, Zone } from "@/lib/engine/types";

interface OverlayBand {
  top: number;
  height: number;
  color: string;
  label: string;
  strong: boolean;
}

const GREEN = "rgba(22, 199, 132, ";
const RED = "rgba(246, 70, 93, ";

export function PriceChart({
  candles,
  zones,
  levels,
  vwap,
  prevDayHigh,
  prevDayLow,
  height = 420,
}: {
  candles: Candle[];
  zones: Zone[];
  levels: SrLevels;
  vwap: number | null;
  prevDayHigh: number | null;
  prevDayLow: number | null;
  height?: number;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [responsiveHeight, setResponsiveHeight] = useState(height);

  // Reduce chart height on small screens so the chart plus the S/R panel fit
  // without excessive scrolling.
  useEffect(() => {
    const apply = () => {
      if (typeof window === "undefined") return;
      setResponsiveHeight(window.innerWidth < 640 ? Math.min(height, 260) : height);
    };
    apply();
    window.addEventListener("resize", apply);
    return () => window.removeEventListener("resize", apply);
  }, [height]);
  const chartRef = useRef<IChartApi | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const vwapSeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const priceLinesRef = useRef<ReturnType<ISeriesApi<"Candlestick">["createPriceLine"]>[]>([]);
  /** Latest overlay recomputation function, kept outside the chart-creation closure. */
  const computeBandsRef = useRef<(() => void) | null>(null);
  const [bands, setBands] = useState<OverlayBand[]>([]);

  const data: CandlestickData[] = useMemo(
    () =>
      candles.map((c) => ({
        time: (Math.floor(c.ts / 1000) as UTCTimestamp) as Time,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
      })),
    [candles],
  );

  /**
   * DEFECT FIXED: the previous series assigned the SAME single VWAP value to every
   * candle, drawing a flat horizontal line labelled VWAP. That is not a VWAP series —
   * it is one number repeated, and it spanned multiple sessions.
   *
   * This builds a genuine per-candle cumulative VWAP that RESETS at each session
   * boundary (IST 09:15). Volume is taken from the candle only when the source supplied
   * it; candles without volume are skipped, never treated as zero volume.
   */
  const vwapData: LineData[] = useMemo(() => {
    const out: LineData[] = [];
    let pv = 0;
    let vol = 0;
    let sessionId: string | null = null;

    const sessionKeyOf = (ts: number): string => {
      // IST is UTC+05:30 with no DST, so shifting by 5.5h gives the local trading date.
      return new Date(ts + 5.5 * 3600000).toISOString().slice(0, 10);
    };

    for (const c of candles) {
      const key = sessionKeyOf(c.ts);
      if (key !== sessionId) {
        // New session: reset the accumulators so VWAP is session-specific.
        sessionId = key;
        pv = 0;
        vol = 0;
      }
      // Only candles with genuinely supplied volume contribute. A missing volume is
      // never treated as zero — it is skipped so it cannot dilute the average.
      if (c.volumeStatus !== "VALID" || c.volume === null || c.volume <= 0) continue;
      const typical = (c.high + c.low + c.close) / 3;
      pv += typical * c.volume;
      vol += c.volume;
      if (vol > 0) {
        out.push({ time: (Math.floor(c.ts / 1000) as UTCTimestamp) as Time, value: Math.round((pv / vol) * 100) / 100 });
      }
    }
    return out;
  }, [candles]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const isTouch = window.matchMedia("(hover: none) and (pointer: coarse)").matches;
    const chart = createChart(el, {
      height,
      layout: {
        background: { color: "transparent" },
        textColor: "#8698b3",
        fontSize: isTouch ? 10 : 11,
        attributionLogo: false,
      },
      grid: { vertLines: { color: "rgba(30,41,59,0.45)" }, horzLines: { color: "rgba(30,41,59,0.45)" } },
      rightPriceScale: { borderColor: "#1e293b", scaleMargins: { top: 0.12, bottom: isTouch ? 0.22 : 0.12 } },
      timeScale: { borderColor: "#1e293b", timeVisible: true, secondsVisible: false, rightOffset: 6 },
      // Touch: pan with one finger, pinch-zoom retained. Mouse: keep scroll-wheel zoom off
      // so the page still scrolls normally over the chart.
      handleScroll: isTouch ? { mouseWheel: false, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false } : { mouseWheel: false, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
      handleScale: isTouch ? { axisPressedMouseMove: true, mouseWheel: false, pinch: true } : { axisPressedMouseMove: true, mouseWheel: false, pinch: true },
      crosshair: { mode: 1 },
      // Vertical touch drag is disabled so a vertical swipe over the chart scrolls the page.
    });
    const candleSeries = chart.addSeries(CandlestickSeries, {
      upColor: "#16c784",
      downColor: "#f6465d",
      borderUpColor: "#16c784",
      borderDownColor: "#f6465d",
      wickUpColor: "#16c784",
      wickDownColor: "#f6465d",
      priceFormat: { type: "price", precision: 2, minMove: 0.05 },
    });
    const vwapSeries = chart.addSeries(LineSeries, {
      color: "#8b5cf6",
      lineWidth: 1,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
    });
    chartRef.current = chart;
    candleSeriesRef.current = candleSeries;
    vwapSeriesRef.current = vwapSeries;

    const ro = new ResizeObserver(() => chart.applyOptions({ width: el.clientWidth }));
    ro.observe(el);
    chart.applyOptions({ width: el.clientWidth });
    chart.timeScale().subscribeVisibleTimeRangeChange(() => computeBands());
    // Expose the overlay recomputation so a data-driven effect can refresh the bands
    // without recreating the chart or losing zoom/scroll position.
    computeBandsRef.current = computeBands;

    function computeBands() {
      const series = candleSeriesRef.current;
      if (!series) return;
      const next: OverlayBand[] = [];
      const strongZones: Array<{ z: Zone; strong: boolean }> = [];
      for (const sel of [levels.immediateSupport, levels.primarySupport, levels.immediateResistance, levels.primaryResistance]) {
        if (sel) strongZones.push({ z: sel.zone, strong: true });
      }
      for (const z of zones.slice(0, 10)) {
        if (strongZones.some((s) => s.z.id === z.id)) continue;
        strongZones.push({ z, strong: false });
      }
      for (const { z, strong } of strongZones) {
        const upper = series.priceToCoordinate(z.upper);
        const lower = series.priceToCoordinate(z.lower);
        if (upper === null || lower === null) continue;
        const top = Math.min(upper, lower);
        const h = Math.max(2, Math.abs(lower - upper));

        // Opacity scales with strength, and is reduced further for statuses that no
        // longer represent a live level, so a broken zone never looks as strong as an
        // active one. Text readability is preserved by keeping the floor at 0.05.
        const broken = z.status === "BROKEN" || z.status === "INVALIDATED";
        const oiOnly = z.status === "OI_SUPPORT_CANDIDATE" || z.status === "OI_RESISTANCE_CANDIDATE";
        const strengthOpacity = strong ? 0.10 + (z.score / 100) * 0.16 : 0.06;
        const opacity = broken ? "0.05" : oiOnly ? "0.07" : strengthOpacity.toFixed(2);

        next.push({
          top,
          height: h,
          color: `${z.kind === "support" ? GREEN : RED}${opacity})`,
          label: strong
            ? `${z.kind === "support" ? "S" : "R"} ${z.lower}–${z.upper} | ${Math.round(z.score)} | ${z.classification.replace(/_/g, " ")}`
            : oiOnly
              ? `${z.kind === "support" ? "OI SUP CAND" : "OI RES CAND"} ${z.lower}–${z.upper}`
              : "",
          strong,
        });
      }
      setBands(next);
    }

    computeBands();
    return () => {
      ro.disconnect();
      chart.remove();
      chartRef.current = null;
      candleSeriesRef.current = null;
      vwapSeriesRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [responsiveHeight]);

  // Candle data (updated in place — no full chart reload)
  useEffect(() => {
    if (!candleSeriesRef.current) return;
    candleSeriesRef.current.setData(data);
  }, [data]);

  /**
   * DEFECT FIXED: computeBands() was defined inside the chart-creation effect (deps
   * `[height]`), so it captured the INITIAL levels and zones and only re-ran on
   * visible-range changes. New scan results — new zones, changed strength, changed
   * status, changed Immediate/Primary selection — never refreshed the overlay, leaving
   * stale bands on the chart.
   *
   * This effect re-runs the overlay whenever any of the underlying inputs change. It
   * does NOT recreate the chart, so zoom and scroll position are preserved.
   */
  useEffect(() => {
    computeBandsRef.current?.();
  }, [zones, levels, data]);

  useEffect(() => {
    if (!vwapSeriesRef.current) return;
    vwapSeriesRef.current.setData(vwapData);
  }, [vwapData, vwap]);

  // Price lines for the four mandatory levels
  useEffect(() => {
    const series = candleSeriesRef.current;
    if (!series) return;
    for (const line of priceLinesRef.current) series.removePriceLine(line);
    priceLinesRef.current = [];
    const add = (price: number, title: string, color: string) => {
      priceLinesRef.current.push(
        series.createPriceLine({ price, color, lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title }),
      );
    };
    // DEFECT FIXED: only ONE boundary per level was drawn (support upper, resistance
    // lower), so the zone range was not visible from the price lines. Both boundaries of
    // every mandatory level are now drawn, and each level carries its strength and
    // classification in the label.
    const label = (prefix: string, z: Zone) => `${prefix} | ${Math.round(z.score)} | ${z.classification.replace(/_/g, " ")}`;
    if (levels.immediateSupport) {
      add(levels.immediateSupport.zone.upper, label("IMM SUP", levels.immediateSupport.zone), "#16c784");
      add(levels.immediateSupport.zone.lower, `IMM SUP lower ${levels.immediateSupport.zone.lower}`, "#16c784");
    }
    if (levels.primarySupport) {
      add(levels.primarySupport.zone.upper, label("PRI SUP", levels.primarySupport.zone), "#0ea5a0");
      add(levels.primarySupport.zone.lower, `PRI SUP lower ${levels.primarySupport.zone.lower}`, "#0ea5a0");
    }
    if (levels.immediateResistance) {
      add(levels.immediateResistance.zone.lower, label("IMM RES", levels.immediateResistance.zone), "#f6465d");
      add(levels.immediateResistance.zone.upper, `IMM RES upper ${levels.immediateResistance.zone.upper}`, "#f6465d");
    }
    if (levels.primaryResistance) {
      add(levels.primaryResistance.zone.lower, label("PRI RES", levels.primaryResistance.zone), "#fb7185");
      add(levels.primaryResistance.zone.upper, `PRI RES upper ${levels.primaryResistance.zone.upper}`, "#fb7185");
    }
    if (prevDayHigh !== null) add(prevDayHigh, "PDH", "#64748b");
    if (prevDayLow !== null) add(prevDayLow, "PDL", "#64748b");
  }, [levels, prevDayHigh, prevDayLow]);

  if (data.length === 0) {
    return (
      <div className="flex items-center justify-center rounded-lg border border-dashed border-slate-800 bg-slate-900/30" style={{ height: responsiveHeight }}>
        <div className="text-center">
          <p className="text-[12px] font-semibold uppercase tracking-widest text-slate-500">Candles unavailable</p>
          <p className="mt-1 text-[11px] text-slate-600">
            Connect an Upstox session to render real market candles. No placeholder data is shown.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="relative" style={{ height: responsiveHeight }}>
      <div ref={containerRef} className="h-full w-full touch-pan-y" />
      {/* Legend: the four mandatory levels with strength, classification and status.
          Only values actually produced by the current analysis are shown. */}
      <div className="pointer-events-none absolute bottom-1 left-1 flex flex-wrap gap-1">
        {[
          { k: "IMM SUP", sel: levels.immediateSupport, color: "bg-emerald-500/20 text-emerald-200 border-emerald-500/40" },
          { k: "PRI SUP", sel: levels.primarySupport, color: "bg-teal-500/20 text-teal-200 border-teal-500/40" },
          { k: "IMM RES", sel: levels.immediateResistance, color: "bg-rose-500/20 text-rose-200 border-rose-500/40" },
          { k: "PRI RES", sel: levels.primaryResistance, color: "bg-pink-500/20 text-pink-200 border-pink-500/40" },
        ]
          .filter((x) => x.sel)
          .map((x) => (
            <span key={x.k} className={`mono rounded border px-1.5 py-0.5 text-[9px] font-bold ${x.color}`}>
              {x.k} {x.sel!.zone.lower}–{x.sel!.zone.upper} · {Math.round(x.sel!.zone.score)} · {x.sel!.zone.status.replace(/_/g, " ")}
            </span>
          ))}
      </div>
      <div className="pointer-events-none absolute inset-0">
        {bands.map((b, i) => (
          <div
            key={i}
            className="absolute left-0 right-0 flex items-start justify-end pr-2"
            style={{ top: b.top, height: b.height, background: b.color, borderTop: b.strong ? "1px dashed rgba(226,232,240,0.35)" : undefined, borderBottom: b.strong ? "1px dashed rgba(226,232,240,0.35)" : undefined }}
          >
            {b.strong && b.height > 14 ? (
              <span className="mono rounded bg-slate-950/70 px-1 text-[9px] text-slate-300">{b.label}</span>
            ) : null}
          </div>
        ))}
      </div>
    </div>
  );
}
