/**
 * Vercel Serverless API: /api/scan
 * Scan koin Binance USD-M Futures (1m) untuk wick outlier di luar Bollinger Bands.
 *
 * Environment Variables di Vercel (opsional, tapi disarankan untuk Telegram & keamanan):
 * - TELEGRAM_BOT_TOKEN : Token bot dari @BotFather
 * - TELEGRAM_CHAT_ID   : Chat ID penerima alert
 * - CRON_SECRET        : Password rahasia untuk endpoint notify=1 (dipanggil cron)
 */

const FAPI_BASE = "https://fapi.binance.com";

function parseBool(val, fallback) {
  if (val === undefined || val === null || val === "") return fallback;
  return val === "1" || val === "true" || val === true;
}

function parseNum(val, fallback, minVal, maxVal) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(maxVal, Math.max(minVal, n));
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

async function fetchJson(url, timeoutMs = 4500) {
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

function formatAlertHtml(hit, cfg) {
  const w2b = hit.wickToBody === null ? "inf" : `${hit.wickToBody.toFixed(2)}x`;
  const url = `https://www.binance.com/en/futures/${hit.symbol}`;

  if (hit.direction === "DOWN") {
    return [
      `🚨 <b>WICK BAWAH (LONG) 1m: #${hit.symbol}</b>`,
      `🕒 Candle: ${hit.openTime} WIB`,
      `📉 Drop (Open → Low): <b>-${hit.movePct.toFixed(2)}%</b>`,
      `📊 Z-Score Low: <b>${hit.zScore.toFixed(2)}</b> (BB ${cfg.bbPeriod}, ${cfg.bbStd})`,
      `📏 Di bawah Lower BB: <b>-${hit.outsideBbPct.toFixed(2)}%</b>`,
      `🔁 Bounce dari Low: <b>+${hit.rejectPct.toFixed(2)}%</b> | Wick/Body: ${w2b}`,
      ``,
      `• Low: <code>${fmtPrice(hit.extreme)}</code>`,
      `• Now: <code>${fmtPrice(hit.close)}</code>`,
      `• Lower BB: <code>${fmtPrice(hit.band)}</code>`,
      `• SMA${cfg.bbPeriod}: <code>${fmtPrice(hit.sma)}</code>`,
      `• Vol 1m: $${Math.round(hit.quoteVol).toLocaleString("en-US")}`,
      ``,
      `<a href="${url}">Buka ${hit.symbol} di Binance Futures</a>`,
    ].join("\n");
  }

  return [
    `🚀 <b>WICK ATAS (SHORT) 1m: #${hit.symbol}</b>`,
    `🕒 Candle: ${hit.openTime} WIB`,
    `📈 Pump (Open → High): <b>+${hit.movePct.toFixed(2)}%</b>`,
    `📊 Z-Score High: <b>+${hit.zScore.toFixed(2)}</b> (BB ${cfg.bbPeriod}, ${cfg.bbStd})`,
    `📏 Di atas Upper BB: <b>+${hit.outsideBbPct.toFixed(2)}%</b>`,
    `🔁 Reject dari High: <b>-${hit.rejectPct.toFixed(2)}%</b> | Wick/Body: ${w2b}`,
    ``,
    `• High: <code>${fmtPrice(hit.extreme)}</code>`,
    `• Now: <code>${fmtPrice(hit.close)}</code>`,
    `• Upper BB: <code>${fmtPrice(hit.band)}</code>`,
    `• SMA${cfg.bbPeriod}: <code>${fmtPrice(hit.sma)}</code>`,
    `• Vol 1m: $${Math.round(hit.quoteVol).toLocaleString("en-US")}`,
    ``,
    `<a href="${url}">Buka ${hit.symbol} di Binance Futures</a>`,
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
        openTime,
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
        openTime,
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

  // Pilih sisi yang paling ekstrem untuk daftar Radar
  const useDown = Math.abs(zLow) >= Math.abs(zHigh);
  const radar = {
    direction: useDown ? "DOWN" : "UP",
    symbol,
    openTime,
    extreme: useDown ? lowP : highP,
    close: closeP,
    sma,
    band: useDown ? lowerBb : upperBb,
    zScore: useDown ? zLow : zHigh,
    absZ: useDown ? Math.abs(zLow) : Math.abs(zHigh),
    outsideBbPct: useDown ? downOutsidePct : upOutsidePct,
    movePct: useDown ? downMovePct : upMovePct,
    quoteVol,
  };

  return { hits, radar };
}

export default async function handler(req, res) {
  const startedAt = Date.now();
  const q = req.query || {};

  // Proteksi opsional untuk mode notify=1 (dipanggil cron)
  const wantNotify = parseBool(q.notify, false);
  const cronSecret = process.env.CRON_SECRET || "";
  if (wantNotify && cronSecret && q.key !== cronSecret) {
    return res.status(401).json({ ok: false, error: "Invalid CRON_SECRET key" });
  }

  const cfg = {
    bbPeriod: Math.round(parseNum(q.bbPeriod ?? process.env.BB_PERIOD, 20, 5, 50)),
    bbStd: parseNum(q.bbStd ?? process.env.BB_STD, 2.5, 1.0, 5.0),
    minMovePct: parseNum(q.minMovePct ?? process.env.MIN_MOVE_PCT, 2.0, 0.2, 50.0),
    minAbsZ: parseNum(q.minAbsZ ?? process.env.MIN_ABS_Z_SCORE, 4.0, 1.5, 20.0),
    minOutsideBbPct: parseNum(q.minOutsideBbPct ?? process.env.MIN_OUTSIDE_BB_PCT, 0.5, 0.0, 30.0),
    enableDown: parseBool(q.down ?? process.env.ENABLE_DOWN_WICK, true),
    enableUp: parseBool(q.up ?? process.env.ENABLE_UP_WICK, true),
    topN: Math.round(parseNum(q.topN ?? process.env.TOP_N, 60, 10, 100)),
    minVol24h: parseNum(q.minVol24h ?? process.env.MIN_24H_QUOTE_VOL, 1_000_000, 0, 1_000_000_000),
  };

  try {
    // 1. Ambil info pair aktif & ticker 24h secara paralel (2 request total)
    const [info, tickers] = await Promise.all([
      fetchJson(`${FAPI_BASE}/fapi/v1/exchangeInfo`, 4000),
      fetchJson(`${FAPI_BASE}/fapi/v1/ticker/24hr`, 4000),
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

    // Pre-filter: pilih Top N koin USDT-M paling fluktuatif/aktif agar aman <10 detik
    const candidates = (tickers || [])
      .filter(
        (t) => activeSet.has(t.symbol) && Number(t.quoteVolume || 0) >= cfg.minVol24h
      )
      .sort(
        (a, b) =>
          Math.abs(Number(b.priceChangePercent || 0)) -
          Math.abs(Number(a.priceChangePercent || 0))
      )
      .slice(0, cfg.topN)
      .map((t) => t.symbol);

    // 2. Scan kline 1m secara paralel
    const results = await Promise.allSettled(
      candidates.map((symbol) =>
        fetchJson(
          `${FAPI_BASE}/fapi/v1/klines?symbol=${symbol}&interval=1m&limit=${cfg.bbPeriod + 1}`,
          3800
        ).then((klines) => evaluateSymbol(symbol, klines, cfg))
      )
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

    // 3. Kirim alert Telegram jika notify=1 dan token sudah di-set
    let telegramSent = 0;
    const botToken = process.env.TELEGRAM_BOT_TOKEN || "";
    const chatId = process.env.TELEGRAM_CHAT_ID || "";

    if (wantNotify && botToken && chatId && hits.length > 0) {
      // Batasi maksimal 5 alert per putaran cron agar tidak spam
      const toSend = hits.slice(0, 5);
      for (const hit of toSend) {
        const ok = await sendTelegram(botToken, chatId, formatAlertHtml(hit, cfg));
        if (ok) telegramSent++;
      }
    }

    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({
      ok: true,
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
