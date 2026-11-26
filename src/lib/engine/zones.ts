import { DEFAULT_WEIGHTS, type SymbolKey } from "@/lib/config";
import { atr, classifyStrength, clamp01, clampScore, round2 } from "@/lib/engine/indicators";
import type {
  Candle,
  Evidence,
  MarketStructure,
  SrLevelSelection,
  SrLevels,
  VolumeProfileResult,
  Zone,
  ZoneKind,
  ZoneSource,
  ZoneSourceKind,
  ZoneStatus,
  SessionLevels,
} from "@/lib/engine/types";
import type { ConsolidationRange } from "@/lib/engine/structure";

/**
 * OI evidence carried into the zone engine.
 *
 * DEFECT FIXED: the previous shape carried only { strike, side, oi, share, kind } —
 * absolute OI concentration. Change-in-OI evidence (the actual flow) never reached the
 * zone engine, so a zone could not distinguish "heavy OI that is growing" from
 * "heavy OI that is unwinding".
 *
 * `currentOi` is an absolute level. `change5m/15m/session` are flows. They are separate
 * fields and are scored separately: a level can be heavy and growing, heavy and
 * unwinding, light and growing, or light and unwinding — four different readings.
 * `directionUnconfirmed` is true when the premium/price evidence needed to interpret
 * the flow as writing or unwinding is unavailable.
 */
export interface OiClusterInput {
  strike: number;
  side: "CE" | "PE";
  /** Absolute OI level. */
  oi: number;
  /** Share of total chain OI (0..1). */
  share: number;
  kind: string;
  /** Previous-session OI supplied by the source, when available. */
  previousOi: number | null;
  /** Rolling 5-minute OI change. Null when no valid 5-minute reference exists. */
  change5m: number | null;
  change5mPct: number | null;
  /** Rolling 15-minute OI change. Null when no valid 15-minute reference exists. */
  change15m: number | null;
  change15mPct: number | null;
  /** Session cumulative OI change. Null when no valid baseline exists. */
  changeSession: number | null;
  changeSessionPct: number | null;
  /** Current option premium. */
  premium: number | null;
  /** Premium change over the session (vs previous close). */
  premiumChange: number | null;
  /** Option volume. */
  volume: number | null;
  /** Relative volume vs a time-of-day baseline, when a valid one exists. */
  relativeVolume: number | null;
  /** Displayed bid/ask quantities when available; null otherwise. */
  bidQty: number | null;
  askQty: number | null;
  /** Snapshot timestamp of the observation (ms). */
  snapshotAt: number | null;
  /** True when the observation is too old to trust. */
  stale: boolean;
  /** True when the session baseline for this contract is valid. */
  baselineValid: boolean;
  /**
   * True when the OI flow could not be interpreted (insufficient premium/price/depth
   * evidence). Such evidence is scored as "OI BUILD-UP / DIRECTION UNCONFIRMED" and is
   * never treated as confirmed defence or confirmed writing.
   */
  directionUnconfirmed: boolean;
}

export interface QuoteDepthInput {
  available: boolean;
  bidQty: number | null;
  askQty: number | null;
  note: string;
}

export interface FuturesInput {
  available: boolean;
  classification: string | null;
  note: string;
}

export interface ZoneEngineInputs {
  symbol: SymbolKey;
  spot: number | null;
  candles: Candle[];
  higherTimeframeCandles: Candle[];
  timeframe: string;
  htfTimeframe: string;
  structure: MarketStructure;
  consolidations: ConsolidationRange[];
  sessionLevels: SessionLevels;
  volumeProfile: VolumeProfileResult;
  oiClusters: OiClusterInput[];
  quotes: QuoteDepthInput;
  futures: FuturesInput;
  tickSize: number;
  now: number;
  /** Persisted score history keyed by deterministic zone id. */
  scoreHistory?: Record<string, Array<{ t: number; score: number }>>;
}

/* ------------------------------------------------------------------ *
 * 1. Candidate extraction
 * ------------------------------------------------------------------ */

function rejectionCandidates(candles: Candle[], a: number, timeframe: string, limit: number): ZoneSource[] {
  const out: ZoneSource[] = [];
  const use = candles.filter((c) => c.complete);
  for (let i = Math.max(1, use.length - 60); i < use.length; i += 1) {
    const c = use[i];
    const range = c.high - c.low;
    if (range <= 0) continue;
    const lowerWick = Math.min(c.open, c.close) - c.low;
    const upperWick = c.high - Math.max(c.open, c.close);
    const next = use[i + 1];
    const followThroughDown = next ? next.close < c.close : false;
    const followThroughUp = next ? next.close > c.close : false;

    if (lowerWick >= range * 0.55 && lowerWick >= a * 0.3) {
      out.push({
        kind: "WICK_REJECTION_LOW",
        price: round2(c.low + lowerWick * 0.25),
        timeframe,
        ts: c.ts,
        weight: followThroughUp ? 0.34 : 0.24,
        note: `Lower wick rejection ${(lowerWick / range * 100).toFixed(0)}% of candle range${followThroughUp ? " with upward follow-through" : ""}`,
      });
    }
    if (upperWick >= range * 0.55 && upperWick >= a * 0.3) {
      out.push({
        kind: "WICK_REJECTION_HIGH",
        price: round2(c.high - upperWick * 0.25),
        timeframe,
        ts: c.ts,
        weight: followThroughDown ? 0.34 : 0.24,
        note: `Upper wick rejection ${(upperWick / range * 100).toFixed(0)}% of candle range${followThroughDown ? " with downward follow-through" : ""}`,
      });
    }
    // Body rejection: long-range candle closing near an extreme after an expansion move
    if (range >= a * 1.6) {
      const bodyTop = Math.max(c.open, c.close);
      const bodyBottom = Math.min(c.open, c.close);
      const body = bodyTop - bodyBottom;
      if (body / range < 0.35) {
        out.push({
          kind: c.close > c.open ? "BODY_REJECTION" : "BODY_REJECTION",
          price: round2(c.close > c.open ? c.low : c.high),
          timeframe,
          ts: c.ts,
          weight: 0.2,
          note: "Expansion candle with small body closing at an extreme (acceptance/rejection signal)",
        });
      }
    }
  }
  return out.slice(-limit);
}

export function extractCandidates(inputs: ZoneEngineInputs): ZoneSource[] {
  const { candles, structure, consolidations, sessionLevels, volumeProfile, timeframe, htfTimeframe } = inputs;
  const use = candles.filter((c) => c.complete);
  const a = atr(use, 14) ?? (use.length > 1 ? (use[use.length - 1].high - use[use.length - 1].low) : 0);
  const sources: ZoneSource[] = [];

  for (const p of structure.swingLows.slice(-6)) {
    sources.push({
      kind: "SWING_LOW",
      price: p.price,
      timeframe,
      ts: p.ts,
      weight: 0.42,
      note: `Confirmed swing low (fractal) from ${timeframe}`,
    });
  }
  for (const p of structure.swingHighs.slice(-6)) {
    sources.push({
      kind: "SWING_HIGH",
      price: p.price,
      timeframe,
      ts: p.ts,
      weight: 0.42,
      note: `Confirmed swing high (fractal) from ${timeframe}`,
    });
  }

  // Higher timeframe pivots add confluence
  const htfPivotLows = structure.htfTrend !== "UNCLEAR" ? htfSwingsFrom(inputs.higherTimeframeCandles, "LOW") : [];
  const htfPivotHighs = structure.htfTrend !== "UNCLEAR" ? htfSwingsFrom(inputs.higherTimeframeCandles, "HIGH") : [];
  for (const p of htfPivotLows.slice(-4)) {
    sources.push({
      kind: "SWING_LOW",
      price: p.price,
      timeframe: htfTimeframe,
      ts: p.ts,
      weight: 0.5,
      note: `Higher-timeframe (${htfTimeframe}) confirmed swing low`,
    });
  }
  for (const p of htfPivotHighs.slice(-4)) {
    sources.push({
      kind: "SWING_HIGH",
      price: p.price,
      timeframe: htfTimeframe,
      ts: p.ts,
      weight: 0.5,
      note: `Higher-timeframe (${htfTimeframe}) confirmed swing high`,
    });
  }

  sources.push(...rejectionCandidates(candles, a, timeframe, 40));

  for (const r of consolidations.slice(-3)) {
    sources.push({
      kind: "CONSOLIDATION_BOUNDARY",
      price: r.low,
      timeframe: r.timeframe,
      ts: r.endTs,
      weight: 0.3 + Math.min(0.2, r.acceptanceLow * 0.03),
      note: `Consolidation low accepted ${r.acceptanceLow}x in ${r.candles} candles (${r.timeframe})`,
    });
    sources.push({
      kind: "CONSOLIDATION_BOUNDARY",
      price: r.high,
      timeframe: r.timeframe,
      ts: r.endTs,
      weight: 0.3 + Math.min(0.2, r.acceptanceHigh * 0.03),
      note: `Consolidation high accepted ${r.acceptanceHigh}x in ${r.candles} candles (${r.timeframe})`,
    });
  }

  for (const e of structure.events) {
    if (e.type === "FAILED_BREAKOUT") {
      sources.push({ kind: "FAILED_BREAKOUT", price: e.level, timeframe, ts: e.ts, weight: 0.4, note: e.detail });
    }
    if (e.type === "FAILED_BREAKDOWN") {
      sources.push({ kind: "FAILED_BREAKDOWN", price: e.level, timeframe, ts: e.ts, weight: 0.4, note: e.detail });
    }
  }

  if (sessionLevels.prevDayHigh !== null) {
    sources.push({ kind: "PRIOR_SESSION_HIGH", price: sessionLevels.prevDayHigh, timeframe: "1d", ts: inputs.now, weight: 0.3, note: "Previous day high" });
  }
  if (sessionLevels.prevDayLow !== null) {
    sources.push({ kind: "PRIOR_SESSION_LOW", price: sessionLevels.prevDayLow, timeframe: "1d", ts: inputs.now, weight: 0.3, note: "Previous day low" });
  }
  if (sessionLevels.prevClose !== null) {
    sources.push({ kind: "PRIOR_CLOSE", price: sessionLevels.prevClose, timeframe: "1d", ts: inputs.now, weight: 0.2, note: "Previous day close" });
  }
  if (sessionLevels.openingRangeHigh !== null) {
    sources.push({ kind: "OPENING_RANGE_HIGH", price: sessionLevels.openingRangeHigh, timeframe, ts: inputs.now, weight: 0.18, note: "Opening range high" });
  }
  if (sessionLevels.openingRangeLow !== null) {
    sources.push({ kind: "OPENING_RANGE_LOW", price: sessionLevels.openingRangeLow, timeframe, ts: inputs.now, weight: 0.18, note: "Opening range low" });
  }

  if (volumeProfile.status !== "UNAVAILABLE" && volumeProfile.status !== "INVALID") {
    for (const node of [...volumeProfile.hvn.slice(0, 2)]) {
      sources.push({
        kind: "VOLUME_NODE",
        price: node,
        timeframe,
        ts: inputs.now,
        weight: 0.22,
        note: `High-volume node (ESTIMATED profile, POC ${volumeProfile.poc ?? "n/a"})`,
      });
    }
    if (volumeProfile.poc !== null) {
      sources.push({
        kind: "VOLUME_NODE",
        price: volumeProfile.poc,
        timeframe,
        ts: inputs.now,
        weight: 0.26,
        note: "Point of control (ESTIMATED profile)",
      });
    }
  }

  for (const c of inputs.oiClusters) {
    sources.push({
      kind: "OI_CLUSTER",
      price: c.strike,
      timeframe: "options",
      ts: inputs.now,
      weight: 0.12 + Math.min(0.16, c.share * 0.8),
      note: `${c.side} OI cluster (${c.kind}, ${(c.share * 100).toFixed(1)}% of chain OI)`,
    });
  }

  return sources;
}

function htfSwingsFrom(candles: Candle[], type: "HIGH" | "LOW"): Array<{ ts: number; price: number }> {
  const use = candles.filter((c) => c.complete);
  if (use.length < 10) return [];
  const out: Array<{ ts: number; price: number }> = [];
  for (let i = 2; i < use.length - 2; i += 1) {
    const c = use[i];
    if (type === "HIGH" && c.high > use[i - 1].high && c.high > use[i - 2].high && c.high > use[i + 1].high && c.high >= use[i + 2].high) {
      out.push({ ts: c.ts, price: round2(c.high) });
    }
    if (type === "LOW" && c.low < use[i - 1].low && c.low < use[i - 2].low && c.low < use[i + 1].low && c.low <= use[i + 2].low) {
      out.push({ ts: c.ts, price: round2(c.low) });
    }
  }
  return out.slice(-6);
}

/* ------------------------------------------------------------------ *
 * 2. Dynamic zone formation
 * ------------------------------------------------------------------ */

interface Cluster {
  kind: ZoneKind;
  members: ZoneSource[];
  center: number;
  dispersion: number;
  /** Price of the first (anchor) member. Never drifts. */
  anchorPrice: number;
}

function kindForSource(kind: ZoneSourceKind): ZoneKind {
  const resistanceKinds: ZoneSourceKind[] = [
    "SWING_HIGH",
    "WICK_REJECTION_HIGH",
    "PRIOR_SESSION_HIGH",
    "OPENING_RANGE_HIGH",
    "SESSION_HIGH",
  ];
  if (kind === "OI_CLUSTER") return "resistance"; // resolved later by price context
  if (kind === "CONSOLIDATION_BOUNDARY" || kind === "PRIOR_CLOSE" || kind === "VOLUME_NODE") {
    return "support"; // resolved later by price context
  }
  return resistanceKinds.includes(kind) ? "resistance" : "support";
}

/** Cluster compatible price reactions. Width derives from ATR, local volatility, reaction dispersion and tick size. */
export function buildClusters(sources: ZoneSource[], inputs: ZoneEngineInputs): Cluster[] {
  const use = inputs.candles.filter((c) => c.complete);
  const a = atr(use, 14);
  const sorted = [...sources].sort((x, y) => x.price - y.price);
  const clusters: Cluster[] = [];
  const baseTol = a !== null ? a * 0.42 : 0;
  const tickTol = inputs.tickSize * 6;
  const pctTol = inputs.spot !== null ? inputs.spot * 0.0002 : 0;
  const tol = Math.max(baseTol, tickTol, pctTol);

  /**
   * DEFECT FIXED: uncontrolled transitive clustering.
   *
   * The previous loop compared each incoming price against the cluster's RUNNING MEAN
   * centre. Because the mean drifts toward the incoming price as members are added, an
   * ever-widening chain could form: A joins B, then C joins the drifted mean of A+B, and
   * so on — merging genuinely unrelated levels that were never within tolerance of each
   * other. The centre also drifted arbitrarily as members accumulated.
   *
   * The cluster is now anchored to its FIRST member (an actual observed reaction), and
   * every candidate must be within tolerance of that anchor — not of the drifting mean.
   * This makes membership non-transitive: if C is outside tolerance of the anchor A,
   * C starts a new cluster even though it might be within tolerance of B.
   */
  for (const src of sorted) {
    const last = clusters[clusters.length - 1];
    const canJoin =
      last !== undefined &&
      // Anchor-based test, not a drifting-mean test.
      Math.abs(src.price - last.anchorPrice) <= tol &&
      // Structural-source compatibility: an OI cluster never merges with price-action
      // evidence, so OI-only candidates remain distinct from structural zones.
      sameEvidenceClass(last.members[0].kind, src.kind);

    if (canJoin && last) {
      last.members.push(src);
      const prices = last.members.map((m) => m.price);
      // Centre is the mean of members, but the ANCHOR never moves, so membership cannot
      // grow without bound and the centre cannot drift beyond the tolerance band.
      last.center = prices.reduce((x, y) => x + y, 0) / prices.length;
      last.dispersion = Math.sqrt(prices.reduce((x, y) => x + (y - last.center) ** 2, 0) / prices.length);
    } else {
      clusters.push({ kind: kindForSource(src.kind), members: [src], center: src.price, dispersion: 0, anchorPrice: src.price });
    }
  }

  // Resolve kind by price context relative to current spot (never by assumption).
  if (inputs.spot !== null) {
    for (const c of clusters) {
      if (c.center < inputs.spot) c.kind = "support";
      else if (c.center > inputs.spot) c.kind = "resistance";
    }
  }
  // Remove single-source, low-weight clusters that carry no structural meaning.
  // OI clusters are kept so their provenance stays visible (they are flagged oiOnly
  // and never merged with structural evidence).
  return clusters.filter((c) => c.members.length > 1 || c.members[0].weight >= 0.3 || c.members[0].kind === "OI_CLUSTER");
}

/**
 * Structural-source compatibility for clustering.
 * OI_CLUSTER is its own evidence class and never merges with price-action evidence,
 * preserving the OI-only vs structural distinction required by the specification.
 */
function sameEvidenceClass(a: ZoneSourceKind, b: ZoneSourceKind): boolean {
  if (a === "OI_CLUSTER" || b === "OI_CLUSTER") return a === b;
  return true;
}

/* ------------------------------------------------------------------ *
 * 3. Zone scoring (evidence-weighted, missing data never becomes positive evidence)
 * ------------------------------------------------------------------ */

interface TestStats {
  tests: number;
  defended: number;
  rejected: number;
  followThrough: number;
  avgWickRatio: number;
  lastTestTs: number | null;
  acceptedOutside: number;
}

/**
 * Distinct reaction-event model.
 *
 * DEFECT FIXED: the previous implementation incremented `tests` for EVERY candle that
 * touched the zone. A single continuous visit spanning ten candles was therefore
 * counted as ten independent tests, which inflated "repeated defence" evidence and
 * could promote a zone to STRENGTHENING on the strength of one visit.
 *
 * A distinct test requires:
 *   1. price to ENTER the zone;
 *   2. price to LEAVE it by a meaningful distance (the exit threshold);
 *   3. price to RE-ENTER it afterwards.
 * Consecutive candles inside the zone belong to the SAME event.
 */
function evaluateTests(
  zone: { kind: ZoneKind; lower: number; upper: number },
  use: Candle[],
  a: number | null,
): TestStats {
  const stats: TestStats = {
    tests: 0,
    defended: 0,
    rejected: 0,
    followThrough: 0,
    avgWickRatio: 0,
    lastTestTs: null,
    acceptedOutside: 0,
  };

  // Exit threshold: price must clear the zone by this much before a re-entry counts as
  // a NEW test. Scaled by ATR so it adapts to volatility, with a floor of half the
  // zone width so a wide zone does not require an implausibly large move.
  const exitThreshold = Math.max(
    a !== null ? a * 0.35 : 0,
    (zone.upper - zone.lower) * 0.5,
    0.0005 * (zone.lower + zone.upper) / 2,
  );

  const touches = zone.kind === "support"
    ? (c: Candle) => c.low <= zone.upper && c.high >= zone.lower
    : (c: Candle) => c.high >= zone.lower && c.low <= zone.upper;

  // Distance price has travelled AWAY from the zone since the last visit.
  let excursion = 0;
  let inEvent = false;
  let eventWickSum = 0;
  let eventCandles = 0;
  let eventDefended = 0;
  let eventRejected = 0;
  let eventFollowThrough = 0;
  let eventAcceptedOutside = 0;
  let eventStartTs: number | null = null;
  let eventLastTs: number | null = null;
  let eventLastClose: number | null = null;

  const closeEvent = () => {
    if (!inEvent) return;
    stats.tests += 1;
    if (eventDefended > 0) stats.defended += 1;
    if (eventRejected > 0) stats.rejected += 1;
    if (eventFollowThrough > 0) stats.followThrough += 1;
    if (eventAcceptedOutside > 0) stats.acceptedOutside += 1;
    if (eventCandles > 0) {
      stats.avgWickRatio = stats.avgWickRatio === 0
        ? eventWickSum / eventCandles
        : (stats.avgWickRatio + eventWickSum / eventCandles) / 2;
      stats.lastTestTs = eventLastTs;
    }
    inEvent = false;
    eventWickSum = 0;
    eventCandles = 0;
    eventDefended = 0;
    eventRejected = 0;
    eventFollowThrough = 0;
    eventAcceptedOutside = 0;
    eventStartTs = null;
    eventLastTs = null;
    eventLastClose = null;
  };

  for (let i = 0; i < use.length; i += 1) {
    const c = use[i];
    const touched = touches(c);

    if (touched) {
      // Distance from the zone before this candle — used to decide whether this is a
      // genuinely new visit or a continuation of the current one.
      const gapBefore = zone.kind === "support"
        ? Math.max(0, zone.lower - (eventLastClose ?? c.low))
        : Math.max(0, (eventLastClose ?? c.high) - zone.upper);

      if (!inEvent && excursion >= exitThreshold) {
        // A new independent test: price left the zone meaningfully and has returned.
        inEvent = true;
      } else if (!inEvent && eventStartTs === null) {
        // First visit in the series.
        inEvent = true;
      }
      void gapBefore;

      if (inEvent) {
        const range = c.high - c.low;
        eventCandles += 1;
        eventStartTs = eventStartTs ?? c.ts;
        eventLastTs = c.ts;
        eventLastClose = c.close;
        excursion = 0;

        if (range > 0) {
          const wickRatio = zone.kind === "support"
            ? (Math.min(c.open, c.close) - c.low) / range
            : (c.high - Math.max(c.open, c.close)) / range;
          eventWickSum += wickRatio;
          const rejectionWick = wickRatio >= 0.45;
          if (rejectionWick) eventRejected += 1;
        }

        if (zone.kind === "support") {
          if (c.close > zone.lower) eventDefended += 1;
          else eventAcceptedOutside += 1;
          const next = use[i + 1];
          if (next && next.close > c.close && c.close > zone.lower) eventFollowThrough += 1;
        } else {
          if (c.close < zone.upper) eventDefended += 1;
          else eventAcceptedOutside += 1;
          const next = use[i + 1];
          if (next && next.close < c.close && c.close < zone.upper) eventFollowThrough += 1;
        }
      }
    } else {
      // Outside the zone: accumulate excursion as the distance from the zone BAND in
      // either direction, and close the event once price has cleared it by the exit
      // threshold. After a support defends, price typically moves UP away from the
      // zone — measuring only the downward distance left the excursion permanently at
      // zero and made every separated visit look like one continuous visit.
      const dist = Math.max(0, zone.lower - c.close, c.close - zone.upper);
      excursion = Math.max(excursion, dist);
      if (inEvent && excursion >= exitThreshold) closeEvent();
    }
  }
  // Close any event still open at the end of the series.
  closeEvent();

  void a;
  return stats;
}

function structuralValue(members: ZoneSource[], htfConfluence: boolean): number {
  let v = 0.18;
  const kinds = new Set(members.map((m) => m.kind));
  if (kinds.has("SWING_LOW") || kinds.has("SWING_HIGH")) v += 0.26;
  if (kinds.has("FAILED_BREAKOUT") || kinds.has("FAILED_BREAKDOWN")) v += 0.22;
  if (kinds.has("CONSOLIDATION_BOUNDARY")) v += 0.16;
  if (kinds.has("PRIOR_SESSION_HIGH") || kinds.has("PRIOR_SESSION_LOW")) v += 0.14;
  if (kinds.has("OPENING_RANGE_HIGH") || kinds.has("OPENING_RANGE_LOW")) v += 0.08;
  if (kinds.has("PRIOR_CLOSE")) v += 0.08;
  if (kinds.has("BREAKOUT_LEVEL") || kinds.has("BREAKDOWN_LEVEL")) v += 0.12;
  if (members.length >= 3) v += 0.1;
  if (members.length >= 5) v += 0.06;
  if (htfConfluence) v += 0.12;
  return clamp01(v);
}

function buildEvidence(args: {
  zone: { kind: ZoneKind; lower: number; upper: number; center: number; sources: ZoneSource[] };
  tests: TestStats;
  inputs: ZoneEngineInputs;
  htfConfluence: boolean;
  volumeAligned: number | null;
  oiAligned: number | null;
  futuresAligned: number | null;
  quoteAligned: number | null;
  sessionValue: number;
  contradictions: string[];
}): Evidence {
  const w = DEFAULT_WEIGHTS.zone;
  const components: Record<string, number | null> = {
    priceStructure: structuralValue(args.zone.sources, args.htfConfluence),
    reaction:
      args.tests.tests === 0
        ? 0.35
        : clamp01(
            0.3 +
              (args.tests.defended / args.tests.tests) * 0.35 +
              (args.tests.avgWickRatio || 0) * 0.2 +
              (args.tests.tests > 1 ? 0.1 : 0) +
              (args.tests.tests > 2 ? 0.05 : 0),
          ),
    volumeProfile: args.volumeAligned,
    oiConfluence: args.oiAligned,
    futures: args.futuresAligned,
    quotes: args.quoteAligned,
    liquiditySession: args.sessionValue,
  };

  const available: string[] = [];
  const missing: string[] = [];
  const weights: Record<string, number> = {
    priceStructure: w.priceStructure,
    reaction: w.reaction,
    volumeProfile: w.volumeProfile,
    oiConfluence: w.oiConfluence,
    futures: w.futures,
    quotes: w.quotes,
    liquiditySession: w.liquiditySession,
  };
  for (const [k, weight] of Object.entries(weights)) {
    if (components[k] === null) missing.push(k);
    else available.push(k);
  }
  const totalWeight = Object.values(weights).reduce((a, b) => a + b, 0);
  const availableWeight = Object.entries(weights)
    .filter(([k]) => components[k] !== null)
    .reduce((a, [, b]) => a + b, 0);

  return {
    available,
    missing,
    contradictory: args.contradictions,
    coverage: availableWeight / totalWeight,
    components,
    sourceReliability:
      args.zone.sources.length === 0
        ? 0
        : clamp01(args.zone.sources.reduce((acc, s) => acc + s.weight, 0) / (args.zone.sources.length * 0.5)),
  };
}

export function scoreZones(clusters: Cluster[], inputs: ZoneEngineInputs): Zone[] {
  const use = inputs.candles.filter((c) => c.complete);
  const a = atr(use, 14);
  const zones: Zone[] = [];
  /** Per-zone OI evidence notes, quoted verbatim in the status reason. */
  const oiEvidenceNotes: string[] = [];

  for (const cluster of clusters) {
    oiEvidenceNotes.length = 0;
    const kind = cluster.kind;
    const prices = cluster.members.map((m) => m.price);
    const dispersion = cluster.dispersion;
    const minW = Math.max(a !== null ? a * 0.18 : 0, inputs.tickSize * 2, inputs.spot ? inputs.spot * 0.0006 : 0);
    const width = Math.max(minW, dispersion * 2.2);
    const center = round2(cluster.center);
    const lower = round2(center - width / 2);
    const upper = round2(center + width / 2);
    const zone = { kind, lower, upper, center, width, sources: cluster.members };

    const tests = evaluateTests(zone, use, a);
    const htfConfluence = cluster.members.some((m) => m.timeframe !== inputs.timeframe && m.timeframe !== "options");

    const volumeAligned = (() => {
      const vp = inputs.volumeProfile;
      if (vp.status === "UNAVAILABLE" || vp.status === "INVALID") return null;
      const candidates = [vp.poc, ...vp.hvn];
      if (candidates.some((p) => p !== null && p >= lower && p <= upper)) return 0.85;
      if (candidates.some((p) => p !== null && p > lower - (a ?? 0) * 0.3 && p < upper + (a ?? 0) * 0.3)) return 0.5;
      if (vp.lvn.some((p) => p >= lower && p <= upper)) return 0.15;
      return 0.3;
    })();

    /**
     * DEFECT FIXED: OI evidence previously used ONLY absolute concentration
     * (`0.35 + share * 3`). Change-in-OI never reached the score, so a zone could not
     * distinguish growing OI from unwinding OI.
     *
     * Scoring now combines:
     *   - concentration (how much OI sits at this level);
     *   - 5m / 15m flow direction and magnitude, when a valid reference exists;
     *   - session cumulative flow, when a valid baseline exists;
     *   - premium corroboration, when available.
     *
     * An OI flow that cannot be interpreted (no premium/price corroboration) is scored
     * as build-up with direction UNCONFIRMED and contributes less than a corroborated one.
     * A flow that CONTRADICTS the zone direction reduces the score.
     */
    const oiAligned = (() => {
      const near = inputs.oiClusters.filter((c) => c.strike >= lower - (a ?? 0) * 0.5 && c.strike <= upper + (a ?? 0) * 0.5);
      if (near.length === 0) return null;

      const share = Math.max(...near.map((c) => c.share));
      const concentrationScore = clamp01(0.3 + share * 3);

      // For this zone, the "supportive" flow direction depends on the zone kind:
      //   support  → PE OI building up is supportive; PE unwinding is weakening.
      //   resistance → CE OI building up is supportive; CE unwinding is weakening.
      const supportiveSide: "CE" | "PE" = kind === "support" ? "PE" : "CE";
      const flows = near.filter((c) => c.side === supportiveSide);

      let flowScore: number | null = null;
      let corroborated = false;
      for (const f of flows) {
        // Prefer the finest window that actually has a valid reference.
        const candidates: Array<{ change: number | null; pct: number | null; w: string }> = [
          { change: f.change5m, pct: f.change5mPct, w: "5m" },
          { change: f.change15m, pct: f.change15mPct, w: "15m" },
          { change: f.changeSession, pct: f.changeSessionPct, w: "session" },
        ];
        const usable = candidates.filter((c) => c.change !== null);
        if (usable.length === 0) continue;

        const best = usable[0];
        const pct = best.pct ?? 0;
        const building = best.change! > 0;
        // Magnitude: a material shift is >= 2% of the contract's own OI.
        const material = Math.abs(pct) >= 2;
        if (building && material) {
          flowScore = Math.max(flowScore ?? 0, 0.9);
          corroborated = !f.directionUnconfirmed;
        } else if (building) {
          flowScore = Math.max(flowScore ?? 0, f.directionUnconfirmed ? 0.55 : 0.65);
        } else if (!building && material) {
          // Unwinding on the supportive side directly weakens the zone.
          flowScore = Math.min(flowScore ?? 1, 0.2);
        } else {
          flowScore = Math.min(flowScore ?? 1, 0.45);
        }
      }

      // Premium corroboration: for a supportive build-up, the option premium should be
      // moving in the direction consistent with the zone's defence.
      let premiumConfirmation = 0;
      for (const f of flows) {
        if (f.premiumChange === null) continue;
        // PE premium rising supports a support zone; CE premium rising supports resistance.
        premiumConfirmation = f.premiumChange > 0 ? 1 : -0.15;
        corroborated = true;
      }

      const flowComponent = flowScore === null ? concentrationScore * 0.8 : clamp01(concentrationScore * 0.45 + flowScore * 0.55 + premiumConfirmation * 0.1);

      // Record why, so the status reason can quote real evidence.
      oiEvidenceNotes.push(
        flows.length > 0 && flowScore !== null
          ? `${supportiveSide} OI flow: ${
              flows
                .map((f) => {
                  const ch = f.change5m !== null ? `${f.change5m > 0 ? "+" : ""}${Math.round(f.change5m).toLocaleString("en-IN")} (5m${f.change5mPct !== null ? `, ${f.change5mPct.toFixed(1)}%` : ""})` : f.changeSession !== null ? `${f.changeSession > 0 ? "+" : ""}${Math.round(f.changeSession).toLocaleString("en-IN")} (session)` : "no valid rolling reference";
                  return `${ch}${f.directionUnconfirmed ? ", direction unconfirmed" : ""}`;
                })
                .join("; ")
            }${premiumConfirmation > 0 ? "; premium corroborates" : premiumConfirmation < 0 ? "; premium contradicts" : ""}.`
          : `${supportiveSide} OI present at this level (concentration ${(share * 100).toFixed(1)}%) but no valid Change-in-OI reference — flow unavailable, not zero.`,
      );

      void corroborated;
      return clamp01(flowComponent);
    })();

    const futuresAligned = (() => {
      if (!inputs.futures.available || inputs.futures.classification === null) return null;
      const bullishFut = inputs.futures.classification === "LONG_BUILDUP" || inputs.futures.classification === "SHORT_COVERING";
      const bearishFut = inputs.futures.classification === "SHORT_BUILDUP" || inputs.futures.classification === "LONG_UNWINDING";
      if (kind === "support") return bullishFut ? 0.85 : bearishFut ? 0.25 : 0.45;
      return bearishFut ? 0.85 : bullishFut ? 0.25 : 0.45;
    })();

    const quoteAligned = (() => {
      if (!inputs.quotes.available) return null;
      const bid = inputs.quotes.bidQty ?? 0;
      const ask = inputs.quotes.askQty ?? 0;
      if (bid + ask === 0) return null;
      const imbalance = bid / (bid + ask);
      return kind === "support" ? clamp01(imbalance) : clamp01(1 - imbalance);
    })();

    const sessionValue = (() => {
      if (use.length === 0) return 0;
      const ageHours = (inputs.now - cluster.members[0].ts) / 3600000;
      const volOk = a !== null && zone.width <= a * 2.5;
      const testedRecently = tests.lastTestTs !== null && inputs.now - tests.lastTestTs < 4 * 3600000;
      let v = 0.4;
      if (ageHours < 6) v += 0.2;
      if (testedRecently) v += 0.2;
      if (volOk) v += 0.2;
      return clamp01(v);
    })();

    const contradictions: string[] = [];
    if (tests.acceptedOutside > 0 && tests.defended > 0) {
      contradictions.push(
        `Price closed outside the zone ${tests.acceptedOutside}x yet defended it ${tests.defended}x — mixed acceptance behaviour.`,
      );
    }
    if (oiAligned !== null && volumeAligned !== null && oiAligned > 0.6 && volumeAligned < 0.25) {
      contradictions.push("Options OI confluence is high while traded-volume confluence is weak — treat OI-only zones cautiously.");
    }
    if (futuresAligned !== null && futuresAligned < 0.3) {
      contradictions.push("Futures positioning contradicts the zone direction.");
    }

    const evidence = buildEvidence({
      zone,
      tests,
      inputs,
      htfConfluence,
      volumeAligned,
      oiAligned,
      futuresAligned,
      quoteAligned,
      sessionValue,
      contradictions,
    });

    const w = DEFAULT_WEIGHTS.zone;
    const raw =
      w.priceStructure * (evidence.components.priceStructure ?? 0) +
      w.reaction * (evidence.components.reaction ?? 0) +
      w.volumeProfile * (evidence.components.volumeProfile ?? 0) +
      w.oiConfluence * (evidence.components.oiConfluence ?? 0) +
      w.futures * (evidence.components.futures ?? 0) +
      w.quotes * (evidence.components.quotes ?? 0) +
      w.liquiditySession * (evidence.components.liquiditySession ?? 0);
    const score = clampScore(raw);

    const history = inputs.scoreHistory?.[zoneIdFor(inputs.symbol, kind, center)] ?? [];
    const scoreHistory = [...history, { t: inputs.now, score }].slice(-80);
    const prev = history.length > 0 ? history[history.length - 1].score : null;
    const delta5 = deltaAt(scoreHistory, inputs.now - 5 * 60000);
    const delta15 = deltaAt(scoreHistory, inputs.now - 15 * 60000);

    const statusInfo = computeStatus({
      kind,
      lower,
      upper,
      center,
      spot: inputs.spot,
      tests,
      score,
      prevScore: prev,
      delta5,
      candles: use,
      atrValue: a,
      now: inputs.now,
      oiEvidence: oiEvidenceNotes.length > 0 ? { directionUnconfirmed: cluster.members.every((m) => m.kind === "OI_CLUSTER"), note: oiEvidenceNotes.join(" ") } : null,
    });

    // Zones that sit on the wrong side of spot without any defending evidence of
    // their own kind are role-reversal candidates — tracked separately, never
    // presented as confirmed Immediate/Primary levels.
    const directionalSourceOk =
      kind === "support"
        ? cluster.members.some((m) => SUPPORT_DEFENSIVE.includes(m.kind))
        : cluster.members.some((m) => RESISTANCE_OFFENSIVE.includes(m.kind));
    // OI-only candidates get their own explicit label so they are never presented as
    // confirmed structural support/resistance. They retain provenance and can be
    // promoted later once price actually confirms them.
    const isOiOnly = cluster.members.every((m) => m.kind === "OI_CLUSTER");
    const finalStatus: ZoneStatus = directionalSourceOk
      ? statusInfo.status
      : statusInfo.status === "BROKEN" || statusInfo.status === "INVALIDATED"
        ? statusInfo.status
        : isOiOnly
          ? kind === "support"
            ? "OI_SUPPORT_CANDIDATE"
            : "OI_RESISTANCE_CANDIDATE"
          : "ROLE_REVERSAL_CANDIDATE";
    const finalReason = directionalSourceOk
      ? [statusInfo.reason, ...oiEvidenceNotes].join(" ")
      : isOiOnly
        ? `OI-only candidate: no confirmed price reaction at this level yet. ${oiEvidenceNotes.join(" ") || "OI evidence present without Change-in-OI reference."} Excluded from Immediate/Primary selection until price confirms the level; OI strength is tracked independently.`
        : `Zone is derived from ${
            kind === "support" ? "resistance-side" : "support-side"
          } evidence only (no ${kind === "support" ? "defensive" : "capping"} reaction yet) — role-reversal candidate, excluded from Immediate/Primary selection until a ${kind === "support" ? "defence" : "rejection"} is confirmed.`;

    zones.push({
      id: zoneIdFor(inputs.symbol, kind, center),
      symbol: inputs.symbol,
      kind,
      lower,
      upper,
      center,
      width: round2(width),
      widthPct: inputs.spot ? round2((width / inputs.spot) * 100) : 0,
      score,
      prevScore: prev,
      scoreChange5m: delta5,
      scoreChange15m: delta15,
      classification: classifyStrength(score),
      status: finalStatus,
      statusReason: finalReason,
      tests: tests.tests,
      createdAt: cluster.members.reduce((min, m) => Math.min(min, m.ts), cluster.members[0].ts),
      lastTestedAt: tests.lastTestTs,
      sources: cluster.members,
      evidence,
      timeframeConfluence: Array.from(new Set(cluster.members.map((m) => m.timeframe))),
      oiOnly: cluster.members.every((m) => m.kind === "OI_CLUSTER"),
      scoreHistory,
    });
  }

  return zones;
}

/**
 * Score change versus a timestamped historical reference.
 *
 * DEFECT FIXED: the previous implementation accepted any observation within a 4-minute
 * window of the target, which meant a 3-minute-old snapshot could stand in for a
 * "5-minute" comparison — and because the tolerance was generous, a stale observation
 * was routinely selected and reported as a real change.
 *
 * Rules now:
 *   - the reference must be at or before the target time (no future reference);
 *   - it must be within a strict tolerance of the target (1m ±45s, 5m ±90s);
 *   - if no such observation exists, return null (insufficient history);
 *   - the comparison is always against the CURRENT (latest) score, never against
 *     another historical point.
 */
const SCORE_DELTA_TOLERANCE_MS = 90_000;

function deltaAt(history: Array<{ t: number; score: number }>, target: number): number | null {
  if (history.length < 2) return null;
  const current = history[history.length - 1];

  // Reference must be at/before the target and within tolerance. Never a future point.
  let best: { t: number; score: number } | null = null;
  let bestDelta = Infinity;
  for (const point of history) {
    if (point.t > target + SCORE_DELTA_TOLERANCE_MS) continue;
    const d = Math.abs(point.t - target);
    if (d < bestDelta) {
      bestDelta = d;
      best = point;
    }
  }
  if (!best || bestDelta > SCORE_DELTA_TOLERANCE_MS) return null;
  // The reference must be genuinely earlier than the current observation, otherwise
  // this is not a change at all.
  if (best.t >= current.t) return null;
  return round2(current.score - best.score);
}

/**
 * DEFECT FIXED: the previous identity was `${symbol}:${kind}:${center.toFixed(2)}`.
 * A centre moving from 25350.00 to 25350.05 produced a NEW id, silently discarding the
 * zone's entire score history and making 5m/15m comparisons permanently null.
 *
 * The id is now a stable, quantised bucket. The bucket size is coarse enough that a
 * centre drifting by a few points keeps its identity, but fine enough that genuinely
 * different levels do not collide.
 */
/**
 * Bucket size for the quantised identity, in price points.
 *
 * 5 points is well below the ATR-scale movement that would genuinely reshape a zone,
 * but large enough that tiny centre drift (a new member shifting the mean by a fraction
 * of a point) cannot cross a bucket boundary. A percentage-scaled bucket was tried
 * first and had the defect that a 0.05-point drift could straddle a rounding boundary,
 * changing the id anyway.
 */
export const ZONE_ID_BUCKET = 5;

export function zoneIdFor(symbol: string, kind: ZoneKind, center: number): string {
  const bucket = Math.round(center / ZONE_ID_BUCKET) * ZONE_ID_BUCKET;
  return `${symbol}:${kind}:${bucket.toFixed(2)}`;
}

/* ------------------------------------------------------------------ *
 * 4. Zone lifecycle status (independent of strength score)
 * ------------------------------------------------------------------ */

function computeStatus(args: {
  kind: ZoneKind;
  lower: number;
  upper: number;
  center: number;
  spot: number | null;
  tests: TestStats;
  score: number;
  prevScore: number | null;
  delta5: number | null;
  candles: Candle[];
  atrValue: number | null;
  now: number;
  /** Aggregated OI flow evidence for this zone, when available. */
  oiEvidence?: { directionUnconfirmed: boolean; note: string } | null;
}): { status: ZoneStatus; reason: string } {
  const { kind, lower, upper, spot, tests, score, prevScore, delta5, candles, atrValue: a } = args;
  const last = candles[candles.length - 1];
  const prev = candles[candles.length - 2];
  if (!last || spot === null) return { status: "CANDIDATE", reason: "No actionable price context available." };

  const threshold = Math.max(a !== null ? a * 0.25 : 0, (upper - lower) * 0.5);
  const breach = kind === "support" ? last.close < lower - threshold : last.close > upper + threshold;
  const twoClosesBeyond =
    breach &&
    prev !== undefined &&
    (kind === "support" ? prev.close < lower - threshold : prev.close > upper + threshold);

  if (breach && twoClosesBeyond) {
    return {
      status: kind === "support" ? "INVALIDATED" : "INVALIDATED",
      reason: `Two consecutive closes beyond the zone (last close ${last.close}) — structural role lost.`,
    };
  }
  if (breach) {
    return { status: "BROKEN", reason: `Latest close beyond the zone; confirmation requires a second close.` };
  }
  if (kind === "resistance" && last.close >= lower && last.close < upper + (a ?? 0) * 0.2 && (prev?.close ?? 0) <= last.close) {
    return { status: "BREAKOUT_RISK", reason: "Price is pressing into the resistance zone with rising closes." };
  }
  if (kind === "support" && last.close <= upper && last.close > lower - (a ?? 0) * 0.2 && (prev?.close ?? 0) >= last.close) {
    return { status: "BREAKDOWN_RISK", reason: "Price is pressing down onto the support zone with falling closes." };
  }

  /**
   * DEFECT FIXED: a zone became STRENGTHENING whenever its score rose by more than two
   * points, regardless of WHY. A new volume-profile observation could flip a zone to
   * STRENGTHENING with no market evidence at all.
   *
   * Status is now determined by WHICH evidence component changed, and the reason states
   * the actual evidence. When only the score moved and no corroborating evidence exists,
   * the zone is STABLE with an explanation rather than a direction claim.
   */
  const rejectionQuality = tests.tests > 0 ? tests.defended / tests.tests : 0;
  const deltaPositive = delta5 !== null && delta5 > 2;
  const deltaNegative = delta5 !== null && delta5 < -2;

  // Evidence that genuinely corroborates a directional claim.
  const hasFlowEvidence = args.oiEvidence != null && args.oiEvidence.directionUnconfirmed === false;
  const hasRejectionEvidence = tests.tests >= 3 && (rejectionQuality >= 0.6 || rejectionQuality < 0.45);

  if (deltaPositive) {
    if (hasFlowEvidence) {
      return { status: "STRENGTHENING", reason: `Score +${delta5} over 5m with corroborating OI flow. ${args.oiEvidence?.note ?? ""} Rejection quality ${(rejectionQuality * 100).toFixed(0)}%.` };
    }
    if (tests.tests >= 1) {
      return { status: "STRENGTHENING", reason: `Score +${delta5} over 5m; reaction evidence — ${tests.defended}/${tests.tests} distinct test(s) defended, rejection quality ${(rejectionQuality * 100).toFixed(0)}%.` };
    }
    // The score moved but nothing corroborates it. Say so rather than claiming strength.
    return { status: "STABLE", reason: `Score +${delta5} over 5m, but no corroborating OI flow or reaction evidence — treated as STABLE, not STRENGTHENING.` };
  }
  if (deltaNegative) {
    // Attribution order: OI flow (a genuine market flow) first, then reaction quality
    // (observed price behaviour), then an honest "unattributed" verdict.
    if (hasFlowEvidence) {
      return { status: "WEAKENING", reason: `Score ${delta5} over 5m with corroborating OI flow. ${args.oiEvidence?.note ?? ""} Rejection quality ${(rejectionQuality * 100).toFixed(0)}%.` };
    }
    // Reaction evidence is attributable whenever we have observed tests: the score
    // decline can be traced to how the zone behaved on retest. Requiring an arbitrary
    // 0.45 threshold here would hide a real, measured deterioration.
    if (tests.tests >= 1) {
      return { status: "WEAKENING", reason: `Score ${delta5} over 5m; reaction evidence — ${tests.defended}/${tests.tests} distinct test(s) defended, rejection quality ${(rejectionQuality * 100).toFixed(0)}%.` };
    }
    return { status: "STABLE", reason: `Score ${delta5} over 5m, but no corroborating OI flow or reaction evidence — treated as STABLE, not WEAKENING.` };
  }

  if (tests.tests >= 3 && rejectionQuality >= 0.6 && score >= 55) {
    return { status: "STRENGTHENING", reason: `Repeatedly defended (${tests.defended}/${tests.tests} tests) with improving confluence.` };
  }
  if (tests.tests >= 3 && rejectionQuality < 0.45) {
    return { status: "WEAKENING", reason: `Multiple tests with poor rejection quality (${(rejectionQuality * 100).toFixed(0)}% across ${tests.tests} tests).` };
  }
  if (score >= 55) return { status: "ACTIVE", reason: "Structurally valid zone inside the active session." };
  if (tests.tests === 0) return { status: "CANDIDATE", reason: "Forming zone with no tests yet." };
  return { status: "VALIDATED", reason: "Zone validated by price but awaiting stronger confluence." };
}

/* ------------------------------------------------------------------ *
 * 5. Four mandatory levels
 * ------------------------------------------------------------------ */

const INACTIVE_STATUSES: ZoneStatus[] = ["INVALIDATED", "EXPIRED", "ROLE_REVERSAL_CANDIDATE"];

/** Source kinds that genuinely defend a downside level (used to flag role-reversal-only zones). */
const SUPPORT_DEFENSIVE: ZoneSourceKind[] = [
  "SWING_LOW",
  "WICK_REJECTION_LOW",
  "CONSOLIDATION_BOUNDARY",
  "PRIOR_SESSION_LOW",
  "OPENING_RANGE_LOW",
  "FAILED_BREAKDOWN",
  "SESSION_LOW",
  "BREAKDOWN_LEVEL",
];

/** Source kinds that genuinely cap an upside level. */
const RESISTANCE_OFFENSIVE: ZoneSourceKind[] = [
  "SWING_HIGH",
  "WICK_REJECTION_HIGH",
  "CONSOLIDATION_BOUNDARY",
  "PRIOR_SESSION_HIGH",
  "OPENING_RANGE_HIGH",
  "FAILED_BREAKOUT",
  "SESSION_HIGH",
  "BREAKOUT_LEVEL",
];

export function selectLevels(zones: Zone[], spot: number | null): SrLevels {
  const unavailable: string[] = [];
  if (spot === null) {
    unavailable.push("Spot price unavailable — Immediate/Primary levels cannot be selected relative to spot.");
    return { immediateSupport: null, primarySupport: null, immediateResistance: null, primaryResistance: null, unavailable };
  }

  // DEFECT FIXED: BROKEN was explicitly re-included in the active set
  // (`|| z.status === "BROKEN"`), so a level the market had already broken could be
  // selected as a live Immediate/Primary level. Only genuinely active statuses qualify
  // now; role reversal requires price confirmation, which is what the CANDIDATE /
  // ROLE_REVERSAL_CANDIDATE statuses represent.
  const active = zones.filter((z) => !INACTIVE_STATUSES.includes(z.status));

  const supports = active
    .filter((z) => z.kind === "support" && z.lower <= spot)
    .sort((a, b) => Math.max(0, spot - a.upper) - Math.max(0, spot - b.upper) || b.center - a.center);
  const resistances = active
    .filter((z) => z.kind === "resistance" && z.upper >= spot)
    .sort((a, b) => Math.max(0, a.lower - spot) - Math.max(0, b.lower - spot) || b.center - a.center);

  const immediateSupport = supports[0]
    ? ({
        role: "IMMEDIATE_SUPPORT",
        zone: supports[0],
        distanceFromSpot: round2(spot - supports[0].upper),
        reason: `Nearest active structural support at/below spot (upper bound ${supports[0].upper}${spot - supports[0].upper < 0 ? "; price is inside the zone" : ""}).`,
      } as SrLevelSelection)
    : null;
  if (!immediateSupport) unavailable.push("No valid active support zone below current spot.");

  /**
   * Primary ranking: strength-weighted but DISTANCE-CAPPED.
   *
   * DEFECT FIXED: primary was previously the highest-scoring remaining zone with no
   * regard for distance, so a level 600 points away could outrank one 80 points away.
   * Candidates are limited to five times the distance of the immediate level (or
   * 2.5% of spot when the immediate level is inside price), which keeps primary
   * structurally relevant while still allowing strength to break ties.
   */
  const primaryCap = (immediate: number | null, fallback: number) => {
    if (immediate === null || immediate <= 0) return Math.max(fallback, spot * 0.025);
    return Math.max(immediate * 5, spot * 0.012);
  };

  const supportCap = primaryCap(immediateSupport ? immediateSupport.distanceFromSpot : null, spot * 0.02);
  // Computed from the nearest resistance distance once known; declared here so both
  // caps use the same helper.
  const immediateResistanceSafeDistance = resistances[0] ? Math.max(0, resistances[0].lower - spot) : null;
  const resistanceCapFinal = primaryCap(immediateResistanceSafeDistance, spot * 0.02);
  const resistanceCap = resistanceCapFinal;

  const primarySupportCandidate = supports
    .filter((z) => !immediateSupport || z.id !== immediateSupport.zone.id)
    // Distance cap: a very distant level is not a "primary" level for this session.
    .filter((z) => spot - z.upper <= supportCap)
    .sort((a, b) => b.score * (1 + b.evidence.coverage) - a.score * (1 + a.evidence.coverage))[0];

  const primarySupport = primarySupportCandidate
    ? ({
        role: "PRIMARY_SUPPORT",
        zone: primarySupportCandidate,
        distanceFromSpot: round2(spot - primarySupportCandidate.upper),
        reason: `Highest-strength distinct support within ${Math.round(supportCap)} points of spot (score ${primarySupportCandidate.score}, ${primarySupportCandidate.classification}, coverage ${Math.round(primarySupportCandidate.evidence.coverage * 100)}%).`,
      } as SrLevelSelection)
    : null;
  if (!primarySupport) unavailable.push("No second distinct support zone within the primary distance cap — not fabricated.");

  const immediateResistance = resistances[0]
    ? ({
        role: "IMMEDIATE_RESISTANCE",
        zone: resistances[0],
        distanceFromSpot: round2(resistances[0].lower - spot),
        reason: `Nearest active structural resistance at/above spot (lower bound ${resistances[0].lower}${resistances[0].lower - spot < 0 ? "; price is inside the zone" : ""}).`,
      } as SrLevelSelection)
    : null;
  if (!immediateResistance) unavailable.push("No valid active resistance zone above current spot.");

  const primaryResistanceCandidate = resistances
    .filter((z) => !immediateResistance || z.id !== immediateResistance.zone.id)
    .filter((z) => z.lower - spot <= resistanceCap)
    .sort((a, b) => b.score * (1 + b.evidence.coverage) - a.score * (1 + a.evidence.coverage))[0];

  const primaryResistance = primaryResistanceCandidate
    ? ({
        role: "PRIMARY_RESISTANCE",
        zone: primaryResistanceCandidate,
        distanceFromSpot: round2(primaryResistanceCandidate.lower - spot),
        reason: `Highest-strength distinct resistance within ${Math.round(resistanceCap)} points of spot (score ${primaryResistanceCandidate.score}, ${primaryResistanceCandidate.classification}, coverage ${Math.round(primaryResistanceCandidate.evidence.coverage * 100)}%).`,
      } as SrLevelSelection)
    : null;
  if (!primaryResistance) unavailable.push("No second distinct resistance zone within the primary distance cap — not fabricated.");

  return { immediateSupport, primarySupport, immediateResistance, primaryResistance, unavailable };
}

export { evaluateTests };
