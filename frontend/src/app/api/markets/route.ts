import { NextResponse } from "next/server";
import { Connection, PublicKey } from "@solana/web3.js";
import { fetchPacificaFull } from "@/lib/funding";

const MAINNET_RPC = "https://api.mainnet-beta.solana.com";

// Jupiter Perps custody accounts (for arbitrage comparison)
const JUPITER_CUSTODIES: Record<string, string> = {
  SOL: "7xS2gz2bTp3fwCC7knJvUWTEU9Tycczu6VhJYKgi1wdz",
  ETH: "AQCGyheWPLeo6Qp9WpYS9m3Qj479t7R636N9ey1rEjEn",
  BTC: "5Pv3gM9JrFFH883SWAhvJC9RPYmo8UNxuFtv5bMMALkm",
};

const JUMP_RATE_OFFSETS = {
  minRateBps: 352,
  maxRateBps: 360,
  targetRateBps: 368,
  targetUtilization: 376,
};

const SYMBOLS = ["SOL", "ETH", "BTC"];

const MARKETS = [
  { name: "SOL-PERP", symbol: "SOL", fundingSource: "Jupiter", fundingInterval: "1h" },
  { name: "ETH-PERP", symbol: "ETH", fundingSource: "Jupiter", fundingInterval: "1h" },
  { name: "BTC-PERP", symbol: "BTC", fundingSource: "Pacifica", fundingInterval: "1h" },
];

export async function GET() {
  const conn = new Connection(MAINNET_RPC, "confirmed");

  // Fetch real rates from both platforms in parallel
  const [pacificaFull, jupiterRates] = await Promise.all([
    fetchPacificaFull(),
    fetchJupiterRates(conn),
  ]);

  // Use Pacifica real rates as primary (they have real-time API data)
  const markets = MARKETS.map((m) => {
    const pac = pacificaFull[m.symbol];
    const jupRate = jupiterRates[m.symbol] ?? null;
    const rate = pac?.funding ?? jupRate ?? 0.1;
    return {
      name: m.name,
      symbol: m.symbol,
      fundingRate: rate,
      nextFundingRate: pac?.nextFunding ?? rate,
      markPrice: pac?.markPrice ?? 0,
      fundingSource: pac ? "Pacifica" : "Jupiter",
      fundingInterval: "1h",
    };
  });

  // Cross-platform rate comparison for arbitrage
  const arbitrage = SYMBOLS.map((symbol) => {
    const jup = jupiterRates[symbol] ?? null;
    const pac = pacificaFull[symbol]?.funding ?? null;
    return {
      symbol,
      jupiter: jup,
      pacifica: pac,
      spread: (jup != null && pac != null) ? Math.abs(jup - pac) : null,
      higher: (jup != null && pac != null) ? (jup > pac ? "Jupiter" : "Pacifica") : null,
    };
  });

  return NextResponse.json({ markets, arbitrage }, {
    headers: { "Cache-Control": "public, s-maxage=30, stale-while-revalidate=60" },
  });
}

/**
 * Jupiter borrow rates estimated from on-chain custody jump rate model.
 * Uses assumed 65% utilization (actual utilization requires deeper custody deserialization).
 * These are ESTIMATES — used for arbitrage comparison only, not as primary rate.
 */
async function fetchJupiterRates(conn: Connection): Promise<Record<string, number>> {
  const rates: Record<string, number> = {};
  try {
    const keys = SYMBOLS.map((s) => new PublicKey(JUPITER_CUSTODIES[s]));
    const accounts = await conn.getMultipleAccountsInfo(keys);

    SYMBOLS.forEach((symbol, i) => {
      const info = accounts[i];
      if (!info || info.data.length < 400) return;

      const view = new DataView(info.data.buffer, info.data.byteOffset, info.data.byteLength);
      const minRate = Number(view.getBigUint64(JUMP_RATE_OFFSETS.minRateBps, true));
      const maxRate = Number(view.getBigUint64(JUMP_RATE_OFFSETS.maxRateBps, true));
      const targetRate = Number(view.getBigUint64(JUMP_RATE_OFFSETS.targetRateBps, true));
      const targetUtil = Number(view.getBigUint64(JUMP_RATE_OFFSETS.targetUtilization, true)) / 1e9;

      const utilization = 0.65; // estimated

      let yearlyBps: number;
      if (utilization <= targetUtil) {
        yearlyBps = minRate + (targetRate - minRate) * utilization / targetUtil;
      } else {
        yearlyBps = targetRate + (maxRate - targetRate) * (utilization - targetUtil) / (1 - targetUtil);
      }

      rates[symbol] = yearlyBps / 8760;
    });
  } catch {
    // fallback
  }
  return rates;
}
