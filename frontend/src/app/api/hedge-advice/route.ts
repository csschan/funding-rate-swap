import { NextRequest, NextResponse } from "next/server";
import Anthropic from "@anthropic-ai/sdk";

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// Symbol mapping per exchange
const SYMBOLS: Record<string, Record<string, string>> = {
  SOL: { binance: "SOLUSDT", okx: "SOL-USDT-SWAP", bybit: "SOLUSDT", pacifica: "SOL" },
  BTC: { binance: "BTCUSDT", okx: "BTC-USDT-SWAP", bybit: "BTCUSDT", pacifica: "BTC" },
  ETH: { binance: "ETHUSDT", okx: "ETH-USDT-SWAP", bybit: "ETHUSDT", pacifica: "ETH" },
};

interface RatePoint { rate: number; ts: number; source: string }

export async function GET(req: NextRequest) {
  const symbol = req.nextUrl.searchParams.get("symbol")?.toUpperCase() ?? "SOL";
  const syms = SYMBOLS[symbol];
  if (!syms) return NextResponse.json({ error: "Unknown symbol" }, { status: 400 });

  try {
    // Fetch from all exchanges in parallel
    const [binance, okx, bybit, pacifica] = await Promise.all([
      fetchBinance(syms.binance),
      fetchOKX(syms.okx),
      fetchBybit(syms.bybit),
      fetchPacifica(syms.pacifica),
    ]);

    // Merge and sort by timestamp (all converted to bps/h)
    const allRates = [...binance, ...okx, ...bybit, ...pacifica]
      .sort((a, b) => a.ts - b.ts);

    if (allRates.length < 20) {
      return NextResponse.json({ error: "Not enough data" }, { status: 400 });
    }

    // Per-exchange stats
    const exchangeStats = {
      binance: calcStats(binance),
      okx: calcStats(okx),
      bybit: calcStats(bybit),
      pacifica: calcStats(pacifica),
    };

    // Combined stats
    const rates = allRates.map(r => r.rate);
    const combined = calcStats(allRates)!;
    if (!combined) return NextResponse.json({ error: "No data" }, { status: 400 });

    // Recent trend: last 24h vs prior 24h (using most recent data points)
    const now = Date.now();
    const last24 = allRates.filter(r => r.ts > now - 24 * 3600_000).map(r => r.rate);
    const prior24 = allRates.filter(r => r.ts > now - 48 * 3600_000 && r.ts <= now - 24 * 3600_000).map(r => r.rate);
    const last24Avg = last24.length > 0 ? last24.reduce((a, b) => a + b, 0) / last24.length : combined.mean;
    const prior24Avg = prior24.length > 0 ? prior24.reduce((a, b) => a + b, 0) / prior24.length : combined.mean;
    const momentum = last24Avg - prior24Avg;

    // Cross-exchange spread (current)
    const currentRates = Object.entries(exchangeStats)
      .filter(([_, s]) => s && s.count > 0)
      .map(([name, s]) => ({ name, current: s!.last }));
    const maxCurrent = Math.max(...currentRates.map(r => r.current));
    const minCurrent = Math.min(...currentRates.map(r => r.current));
    const crossSpread = maxCurrent - minCurrent;

    // 7-day cost projections
    const hours = 168;
    const notional = 10000;
    const costAtMean = combined.mean * hours * notional / 10_000;
    const costWorst = (combined.mean + 2 * combined.std) * hours * notional / 10_000;
    const costBest = (combined.mean - 2 * combined.std) * hours * notional / 10_000;

    // Build AI prompt
    const prompt = `You are a DeFi funding rate trading advisor for FundingSwap on Solana.

A user wants to trade ${symbol}-PERP funding rate swap. Here is REAL aggregated data from 4 exchanges:

**Per-Exchange Current Rates (bps/h):**
${currentRates.map(r => `- ${r.name}: ${r.current.toFixed(4)} bps/h`).join("\n")}
- Cross-exchange spread: ${crossSpread.toFixed(4)} bps/h

**Combined Stats (${allRates.length} data points, all exchanges):**
- Mean: ${combined.mean.toFixed(4)} bps/h
- Std Dev: ${combined.std.toFixed(4)} bps/h
- Range: ${combined.min.toFixed(4)} to ${combined.max.toFixed(4)} bps/h
- Negative rate: ${combined.negativeCount}/${allRates.length} (${(combined.negativeCount/allRates.length*100).toFixed(0)}%)

**Momentum:**
- Last 24h avg: ${last24Avg.toFixed(4)} bps/h
- Prior 24h avg: ${prior24Avg.toFixed(4)} bps/h
- Momentum: ${momentum > 0 ? "+" : ""}${momentum.toFixed(4)} bps/h (${momentum > 0 ? "accelerating" : momentum < -0.01 ? "decelerating" : "flat"})

**7-Day Cost Projection per $10k:**
- Best case (mean-2σ): $${costBest.toFixed(2)}
- Average: $${costAtMean.toFixed(2)}
- Worst case (mean+2σ): $${costWorst.toFixed(2)}

**Per-Exchange Detail:**
${Object.entries(exchangeStats).filter(([_,s]) => s && s.count > 0).map(([name, s]) =>
  `- ${name}: mean=${s!.mean.toFixed(4)}, std=${s!.std.toFixed(4)}, range=[${s!.min.toFixed(4)}, ${s!.max.toFixed(4)}], negative=${s!.negativeCount}/${s!.count}`
).join("\n")}

Give SPECIFIC, ACTIONABLE advice in this JSON format:
{
  "signal": "lock" or "wait" or "partial",
  "title": "one-line action (under 8 words)",
  "direction": "FixedPayer" or "FloatingPayer",
  "suggestedRate": <number: max fixed rate in bps/h>,
  "suggestedDuration": "7d" or "14d" or "30d",
  "hedgePercent": <number: 0-100>,
  "analysis": "2-3 sentences referencing specific data. What pattern do you see across exchanges? What does the momentum tell us?",
  "action": "1 sentence: exactly what to enter — direction, rate, duration, amount."
}

Rules:
- suggestedRate for FixedPayer: set near the mean rate. Too high = overpaying, too low = won't fill.
- If negative rates are >20%, suggest partial hedge or FloatingPayer — user gets paid during negative periods.
- If cross-exchange spread is wide, mention the arbitrage opportunity.
- If momentum is strongly positive, urgency to lock. If negative, suggest waiting.
- Duration: high volatility → shorter (7d), stable → longer (30d).`;

    const response = await client.messages.create({
      model: "claude-haiku-4-5-20251001",
      max_tokens: 500,
      messages: [{ role: "user", content: prompt }],
    });

    const text = response.content[0].type === "text" ? response.content[0].text : "";
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      return NextResponse.json({ error: "Failed to parse AI response" }, { status: 500 });
    }
    const advice = JSON.parse(jsonMatch[0]);

    return NextResponse.json({
      advice,
      stats: {
        ...combined,
        totalPoints: allRates.length,
        last24Avg,
        prior24Avg,
        momentum,
        crossSpread,
        costAtMean,
        costWorst,
        costBest,
      },
      exchanges: Object.fromEntries(
        Object.entries(exchangeStats)
          .filter(([_, s]) => s && s.count > 0)
          .map(([name, s]) => [name, { mean: s!.mean, last: s!.last, count: s!.count }])
      ),
    }, {
      headers: { "Cache-Control": "private, max-age=60" },
    });
  } catch (err: any) {
    console.error("Hedge advice error:", err.message);
    return NextResponse.json({ error: err.message || "Analysis failed" }, { status: 500 });
  }
}

// ── Exchange Fetchers ──

async function fetchBinance(symbol: string): Promise<RatePoint[]> {
  try {
    const res = await fetch(`https://fapi.binance.com/fapi/v1/fundingRate?symbol=${symbol}&limit=100`);
    if (!res.ok) return [];
    const data = await res.json();
    return data.map((item: any) => ({
      rate: Number(item.fundingRate) * 10000 / 8, // bps/8h → bps/h
      ts: item.fundingTime,
      source: "binance",
    }));
  } catch { return []; }
}

async function fetchOKX(instId: string): Promise<RatePoint[]> {
  try {
    const res = await fetch(`https://www.okx.com/api/v5/public/funding-rate-history?instId=${instId}&limit=100`);
    if (!res.ok) return [];
    const data = (await res.json()).data ?? [];
    return data.map((item: any) => ({
      rate: Number(item.fundingRate) * 10000 / 8,
      ts: Number(item.fundingTime),
      source: "okx",
    }));
  } catch { return []; }
}

async function fetchBybit(symbol: string): Promise<RatePoint[]> {
  try {
    const res = await fetch(`https://api.bybit.com/v5/market/funding/history?category=linear&symbol=${symbol}&limit=100`);
    if (!res.ok) return [];
    const data = (await res.json()).result?.list ?? [];
    return data.map((item: any) => ({
      rate: Number(item.fundingRate) * 10000 / 8,
      ts: Number(item.fundingRateTimestamp),
      source: "bybit",
    }));
  } catch { return []; }
}

async function fetchPacifica(symbol: string): Promise<RatePoint[]> {
  try {
    const res = await fetch(`https://api.pacifica.fi/api/v1/funding_rate/history?symbol=${symbol}`);
    if (!res.ok) return [];
    const data = (await res.json()).data ?? [];
    return data
      .filter((item: any) => !(item.symbol ?? "").includes("-"))
      .map((item: any) => ({
        rate: Number(item.funding_rate) * 10000, // already per hour
        ts: item.created_at,
        source: "pacifica",
      }));
  } catch { return []; }
}

// ── Stats Helper ──

function calcStats(points: RatePoint[]): {
  mean: number; std: number; min: number; max: number;
  negativeCount: number; count: number; last: number;
} | null {
  if (points.length === 0) return null;
  const rates = points.map(p => p.rate);
  const n = rates.length;
  const mean = rates.reduce((a, b) => a + b, 0) / n;
  const std = n > 1 ? Math.sqrt(rates.reduce((s, r) => s + (r - mean) ** 2, 0) / (n - 1)) : 0;
  return {
    mean,
    std,
    min: Math.min(...rates),
    max: Math.max(...rates),
    negativeCount: rates.filter(r => r < 0).length,
    count: n,
    last: rates[rates.length - 1],
  };
}
