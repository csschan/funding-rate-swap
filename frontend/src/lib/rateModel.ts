/**
 * Quantitative model for funding rate prediction.
 * Uses recent rate history to estimate trend, volatility, and 7-day cost projections.
 */

export interface RatePrediction {
  // 7-day projected floating cost (in USD, per $10k notional)
  floatingCostMid: number;      // median estimate
  floatingCostLow: number;      // optimistic (10th percentile)
  floatingCostHigh: number;     // pessimistic (90th percentile)
  // Current trend
  trend: "rising" | "falling" | "stable";
  trendStrength: number;        // 0-1, how strong the trend is
  // Volatility
  volatilityBps: number;        // hourly rate std dev in bps
  volatilityLabel: "low" | "medium" | "high";
  // Lock cost comparison
  lockCost50: number;           // cost to lock 50% at implied fixed rate (USD per $10k)
  lockCost100: number;          // cost to lock 100%
  // Recommendation
  signal: "lock" | "wait" | "neutral";
  confidence: number;           // 0-1
  reason: string;               // human-readable explanation
}

/**
 * Analyze rate history and produce a prediction.
 * @param history - array of { rate: number } (bps/h), most recent last
 * @param currentRate - live rate in bps/h
 * @param impliedFixedRate - current implied fixed rate in bps/h
 * @param notional - position notional in USD (default 10000)
 */
export function predictRate(
  history: { rate: number }[],
  currentRate: number,
  impliedFixedRate: number,
  notional = 10000,
): RatePrediction {
  const rates = history.map((h) => h.rate);
  const n = rates.length;

  // ── Trend detection (linear regression on last 10 points) ──
  const window = rates.slice(-Math.min(10, n));
  const { slope, r2 } = linearRegression(window);
  const trendStrength = Math.min(1, Math.abs(r2));
  const trend: RatePrediction["trend"] =
    slope > 0.3 && r2 > 0.3 ? "rising" :
    slope < -0.3 && r2 > 0.3 ? "falling" : "stable";

  // ── Volatility (std dev of hourly rate changes) ──
  const diffs = [];
  for (let i = 1; i < rates.length; i++) {
    diffs.push(rates[i] - rates[i - 1]);
  }
  const volatilityBps = stdDev(diffs);
  const volatilityLabel: RatePrediction["volatilityLabel"] =
    volatilityBps > 5 ? "high" : volatilityBps > 2 ? "medium" : "low";

  // ── 7-day cost projection (168 hours) ──
  const hours = 168;
  // Projected average rate using trend extrapolation (capped)
  const trendDrift = trend === "stable" ? 0 : slope * hours * 0.3; // dampened
  const projectedAvgRate = Math.max(0, currentRate + trendDrift * 0.5);

  // Cost = rate(bps/h) × hours × notional / 10,000
  const floatingCostMid = projectedAvgRate * hours * notional / 10_000;
  // Confidence interval using volatility
  const uncertainty = volatilityBps * Math.sqrt(hours) * notional / 10_000;
  const floatingCostLow = Math.max(0, floatingCostMid - uncertainty);
  const floatingCostHigh = floatingCostMid + uncertainty;

  // ── Lock cost at implied fixed rate ──
  const lockCost100 = impliedFixedRate * hours * notional / 10_000;
  const lockCost50 = lockCost100 * 0.5 + floatingCostMid * 0.5;

  // ── Signal logic ──
  let signal: RatePrediction["signal"] = "neutral";
  let confidence = 0.5;
  let reason = "";

  const savings = floatingCostMid - lockCost100;
  const savingsRatio = lockCost100 > 0 ? savings / lockCost100 : 0;

  if (trend === "rising" && currentRate > impliedFixedRate) {
    // Rate is rising and already above the lock price — strong lock signal
    signal = "lock";
    confidence = Math.min(0.9, 0.6 + trendStrength * 0.3);
    reason = `Funding rate is trending up and currently above the implied fixed rate. ` +
      `Locking now saves an estimated $${savings.toFixed(0)} over 7 days vs staying floating. ` +
      `The fixed quote hasn't fully priced in the recent rate increase.`;
  } else if (trend === "falling" && currentRate < impliedFixedRate) {
    // Rate is falling and below lock price — wait
    signal = "wait";
    confidence = Math.min(0.85, 0.5 + trendStrength * 0.3);
    reason = `Funding rate is trending down. Staying floating is likely cheaper — ` +
      `estimated $${Math.abs(savings).toFixed(0)} less than locking over 7 days. ` +
      `Wait for the rate to stabilize before locking.`;
  } else if (volatilityLabel === "high") {
    // High volatility — lock for safety
    signal = "lock";
    confidence = 0.6;
    reason = `Rate volatility is high (±${volatilityBps.toFixed(1)} bps/h). ` +
      `The worst-case floating cost is $${floatingCostHigh.toFixed(0)} vs $${lockCost100.toFixed(0)} locked. ` +
      `Locking removes the uncertainty.`;
  } else {
    signal = "neutral";
    confidence = 0.4;
    reason = `Funding rate is relatively stable. Floating and fixed costs are similar ` +
      `($${floatingCostMid.toFixed(0)} vs $${lockCost100.toFixed(0)} over 7 days). ` +
      `No strong reason to lock or wait right now.`;
  }

  return {
    floatingCostMid,
    floatingCostLow,
    floatingCostHigh,
    trend,
    trendStrength,
    volatilityBps,
    volatilityLabel,
    lockCost50,
    lockCost100,
    signal,
    confidence,
    reason,
  };
}

function linearRegression(values: number[]): { slope: number; r2: number } {
  const n = values.length;
  if (n < 2) return { slope: 0, r2: 0 };

  let sumX = 0, sumY = 0, sumXY = 0, sumX2 = 0, sumY2 = 0;
  for (let i = 0; i < n; i++) {
    sumX += i;
    sumY += values[i];
    sumXY += i * values[i];
    sumX2 += i * i;
    sumY2 += values[i] * values[i];
  }

  const denom = n * sumX2 - sumX * sumX;
  if (denom === 0) return { slope: 0, r2: 0 };

  const slope = (n * sumXY - sumX * sumY) / denom;
  const meanY = sumY / n;
  const ssRes = values.reduce((s, y, i) => {
    const pred = meanY + slope * (i - (n - 1) / 2);
    return s + (y - pred) ** 2;
  }, 0);
  const ssTot = values.reduce((s, y) => s + (y - meanY) ** 2, 0);
  const r2 = ssTot > 0 ? 1 - ssRes / ssTot : 0;

  return { slope, r2: Math.max(0, r2) };
}

function stdDev(values: number[]): number {
  if (values.length < 2) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((s, v) => s + (v - mean) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance);
}
