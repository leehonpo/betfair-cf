export async function onRequestGet(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const matchId = (url.searchParams.get("id") || "").replace(/\D/g, "");

  if (!matchId) {
    return json({ ok: false, error: "請提供有效的賽事 ID（例如 5104878）" }, 400);
  }

  let rawText = "";
  let source = "none";

  // 1. 優先走你設定的外部 JSON/文字轉發端點（選填，最穩）
  if (env.FEED_ENDPOINT) {
    try {
      const feedUrl = env.FEED_ENDPOINT.replace("{id}", encodeURIComponent(matchId));
      const res = await fetch(feedUrl, { headers: { "Accept": "application/json, text/plain" } });
      if (res.ok) {
        const ct = res.headers.get("content-type") || "";
        if (ct.includes("application/json")) {
          const data = await res.json();
          rawText = data.rawText || data.text || "";
        } else {
          rawText = await res.text();
        }
        if (rawText) source = "feed_endpoint";
      }
    } catch (_) {}
  }

  // 2. Fallback：直接向 7M 請求（多數情況會因動態載入或反爬只拿到表頭）
  if (!rawText) {
    const target = `https://www.7m.hk/football/betfair-trading/details/${matchId}`;
    try {
      const res = await fetch(target, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
          "Referer": "https://www.7m.hk/",
          "Accept-Language": "zh-HK,zh;q=0.9,en;q=0.8",
        },
      });
      const html = await res.text();
      rawText = html.replace(/<[^>]+>/g, " ");
      source = "7m_direct";
    } catch (err) {
      return json({ ok: false, error: `抓取失敗：${err.message}` }, 502);
    }
  }

  const rows = parseBetfairText(rawText);
  if (!rows.length) {
    return json({
      ok: false,
      matchId,
      source,
      error: "此 ID 未取得完整時間序列明細（7M 動態載入或擋機房 IP）。請設定 FEED_ENDPOINT 供稿，或改用貼上明細模式。",
    }, 422);
  }

  const result = analyzeMatch(matchId, rows);
  return json({ ok: true, matchId, source, ...result });
}

function json(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function parseBetfairText(rawText) {
  const regex = /((?:\d{4}-)?\d{2}-\d{2}\s+\d{2}:\d{2})\s+([\d.]+)\s+([\d,]+)\s+([\d,-]+)\s+([\d.]+)\s+([\d,]+)\s+([\d,-]+)\s+([\d.]+)\s+([\d,]+)\s+([\d,-]+)/g;
  const rows = [];
  const num = s => parseFloat(String(s).replace(/,/g, ""));
  let m;
  while ((m = regex.exec(rawText)) !== null) {
    rows.push({
      time: m[1],
      hOdds: num(m[2]), hVol: num(m[3]),
      dOdds: num(m[5]), dVol: num(m[6]),
      aOdds: num(m[8]), aVol: num(m[9]),
    });
  }
  rows.sort((a, b) => a.time.localeCompare(b.time));
  return rows;
}

function emaLast(values, span) {
  const k = 2 / (span + 1);
  let ema = values[0];
  for (let i = 1; i < values.length; i++) ema = values[i] * k + ema * (1 - k);
  return ema;
}

function calcRsi(prices, period = 14) {
  if (prices.length < 2) return 50;
  const actual = Math.min(period, Math.max(5, Math.floor(prices.length / 3)));
  const alpha = 1 / actual;
  let gain = 0, loss = 0;
  for (let i = 1; i < prices.length; i++) {
    const delta = prices[i] - prices[i - 1];
    const g = Math.max(0, delta);
    const l = Math.max(0, -delta);
    if (i === 1) { gain = g; loss = l; }
    else { gain = alpha * g + (1 - alpha) * gain; loss = alpha * l + (1 - alpha) * loss; }
  }
  if (loss === 0) return gain === 0 ? 50 : 100;
  return 100 - (100 / (1 + gain / loss));
}

function analyzeOption(rows, name, pKey, vKey, totalLatestVol) {
  const prices = rows.map(r => r[pKey]);
  const vols = rows.map(r => r[vKey]);
  const n = rows.length;
  const currOdds = prices[n - 1];
  const initOdds = prices[0];
  const currVol = vols[n - 1];

  const volDelta = vols.map((v, i) => (i === 0 ? 0 : Math.max(0, v - vols[i - 1])));
  const totalDelta = volDelta.reduce((a, b) => a + b, 0);

  let vwap = currOdds, stdDev = 0;
  if (totalDelta > 0) {
    vwap = prices.reduce((acc, p, i) => acc + p * volDelta[i], 0) / totalDelta;
    const variance = prices.reduce((acc, p, i) => acc + Math.pow(p - vwap, 2) * volDelta[i], 0) / totalDelta;
    stdDev = Math.sqrt(variance);
  }

  const tailN = Math.max(2, Math.min(5, Math.floor(n / 10)));
  const posVols = volDelta.filter(v => v > 0);
  const avgVol = posVols.length ? posVols.reduce((a, b) => a + b, 0) / posVols.length : 1;
  const recentVol = volDelta.slice(-tailN).reduce((a, b) => a + b, 0) / tailN;
  const rvol = recentVol / avgVol;

  const cvdDelta = volDelta.map((vd, i) => {
    if (i === 0) return 0;
    const diff = prices[i] - prices[i - 1];
    return vd * (diff < 0 ? 1 : diff > 0 ? -1 : 0);
  });
  const netCvd = cvdDelta.reduce((a, b) => a + b, 0);
  const recentCvd = cvdDelta.slice(-Math.max(5, Math.floor(n / 3))).reduce((a, b) => a + b, 0);

  let anchorIdx = 0;
  for (let i = 1; i < volDelta.length; i++) if (volDelta[i] > volDelta[anchorIdx]) anchorIdx = i;
  let avwap = vwap;
  const subV = volDelta.slice(anchorIdx);
  const subSum = subV.reduce((a, b) => a + b, 0);
  if (subSum > 0) {
    avwap = prices.slice(anchorIdx).reduce((acc, p, i) => acc + p * subV[i], 0) / subSum;
  }

  const isGolden = vwap > 0 ? Math.abs(vwap - avwap) / vwap * 100 <= 1.2 : false;
  const upper2sd = vwap + 2 * stdDev;
  const lower2sd = Math.max(1.01, vwap - 2 * stdDev);
  const emaFast = emaLast(prices, Math.max(4, Math.min(9, Math.floor(n / 4))));
  const emaSlow = emaLast(prices, Math.max(10, Math.min(20, Math.floor(n / 2))));
  const width = upper2sd - lower2sd;
  const spacePct = width > 0 ? Math.max(0, (currOdds - lower2sd) / width * 100) : 50;
  const rsi = calcRsi(prices, 14);

  const c1 = n >= 10 && totalLatestVol >= 150000;
  const c2 = currOdds <= vwap && emaFast <= emaSlow && recentCvd > 0;
  const c3 = isGolden || (avwap > 0 && Math.abs(currOdds - avwap) / avwap * 100 <= 1.5);
  const c4 = (rvol < 1.5 && currOdds <= vwap) || (rvol >= 1.5 && currOdds <= emaFast);
  const c5 = spacePct >= 10 && currOdds > lower2sd;
  const checks = [c1, c2, c3, c4, c5];
  const score = checks.reduce((a, b) => a + (b ? 1 : 0), 0);

  const volShare = totalLatestVol > 0 ? currVol / totalLatestVol : 0;
  const isDist = currOdds > vwap && netCvd < 0 && volShare > 0.42;
  const signalType = isDist ? "機構派發" : score >= 4 ? "高勝率順勢" : (c2 && !c5 ? "通道邊界過濾" : "觀望");

  return {
    name, initOdds, currOdds, vwap, avwap, isGolden,
    rvol, rsi, spacePct, netCvd, recentCvd, score, signalType, checks,
  };
}

function analyzeMatch(matchId, rows) {
  const first = rows[0], latest = rows[rows.length - 1];
  const totalVol = latest.hVol + latest.dVol + latest.aVol;
  const options = [
    analyzeOption(rows, "主勝", "hOdds", "hVol", totalVol),
    analyzeOption(rows, "平局", "dOdds", "dVol", totalVol),
    analyzeOption(rows, "客勝", "aOdds", "aVol", totalVol),
  ];
  const highNames = options.filter(o => o.score >= 4).map(o => o.name);
  const hasDrawConflict = highNames.length >= 2 && highNames.includes("平局") && (highNames.includes("主勝") || highNames.includes("客勝"));
  const conflictLevel = hasDrawConflict ? "conflict" : highNames.length >= 2 ? "multi" : highNames.length === 1 ? "single" : "none";

  return {
    range: `${first.time} -> ${latest.time} (${rows.length} 筆)`,
    totalVol: Math.round(totalVol),
    conflictLevel,
    highNames,
    options,
  };
}