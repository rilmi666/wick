/**
 * Cloudflare Worker Cron Trigger (Gratis, bisa tiap 1 menit)
 * Menembak endpoint /api/scan milik Vercel secara berkala agar alert Telegram
 * tetap jalan walaupun HP/laptop dimatikan.
 */
export default {
  async scheduled(event, env, ctx) {
    const baseUrl = env.VERCEL_SCAN_URL; // Contoh: https://nama-project.vercel.app/api/scan
    const cronSecret = env.CRON_SECRET || "";
    const url = new URL(baseUrl);
    url.searchParams.set("notify", "1");
    if (cronSecret) {
      url.searchParams.set("key", cronSecret);
    }

    ctx.waitUntil(
      fetch(url.toString(), {
        method: "GET",
        headers: { "User-Agent": "Cloudflare-Cron-WickHunter/1.0" },
      })
        .then(async (res) => {
          const text = await res.text();
          console.log(`[CRON] status=${res.status} body=${text.slice(0, 300)}`);
        })
        .catch((err) => {
          console.error(`[CRON ERROR] ${err.message}`);
        })
    );
  },
};
