"use client";

import { useEffect, useState } from "react";

export interface AiTradeParams {
  direction: "FixedPayer" | "FloatingPayer";
  rate: number;        // bps/h
  durationLabel: string; // "7d" | "14d" | "30d"
  hedgePercent: number;
}

interface Props {
  symbol: string;
  currentRate: number;
  impliedFixedRate: number;
  history: { rate: number }[];
  onApply?: (params: AiTradeParams) => void;
}

interface Stats {
  mean: number;
  std: number;
  min: number;
  max: number;
  negativeCount: number;
  count: number;
  last: number;
  totalPoints: number;
  last24Avg: number;
  prior24Avg: number;
  momentum: number;
  crossSpread: number;
  costAtMean: number;
  costWorst: number;
  costBest: number;
}

interface AiAdvice {
  signal: "lock" | "wait" | "partial";
  title: string;
  direction: "FixedPayer" | "FloatingPayer";
  suggestedRate: number;
  suggestedDuration: string;
  hedgePercent: number;
  analysis: string;
  action: string;
}

interface ExchangeInfo {
  mean: number;
  last: number;
  count: number;
}

const SIGNAL_STYLES: Record<string, { bg: string; border: string; text: string }> = {
  lock:    { bg: "bg-green-900/20", border: "border-green-800/50", text: "text-green-400" },
  wait:    { bg: "bg-yellow-900/20", border: "border-yellow-800/50", text: "text-yellow-400" },
  partial: { bg: "bg-blue-900/20", border: "border-blue-800/50", text: "text-blue-400" },
};

const EXCHANGE_COLORS: Record<string, string> = {
  binance: "text-yellow-400",
  okx: "text-white",
  bybit: "text-orange-400",
  pacifica: "text-cyan-400",
};

export function HedgeAdvisor({ symbol, onApply }: Props) {
  const [stats, setStats] = useState<Stats | null>(null);
  const [advice, setAdvice] = useState<AiAdvice | null>(null);
  const [exchanges, setExchanges] = useState<Record<string, ExchangeInfo>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    setLoading(true);
    setError("");
    fetch(`/api/hedge-advice?symbol=${symbol}`)
      .then((res) => res.ok ? res.json() : res.json().then(e => { throw new Error(e.error); }))
      .then((data) => {
        setStats(data.stats);
        setAdvice(data.advice);
        setExchanges(data.exchanges ?? {});
      })
      .catch((err) => setError(err.message || "Failed to load"))
      .finally(() => setLoading(false));
  }, [symbol]);

  if (loading) {
    return (
      <div className="rounded-xl border border-gray-800 bg-gray-950 p-5">
        <div className="flex items-center gap-2">
          <div className="w-3 h-3 border-2 border-gray-600 border-t-gray-300 rounded-full animate-spin" />
          <span className="text-sm text-gray-500">
            Fetching {symbol} funding rates from Binance, OKX, Bybit, Pacifica...
          </span>
        </div>
      </div>
    );
  }

  if (error || !stats || !advice) {
    return (
      <div className="rounded-xl border border-gray-800 bg-gray-950 p-5">
        <p className="text-xs text-red-400">{error || "Analysis unavailable"}</p>
      </div>
    );
  }

  const style = SIGNAL_STYLES[advice.signal] ?? SIGNAL_STYLES.partial;

  return (
    <div className={`rounded-xl border p-5 ${style.bg} ${style.border}`}>
      {/* Header */}
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-2">
          <div className="w-5 h-5 rounded-full bg-gray-800 flex items-center justify-center">
            <span className="text-[10px]">AI</span>
          </div>
          <h3 className="text-sm font-semibold text-gray-300">Hedge Advisor</h3>
          <span className="text-[10px] text-gray-600">powered by Claude · {stats.totalPoints} data points</span>
        </div>
        <span className={`text-xs font-medium px-2 py-0.5 rounded ${style.bg} ${style.text} border ${style.border}`}>
          {advice.title}
        </span>
      </div>

      {/* Live rates from each exchange */}
      <div className="flex flex-wrap gap-2 mb-4">
        {Object.entries(exchanges).map(([name, info]) => (
          <span key={name} className="text-[10px] px-1.5 py-0.5 rounded bg-gray-800 border border-gray-700">
            <span className={EXCHANGE_COLORS[name] ?? "text-gray-400"}>{name}</span>
            {" "}<span className="text-gray-300 font-mono">{info.last.toFixed(4)}</span>
            <span className="text-gray-600"> bps/h</span>
          </span>
        ))}
        {stats.crossSpread > 0.01 && (
          <span className="text-[10px] px-1.5 py-0.5 rounded bg-yellow-900/30 text-yellow-400 border border-yellow-800/50">
            Cross-exchange spread: {stats.crossSpread.toFixed(4)} bps
          </span>
        )}
      </div>

      {/* Aggregated market stats */}
      <div className="grid grid-cols-5 gap-2 mb-4">
        <StatBox label="Mean" value={stats.mean.toFixed(4)} unit="bps/h" />
        <StatBox label="Volatility" value={stats.std.toFixed(4)} unit="σ"
          color={stats.std > 0.08 ? "text-red-400" : stats.std > 0.04 ? "text-yellow-400" : "text-green-400"} />
        <StatBox label="Range" value={`${stats.min.toFixed(2)}~${stats.max.toFixed(2)}`} />
        <StatBox label="Negative" value={`${stats.negativeCount}/${stats.count}`}
          color={stats.negativeCount > stats.count * 0.2 ? "text-yellow-400" : "text-gray-400"} />
        <StatBox label="Momentum" value={`${stats.momentum > 0 ? "+" : ""}${stats.momentum.toFixed(4)}`}
          color={stats.momentum > 0.01 ? "text-red-400" : stats.momentum < -0.01 ? "text-green-400" : "text-gray-400"} />
      </div>

      {/* 7-day cost projection */}
      <div className="mb-4 p-3 bg-gray-900/50 rounded-lg border border-gray-800">
        <div className="text-[10px] text-gray-500 uppercase mb-2">
          7-Day Funding Cost · $10k {symbol} Position · Based on {stats.totalPoints} records across 4 exchanges
        </div>
        <div className="grid grid-cols-3 gap-3">
          <div>
            <div className="text-[10px] text-gray-500">Best case (mean−2σ)</div>
            <div className={`text-sm font-mono ${stats.costBest < 0 ? "text-green-400" : "text-white"}`}>
              ${stats.costBest.toFixed(2)}
            </div>
            {stats.costBest < 0 && <div className="text-[10px] text-green-500">You get paid</div>}
          </div>
          <div>
            <div className="text-[10px] text-gray-500">Average</div>
            <div className="text-sm font-mono text-white">${stats.costAtMean.toFixed(2)}</div>
          </div>
          <div>
            <div className="text-[10px] text-gray-500">Worst case (mean+2σ)</div>
            <div className="text-sm font-mono text-red-400">${stats.costWorst.toFixed(2)}</div>
          </div>
        </div>
      </div>

      {/* AI recommendation */}
      <div className={`p-4 rounded-lg border ${style.border} ${style.bg} mb-3`}>
        <p className="text-sm text-gray-200 leading-relaxed mb-3">{advice.analysis}</p>

        {/* Specific trade params */}
        <div className="p-3 bg-gray-900/80 rounded-lg border border-gray-700">
          <div className="text-[10px] text-gray-500 uppercase mb-2">Recommended Trade</div>
          <div className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs">
            <div className="flex justify-between">
              <span className="text-gray-400">Direction</span>
              <span className={advice.direction === "FixedPayer" ? "text-indigo-400" : "text-green-400"}>
                {advice.direction === "FixedPayer" ? "Fixed Payer (Hedge)" : "Floating Payer (Yield)"}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-gray-400">Max Rate</span>
              <span className="text-white font-mono">{advice.suggestedRate.toFixed(4)} bps/h</span>
            </div>
            <div className="flex justify-between">
              <span className="text-gray-400">Duration</span>
              <span className="text-white">{advice.suggestedDuration}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-gray-400">Hedge %</span>
              <span className="text-white">{advice.hedgePercent}% of position</span>
            </div>
          </div>
        </div>

        <p className="text-xs text-gray-400 mt-3 leading-relaxed">{advice.action}</p>

        {onApply && (
          <button
            onClick={() => onApply({
              direction: advice.direction,
              rate: advice.suggestedRate,
              durationLabel: advice.suggestedDuration,
              hedgePercent: advice.hedgePercent,
            })}
            className="mt-3 w-full py-2.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-medium transition-colors"
          >
            Apply to Trade →
          </button>
        )}
      </div>

      <div className="text-[10px] text-gray-600 text-right">
        Real-time data: Binance + OKX + Bybit + Pacifica · AI advisory only
      </div>
    </div>
  );
}

function StatBox({ label, value, unit, color }: { label: string; value: string; unit?: string; color?: string }) {
  return (
    <div className="text-center p-2 bg-gray-900/50 rounded-lg">
      <div className="text-[10px] text-gray-500">{label}</div>
      <div className={`text-xs font-mono font-medium mt-0.5 ${color ?? "text-white"}`}>
        {value}{unit && <span className="text-gray-500 ml-0.5">{unit}</span>}
      </div>
    </div>
  );
}
