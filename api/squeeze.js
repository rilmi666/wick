/**
 * Vercel Serverless API: /api/squeeze
 * Scanner koin Binance USD-M Perpetual yang di TF 1D (atau TF lain)
 * garis Bollinger Bands-nya sedang menyempit / mulai membulat (BB Squeeze),
 * khususnya setelah downtrend — siap dijadikan watchlist untuk pantau wick.
 *
 * Environment Variables di Vercel:
 * - TELEGRAM_BOT_TOKEN : Token bot dari @BotFather (opsional, untuk notify=1)
 * - TELEGRAM_CHAT_ID   : Chat ID penerima alert (opsional, untuk notify=1)
 * - CRON_SECRET        : Password rahasia untuk notify=1
 * - APP_URL            : (Opsional) URL chart (default: https://w666.vercel.app)
 */

const FAPI_BASE = "https://fapi.binance.com";
const DEFAULT_APP_URL = "https://w666.vercel.app";
const ALLOWED_INTERVALS = new Set(["1h", "4h", "1d"]);

function parseBool(val, fallback) {
  if (val === undefined || val === null || val === "") return fallback;
  return val === "1" || val === "true" || val === true;
}

function parseNum(val, fallback, minVal, maxVal) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(maxVal, Math.max(minVal, n));
}

function fmtPrice(p) {
  if (!Number.isFinite(p)) return "-";
  if (p >= 1000) return p.toFixed(2);
  if (p >= 10) return p.toFixed(4);
  if (p >= 1) return p.toFixed(5);
  return p.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
}

function formatWibTime(ms) {
  return new Date(ms).toLocaleTimeString("id-ID", {
    timeZone: "Asia/Jakarta",
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function calcBollingerAt(closes, endIdx, period, stdMult) {
  const window = closes.slice(endIdx - period + 1, endIdx + 1);
  if (window.length < period) return null;
  const sma = window.reduce((a, b) => a + b, 0) / period;
  if (sma <= 0) return null;
  const variance = window.reduce((a, b) => a + (b - sma) ** 2, 0) / period;
  const std = Math.sqrt(variance);
  const upperBb = sma + stdMult * std;
  const lowerBb = sma - stdMult * std;
  const bbwPct = ((upperBb - lowerBb) / sma) * 100;
  return { sma, std, upperBb, lowerBb, bbwPct };
}

async function fetchJson(url, timeoutMs = 4000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function runInBatches(items, batchSize, worker) {
  const out = [];
  for (let i = 0; i < items.length; i += batchSize) {
    const chunk = items.slice(i, i + batchSize);
    const res = await Promise.allSettled(chunk.map(worker));
    out.push(...res);
  }
  return out;
}

async function sendTelegram(botToken, chatId, html) {
  const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: html,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    }),
  });
  return res.ok;
}

function evaluateSqueeze(symbol, klines, cfg) {
  const minNeeded = cfg.bbPeriod + 15;
  if (!Array.isArray(klines) || klines.length < minNeeded) return null;

  const closes = klines.map((k) => Number(k[4]));
  const lastIdx = closes.length - 1;
  const currPrice = closes[lastIdx];
  if (currPrice <= 0) return null;

  // Hitung seri BB untuk 15 candle terakhir
  const series = [];
  const startIdx = Math.max(cfg.bbPeriod - 1, lastIdx - 14);
  for (let i = startIdx; i <= lastIdx; i++) {
    const bb = calcBollingerAt(closes, i, cfg.bbPeriod, cfg.bbStd);
    if (bb) series.push(bb);
  }
  if (series.length < 8) return null;

  const nowBb = series[series.length - 1];
  const prev1Bb = series[series.length - 2];
  const prev3Bb = series[Math.max(0, series.length - 4)];
  const bbwValues = series.map((s) => s.bbwPct);
  const peakBbw = Math.max(...bbwValues);
  const avgBbw = bbwValues.reduce((a, b) => a + b, 0) / bbwValues.length;
  if (peakBbw <= 0 || avgBbw <= 0) return null;

  // Seberapa jauh pita BB sudah menyusut dari puncak 15 candle terakhir
  const shrinkFromPeakPct = ((peakBbw - nowBb.bbwPct) / peakBbw) * 100;
  // Apakah BBW sedang turun (mengecil) dibanding 3 candle lalu?
  const bbwSlopePct = prev3Bb.bbwPct > 0
    ? ((nowBb.bbwPct - prev3Bb.bbwPct) / prev3Bb.bbwPct) * 100
    : 0;
  // Apakah pita bawah sudah mulai melengkung naik / mendatar sementara pita atas turun?
  const lowerSlopePct = prev3Bb.lowerBb > 0
    ? ((nowBb.lowerBb - prev3Bb.lowerBb) / prev3Bb.lowerBb) * 100
    : 0;
  const upperSlopePct = prev3Bb.upperBb > 0
    ? ((nowBb.upperBb - prev3Bb.upperBb) / prev3Bb.upperBb) * 100
    : 0;

  const isRounding =
    upperSlopePct < 0 && lowerSlopePct >= -1.5 && nowBb.bbwPct < prev1Bb.bbwPct * 1.03;

  // Konteks tren 30 candle (atau sejauh data tersedia)
  const refIdx = Math.max(0, lastIdx - 29);
  const refPrice = closes[refIdx];
  const changePct = refPrice > 0 ? ((currPrice - refPrice) / refPrice) * 100 : 0;

  // Filter mode tren
  if (cfg.trend === "down" && currPrice > nowBb.sma * 1.02 && changePct > -3) {
    return null;
  }
  if (cfg.trend === "up" && currPrice < nowBb.sma * 0.98 && changePct < 3) {
    return null;
  }

  // Filter utama squeeze
  if (shrinkFromPeakPct < cfg.minShrinkPct) return null;
  if (nowBb.bbwPct > cfg.maxBbwPct) return null;

  // Skor gabungan: makin menyusut dari puncak, makin tipis BBW, plus bonus membulat
  const score =
    shrinkFromPeakPct * 1.0 +
    (isRounding ? 20 : 0) +
    (bbwSlopePct < 0 ? Math.min(20, Math.abs(bbwSlopePct)) : 0) +
    Math.max(0, 25 - nowBb.bbwPct * 0.8);

  return {
    symbol,
    price: currPrice,
    sma: nowBb.sma,
    upperBb: nowBb.upperBb,
    lowerBb: nowBb.lowerBb,
    bbwPct: nowBb.bbwPct,
    peakBbwPct: peakBbw,
    shrinkFromPeakPct,
    bbwSlopePct,
    lowerSlopePct,
    upperSlopePct,
    isRounding,
    changePct,
    distToLowerPct: currPrice > 0 ? ((currPrice - nowBb.lowerBb) / currPrice) * 100 : 0,
    score,
  };
}

function formatSummaryTelegram(items, cfg, appUrl) {
  const tfLabel = cfg.interval.toUpperCase();
  const cleanAppUrl = (appUrl || DEFAULT_APP_URL).replace(/\/+$/, "");
  const lines = [
    `🎯 <b>RADAR BB SQUEEZE (${tfLabel})</b>`,
    `Filter: Susut ≥ ${cfg.minShrinkPct}% | BBW ≤ ${cfg.maxBbwPct}%`,
    ``,
  ];

  for (const it of items.slice(0, 8)) {
    const coin = it.symbol.replace(/USDT$/i, "");
    const tag = it.isRounding ? "MEMBULAT" : "MENYEMPIT";
    const url = `${cleanAppUrl}/?symbol=${encodeURIComponent(it.symbol)}&amp;tf=${encodeURIComponent(cfg.interval)}`;
    lines.push(
      `• <a href="${url}"><b>${coin}</b></a> [${tag}] BBW ${it.bbwPct.toFixed(1)}% (susut -${it.shrinkFromPeakPct.toFixed(0)}%) | L-BB ${fmtPrice(it.lowerBb)}`
    );
  }
  return lines.join("\n");
}

export default async function handler(req, res) {
  const startedAt = Date.now();
  const q = req.query || {};

  const wantNotify = parseBool(q.notify, false);
  const cronSecret = process.env.CRON_SECRET || "";
  if (wantNotify && cronSecret && q.key !== cronSecret) {
    return res.status(401).json({ ok: false, error: "Invalid CRON_SECRET key" });
  }

  const rawInterval = String(q.interval ?? "1d").toLowerCase();
  const interval = ALLOWED_INTERVALS.has(rawInterval) ? rawInterval : "1d";
  const rawTrend = String(q.trend ?? "down").toLowerCase();
  const trend = ["all", "down", "up"].includes(rawTrend) ? rawTrend : "down";

  const rawTopN = Number(q.topN ?? 0);
  const topN = Number.isFinite(rawTopN) && rawTopN > 0 ? Math.min(600, Math.round(rawTopN)) : 0;

  const cfg = {
    interval,
    trend,
    bbPeriod: Math.round(parseNum(q.bbPeriod, 20, 10, 50)),
    bbStd: parseNum(q.bbStd, 2.0, 1.5, 4.0),
    minShrinkPct: parseNum(q.minShrinkPct, 25, 5, 90),
    maxBbwPct: parseNum(q.maxBbwPct, 45, 3, 200),
    topN,
    minVol24h: parseNum(q.minVol24h, 2_000_000, 0, 1_000_000_000),
  };

  const appUrl = (process.env.APP_URL || DEFAULT_APP_URL).replace(/\/+$/, "");

  try {
    const [info, tickers] = await Promise.all([
      fetchJson(`${FAPI_BASE}/fapi/v1/exchangeInfo`, 3500),
      fetchJson(`${FAPI_BASE}/fapi/v1/ticker/24hr`, 3500),
    ]);

    const activeSet = new Set(
      (info.symbols || [])
        .filter(
          (s) =>
            s.contractType === "PERPETUAL" &&
            s.quoteAsset === "USDT" &&
            s.status === "TRADING"
        )
        .map((s) => s.symbol)
    );

    let candidates = (tickers || [])
      .filter(
        (t) => activeSet.has(t.symbol) && Number(t.quoteVolume || 0) >= cfg.minVol24h
      )
      .sort((a, b) => Number(b.quoteVolume || 0) - Number(a.quoteVolume || 0))
      .map((t) => t.symbol);

    if (cfg.topN > 0) {
      candidates = candidates.slice(0, cfg.topN);
    }

    const results = await runInBatches(candidates, 80, (symbol) =>
      fetchJson(
        `${FAPI_BASE}/fapi/v1/klines?symbol=${symbol}&interval=${cfg.interval}&limit=${cfg.bbPeriod + 18}`,
        3200
      ).then((klines) => evaluateSqueeze(symbol, klines, cfg))
    );

    const items = [];
    let failedCount = 0;
    for (const r of results) {
      if (r.status !== "fulfilled") {
        failedCount++;
        continue;
      }
      if (r.value) items.push(r.value);
    }

    items.sort((a, b) => b.score - a.score);
    const topItems = items.slice(0, 30);

    let telegramSent = 0;
    const botToken = process.env.TELEGRAM_BOT_TOKEN || "";
    const chatId = process.env.TELEGRAM_CHAT_ID || "";
    if (wantNotify && botToken && chatId && topItems.length > 0) {
      const ok = await sendTelegram(
        botToken,
        chatId,
        formatSummaryTelegram(topItems, cfg, appUrl)
      );
      if (ok) telegramSent = 1;
    }

    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({
      ok: true,
      appUrl,
      interval: cfg.interval,
      scannedAt: formatWibTime(Date.now()),
      durationMs: Date.now() - startedAt,
      scannedCount: candidates.length,
      failedCount,
      totalMatches: items.length,
      config: cfg,
      items: topItems,
      telegramSent,
      telegramConfigured: Boolean(botToken && chatId),
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: err.message || "Squeeze scan failed",
      durationMs: Date.now() - startedAt,
    });
  }
}
