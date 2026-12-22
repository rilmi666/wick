/**
 * Vercel Serverless API: /api/scan
 * Scan SEMUA pair Binance USD-M Perpetual (multi-timeframe: 1m, 5m, 15m, 1h, 4h, 1d)
 * untuk mendeteksi candle yang jebol keluar Bollinger Bands.
 *
 * Environment Variables di Vercel:
 * - TELEGRAM_BOT_TOKEN : Token bot dari @BotFather
 * - TELEGRAM_CHAT_ID   : Chat ID penerima alert
 * - CRON_SECRET        : Password rahasia untuk endpoint notify=1 (dipanggil cron)
 * - APP_URL            : (Opsional) URL aplikasi chart kamu (default: https://w666.vercel.app)
 */

const FAPI_BASE = "https://fapi.binance.com";
const DEFAULT_APP_URL = "https://w666.vercel.app";
const ALLOWED_INTERVALS = new Set(["1m", "5m", "15m", "30m", "1h", "4h", "1d"]);

function parseBool(val, fallback) {
  if (val === undefined || val === null || val === "") return fallback;
  return val === "1" || val === "true" || val === true;
}

function parseNum(val, fallback, minVal, maxVal) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(maxVal, Math.max(minVal, n));
}

function formatTfLabel(interval) {
  if (interval === "1h") return "1H";
  if (interval === "4h") return "4H";
  if (interval === "1d") return "1D";
  return interval;
}

function calcBollinger(closes, period, stdMult) {
  const window = closes.slice(-period);
  const sma = window.reduce((a, b) => a + b, 0) / period;
  const variance = window.reduce((a, b) => a + (b - sma) ** 2, 0) / period;
  const std = Math.sqrt(variance);
  return {
    sma,
    std,
    lowerBb: sma - stdMult * std,
    upperBb: sma + stdMult * std,
  };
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

async function runInBatches(items, batchSize, worker) {
  const out = [];
  for (let i = 0; i < items.length; i += batchSize) {
    const chunk = items.slice(i, i + batchSize);
    const res = await Promise.allSettled(chunk.map(worker));
    out.push(...res);
  }
  return out;
}

function formatAlertHtml(hit, cfg, appUrl) {
  const coin = hit.symbol.replace(/USDT$/i, "");
  const tfLabel = formatTfLabel(cfg.interval);
  const shortTime =
    cfg.interval === "1d" ? hit.openDate : hit.openTime.slice(0, 5);
  const vol = Math.round(hit.quoteVol).toLocaleString("en-US");
  const cleanAppUrl = (appUrl || DEFAULT_APP_URL).replace(/\/+$/, "");
  const chartUrl = `${cleanAppUrl}/?symbol=${encodeURIComponent(hit.symbol)}&amp;tf=${encodeURIComponent(cfg.interval)}`;

  if (hit.direction === "DOWN") {
    return [
      `🚀 🟢⬇️ ${tfLabel}: <b>${coin}</b>`,
      `🕒 ${shortTime}`,
      `📉 Drop : <b>-${hit.movePct.toFixed(2)}%</b>`,
      `📊 Z-Score : <b>${hit.zScore.toFixed(2)}</b>`,
      `📏 BB: <b>-${hit.outsideBbPct.toFixed(2)}%</b>`,
      `Vol ${tfLabel}: $${vol}`,
      ``,
      `<a href="${chartUrl}">Buka ${coin} di web</a>`,
    ].join("\n");
  }

  return [
    `🚀 🔺 ${tfLabel}: <b>${coin}</b>`,
    `🕒 ${shortTime}`,
    `📈 Pump : <b>+${hit.movePct.toFixed(2)}%</b>`,
    `📊 Z-Score : <b>+${hit.zScore.toFixed(2)}</b>`,
    `📏 BB: <b>+${hit.outsideBbPct.toFixed(2)}%</b>`,
    `Vol ${tfLabel}: $${vol}`,
    ``,
    `<a href="${chartUrl}">Buka ${coin} di web</a>`,
  ].join("\n");
}

function evaluateSymbol(symbol, klines, cfg) {
  if (!Array.isArray(klines) || klines.length < cfg.bbPeriod) {
    return { hits: [], radar: null };
  }

  const curr = klines[klines.length - 1];
  const openTimeMs = Number(curr[0]);
  const openP = Number(curr[1]);
  const highP = Number(curr[2]);
  const lowP = Number(curr[3]);
  const closeP = Number(curr[4]);
  const quoteVol = Number(curr[7]);

  if (openP <= 0 || lowP <= 0 || highP <= 0) return { hits: [], radar: null };

  const closes = klines.map((k) => Number(k[4]));
  const { sma, std, lowerBb, upperBb } = calcBollinger(closes, cfg.bbPeriod, cfg.bbStd);
  if (std <= 0 || lowerBb <= 0 || upperBb <= 0) return { hits: [], radar: null };

  const body = Math.abs(closeP - openP);
  const openTime = formatWibTime(openTimeMs);
  const openDate = new Date(openTimeMs).toLocaleDateString("id-ID", {
    timeZone: "Asia/Jakarta",
    day: "2-digit",
    month: "short",
  });
  const hits = [];

  const zLow = (lowP - sma) / std;
  const zHigh = (highP - sma) / std;
  const downMovePct = ((openP - lowP) / openP) * 100;
  const upMovePct = ((highP - openP) / openP) * 100;
  const downOutsidePct = lowerBb > 0 ? ((lowerBb - lowP) / lowerBb) * 100 : 0;
  const upOutsidePct = upperBb > 0 ? ((highP - upperBb) / upperBb) * 100 : 0;

  if (cfg.enableDown && lowP < lowerBb) {
    const rejectPct = ((closeP - lowP) / lowP) * 100;
    const lowerWick = Math.min(openP, closeP) - lowP;
    const wickToBody = body > 0 ? lowerWick / body : null;

    if (
      zLow <= -cfg.minAbsZ &&
      downOutsidePct >= cfg.minOutsideBbPct &&
      downMovePct >= cfg.minMovePct
    ) {
      hits.push({
        direction: "DOWN",
        symbol,
        interval: cfg.interval,
        openTime,
        openDate,
        extreme: lowP,
        close: closeP,
        sma,
        band: lowerBb,
        zScore: zLow,
        outsideBbPct: downOutsidePct,
        movePct: downMovePct,
        rejectPct,
        wickToBody,
        quoteVol,
      });
    }
  }

  if (cfg.enableUp && highP > upperBb) {
    const rejectPct = ((highP - closeP) / highP) * 100;
    const upperWick = highP - Math.max(openP, closeP);
    const wickToBody = body > 0 ? upperWick / body : null;

    if (
      zHigh >= cfg.minAbsZ &&
      upOutsidePct >= cfg.minOutsideBbPct &&
      upMovePct >= cfg.minMovePct
    ) {
      hits.push({
        direction: "UP",
        symbol,
        interval: cfg.interval,
        openTime,
        openDate,
        extreme: highP,
        close: closeP,
        sma,
        band: upperBb,
        zScore: zHigh,
        outsideBbPct: upOutsidePct,
        movePct: upMovePct,
        rejectPct,
        wickToBody,
        quoteVol,
      });
    }
  }

  const useUp = Math.abs(zHigh) >= Math.abs(zLow) ? zHigh >= 0 : zLow >= 0;
  const chosenZ = Math.abs(zHigh) >= Math.abs(zLow) ? zHigh : zLow;
  const radar = {
    direction: useUp ? "UP" : "DOWN",
    symbol,
    interval: cfg.interval,
    openTime,
    extreme: useUp ? highP : lowP,
    close: closeP,
    sma,
    band: useUp ? upperBb : lowerBb,
    zScore: chosenZ,
    absZ: Math.abs(chosenZ),
    outsideBbPct: useUp ? upOutsidePct : downOutsidePct,
    movePct: useUp ? upMovePct : downMovePct,
    quoteVol,
  };

  return { hits, radar };
}

export default async function handler(req, res) {
  const startedAt = Date.now();
  const q = req.query || {};

  const wantNotify = parseBool(q.notify, false);
  const cronSecret = process.env.CRON_SECRET || "";
  if (wantNotify && cronSecret && q.key !== cronSecret) {
    return res.status(401).json({ ok: false, error: "Invalid CRON_SECRET key" });
  }

  const rawInterval = String(q.interval ?? process.env.INTERVAL ?? "1m").toLowerCase();
  const interval = ALLOWED_INTERVALS.has(rawInterval) ? rawInterval : "1m";

  // topN = 0 berarti scan SEMUA pair USDT-M Perpetual yang memenuhi minVol24h
  const rawTopN = Number(q.topN ?? process.env.TOP_N ?? 0);
  const topN = Number.isFinite(rawTopN) && rawTopN > 0 ? Math.min(600, Math.round(rawTopN)) : 0;

  const cfg = {
    interval,
    bbPeriod: Math.round(parseNum(q.bbPeriod ?? process.env.BB_PERIOD, 20, 5, 50)),
    bbStd: parseNum(q.bbStd ?? process.env.BB_STD, 2.5, 1.0, 5.0),
    minMovePct: parseNum(q.minMovePct ?? process.env.MIN_MOVE_PCT, 2.0, 0.2, 50.0),
    minAbsZ: parseNum(q.minAbsZ ?? process.env.MIN_ABS_Z_SCORE, 4.0, 1.5, 20.0),
    minOutsideBbPct: parseNum(q.minOutsideBbPct ?? process.env.MIN_OUTSIDE_BB_PCT, 0.5, 0.0, 30.0),
    enableDown: parseBool(q.down ?? process.env.ENABLE_DOWN_WICK, true),
    enableUp: parseBool(q.up ?? process.env.ENABLE_UP_WICK, true),
    topN,
    minVol24h: parseNum(q.minVol24h ?? process.env.MIN_24H_QUOTE_VOL, 1_000_000, 0, 1_000_000_000),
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
      .sort(
        (a, b) =>
          Math.abs(Number(b.priceChangePercent || 0)) -
          Math.abs(Number(a.priceChangePercent || 0))
      )
      .map((t) => t.symbol);

    if (cfg.topN > 0) {
      candidates = candidates.slice(0, cfg.topN);
    }

    // Scan dalam batch paralel 80 pair agar cepat & tetap stabil di bawah 10 detik
    const results = await runInBatches(candidates, 80, (symbol) =>
      fetchJson(
        `${FAPI_BASE}/fapi/v1/klines?symbol=${symbol}&interval=${cfg.interval}&limit=${cfg.bbPeriod + 1}`,
        3000
      ).then((klines) => evaluateSymbol(symbol, klines, cfg))
    );

    const hits = [];
    const radarAll = [];
    let failedCount = 0;

    for (const r of results) {
      if (r.status !== "fulfilled") {
        failedCount++;
        continue;
      }
      if (r.value.hits.length) hits.push(...r.value.hits);
      if (r.value.radar) radarAll.push(r.value.radar);
    }

    hits.sort((a, b) => Math.abs(b.zScore) - Math.abs(a.zScore));
    const radar = radarAll.sort((a, b) => b.absZ - a.absZ).slice(0, 12);

    let telegramSent = 0;
    const botToken = process.env.TELEGRAM_BOT_TOKEN || "";
    const chatId = process.env.TELEGRAM_CHAT_ID || "";

    if (wantNotify && botToken && chatId && hits.length > 0) {
      const toSend = hits.slice(0, 5);
      for (const hit of toSend) {
        const ok = await sendTelegram(botToken, chatId, formatAlertHtml(hit, cfg, appUrl));
        if (ok) telegramSent++;
      }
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
      config: cfg,
      hits,
      radar,
      telegramSent,
      telegramConfigured: Boolean(botToken && chatId),
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: err.message || "Scan failed",
      durationMs: Date.now() - startedAt,
    });
  }
}