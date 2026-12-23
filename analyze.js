export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/analyze") {
      const matchId = (url.searchParams.get("id") || "").replace(/\D/g, "");
      if (!matchId) {
        return json({ ok: false, error: "請提供有效的賽事 ID（例如 5104878）" }, 400);
      }

      let rawText = "";
      let source = "none";

      if (env.FEED_ENDPOINT) {
        try {
          const feedUrl = env.FEED_ENDPOINT.replace("{id}", encodeURIComponent(matchId));
          const res = await fetch(feedUrl, {
            headers: { Accept: "application/json, text/plain" },
          });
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

      if (!rawText) {
        const target = `https://www.7m.hk/football/betfair-trading/details/${matchId}`;
        try {
          const res = await fetch(target, {
            headers: {
              "User-Agent":
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
              Referer: "https://www.7m.hk/",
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
        return json(
          {
            ok: false,
            matchId,
            source,
            error:
              "此 ID 未取得完整時間序列明細（7M 動態載入或擋機房 IP）。請設定 FEED_ENDPOINT 供稿，或改用貼上明細模式。",
          },
          422
        );
      }

      const result = analyzeMatch(rows);
      return json({ ok: true, matchId, source, ...result });
    }

    return new Response(HTML_PAGE, {
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  },
};

function json(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function parseBetfairText(rawText) {
  const regex =
    /((?:\d{4}-)?\d{2}-\d{2}\s+\d{2}:\d{2})\s+([\d.]+)\s+([\d,]+)\s+([\d,-]+)\s+([\d.]+)\s+([\d,]+)\s+([\d,-]+)\s+([\d.]+)\s+([\d,]+)\s+([\d,-]+)/g;
  const rows = [];
  const num = (s) => parseFloat(String(s).replace(/,/g, ""));
  let m;
  while ((m = regex.exec(rawText)) !== null) {
    rows.push({
      time: m[1],
      hOdds: num(m[2]),
      hVol: num(m[3]),
      dOdds: num(m[5]),
      dVol: num(m[6]),
      aOdds: num(m[8]),
      aVol: num(m[9]),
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
  let gain = 0,
    loss = 0;
  for (let i = 1; i < prices.length; i++) {
    const delta = prices[i] - prices[i - 1];
    const g = Math.max(0, delta);
    const l = Math.max(0, -delta);
    if (i === 1) {
      gain = g;
      loss = l;
    } else {
      gain = alpha * g + (1 - alpha) * gain;
      loss = alpha * l + (1 - alpha) * loss;
    }
  }
  if (loss === 0) return gain === 0 ? 50 : 100;
  return 100 - 100 / (1 + gain / loss);
}

function analyzeOption(rows, name, pKey, vKey, totalLatestVol) {
  const prices = rows.map((r) => r[pKey]);
  const vols = rows.map((r) => r[vKey]);
  const n = rows.length;
  const currOdds = prices[n - 1];
  const initOdds = prices[0];
  const currVol = vols[n - 1];

  const volDelta = vols.map((v, i) => (i === 0 ? 0 : Math.max(0, v - vols[i - 1])));
  const totalDelta = volDelta.reduce((a, b) => a + b, 0);

  let vwap = currOdds,
    stdDev = 0;
  if (totalDelta > 0) {
    vwap = prices.reduce((acc, p, i) => acc + p * volDelta[i], 0) / totalDelta;
    const variance =
      prices.reduce((acc, p, i) => acc + Math.pow(p - vwap, 2) * volDelta[i], 0) /
      totalDelta;
    stdDev = Math.sqrt(variance);
  }

  const tailN = Math.max(2, Math.min(5, Math.floor(n / 10)));
  const posVols = volDelta.filter((v) => v > 0);
  const avgVol = posVols.length ? posVols.reduce((a, b) => a + b, 0) / posVols.length : 1;
  const recentVol = volDelta.slice(-tailN).reduce((a, b) => a + b, 0) / tailN;
  const rvol = recentVol / avgVol;

  const cvdDelta = volDelta.map((vd, i) => {
    if (i === 0) return 0;
    const diff = prices[i] - prices[i - 1];
    return vd * (diff < 0 ? 1 : diff > 0 ? -1 : 0);
  });
  const recentCvd =
    cvdDelta.slice(-Math.max(5, Math.floor(n / 3))).reduce((a, b) => a + b, 0);
  const netCvd = cvdDelta.reduce((a, b) => a + b, 0);

  let anchorIdx = 0;
  for (let i = 1; i < volDelta.length; i++) {
    if (volDelta[i] > volDelta[anchorIdx]) anchorIdx = i;
  }
  let avwap = vwap;
  const subV = volDelta.slice(anchorIdx);
  const subSum = subV.reduce((a, b) => a + b, 0);
  if (subSum > 0) {
    avwap = prices.slice(anchorIdx).reduce((acc, p, i) => acc + p * subV[i], 0) / subSum;
  }

  const isGolden = vwap > 0 ? (Math.abs(vwap - avwap) / vwap) * 100 <= 1.2 : false;
  const upper2sd = vwap + 2 * stdDev;
  const lower2sd = Math.max(1.01, vwap - 2 * stdDev);
  const emaFast = emaLast(prices, Math.max(4, Math.min(9, Math.floor(n / 4))));
  const emaSlow = emaLast(prices, Math.max(10, Math.min(20, Math.floor(n / 2))));
  const width = upper2sd - lower2sd;
  const spacePct = width > 0 ? Math.max(0, ((currOdds - lower2sd) / width) * 100) : 50;
  const rsi = calcRsi(prices, 14);

  const c1 = n >= 10 && totalLatestVol >= 150000;
  const c2 = currOdds <= vwap && emaFast <= emaSlow && recentCvd > 0;
  const c3 = isGolden || (avwap > 0 && (Math.abs(currOdds - avwap) / avwap) * 100 <= 1.5);
  const c4 = (rvol < 1.5 && currOdds <= vwap) || (rvol >= 1.5 && currOdds <= emaFast);
  const c5 = spacePct >= 10 && currOdds > lower2sd;
  const checks = [c1, c2, c3, c4, c5];
  const score = checks.reduce((a, b) => a + (b ? 1 : 0), 0);

  const volShare = totalLatestVol > 0 ? currVol / totalLatestVol : 0;
  const isDist = currOdds > vwap && netCvd < 0 && volShare > 0.42;
  const signalType = isDist
    ? "機構派發"
    : score >= 4
      ? "高勝率順勢"
      : c2 && !c5
        ? "通道邊界過濾"
        : "觀望";

  return { name, initOdds, currOdds, vwap, recentCvd, score, signalType };
}

function analyzeMatch(rows) {
  const first = rows[0];
  const latest = rows[rows.length - 1];
  const totalVol = latest.hVol + latest.dVol + latest.aVol;
  const options = [
    analyzeOption(rows, "主勝", "hOdds", "hVol", totalVol),
    analyzeOption(rows, "平局", "dOdds", "dVol", totalVol),
    analyzeOption(rows, "客勝", "aOdds", "aVol", totalVol),
  ];
  const highNames = options.filter((o) => o.score >= 4).map((o) => o.name);
  const hasDrawConflict =
    highNames.length >= 2 &&
    highNames.includes("平局") &&
    (highNames.includes("主勝") || highNames.includes("客勝"));
  const conflictLevel = hasDrawConflict
    ? "conflict"
    : highNames.length >= 2
      ? "multi"
      : highNames.length === 1
        ? "single"
        : "none";

  return {
    range: `${first.time} -> ${latest.time} (${rows.length} 筆)`,
    totalVol: Math.round(totalVol),
    conflictLevel,
    highNames,
    options,
  };
}

const HTML_PAGE = `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>必發衝突盤分析（Worker 版）</title>
  <style>
    body{font-family:system-ui,sans-serif;background:#0f172a;color:#e2e8f0;margin:0;padding:16px}
    .wrap{max-width:900px;margin:0 auto}
    .card{background:#1e293b;border:1px solid #334155;border-radius:12px;padding:16px;margin-bottom:12px}
    .bar{display:flex;gap:8px}
    input{flex:1;padding:10px 12px;border-radius:8px;border:1px solid #475569;background:#0b1220;color:#fff;font-size:1rem}
    button{padding:10px 16px;border:0;border-radius:8px;background:#38bdf8;color:#06121f;font-weight:700;cursor:pointer}
    .alert{padding:12px;border-radius:8px;margin-bottom:12px;font-weight:600;background:rgba(245,158,11,.16);border-left:4px solid #f59e0b}
    .alert.bad{background:rgba(239,68,68,.18);border-left-color:#ef4444}
    .alert.ok{background:rgba(34,197,94,.16);border-left-color:#22c55e}
    table{width:100%;border-collapse:collapse;font-size:.9rem}
    th,td{padding:8px;border-bottom:1px solid #334155;text-align:left}
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <div class="bar">
        <input id="matchId" placeholder="輸入賽事 ID，例如 5104878" inputmode="numeric" />
        <button id="btn" type="button">開始分析</button>
      </div>
    </div>
    <div id="out"></div>
  </div>
  <script>
    document.getElementById("btn").addEventListener("click", run);
    async function run() {
      const id = document.getElementById("matchId").value.replace(/\\D/g, "");
      const out = document.getElementById("out");
      if (!id) { out.innerHTML = '<div class="alert bad">請先輸入賽事 ID</div>'; return; }
      out.innerHTML = '<div class="card">查詢中（' + id + '）...</div>';
      try {
        const res = await fetch('/api/analyze?id=' + encodeURIComponent(id));
        const text = await res.text();
        let data;
        try { data = JSON.parse(text); }
        catch { out.innerHTML = '<div class="alert bad">回傳非 JSON（HTTP ' + res.status + '）：' + text.slice(0, 140) + '</div>'; return; }
        if (!data.ok) { out.innerHTML = '<div class="alert bad">' + (data.error || '查詢失敗') + '</div>'; return; }
        const cls = data.conflictLevel === 'conflict' ? 'bad' : data.conflictLevel === 'single' ? 'ok' : '';
        const msg = data.conflictLevel === 'conflict'
          ? '⚠️ 衝突盤警示（' + data.highNames.join('＋') + ' 同達 4/5 以上），建議降級觀望'
          : data.conflictLevel === 'multi'
          ? '⚠️ 多高分警示（' + data.highNames.join('＋') + ' 同達 4/5 以上）'
          : data.conflictLevel === 'single'
          ? '✅ 單一主導：' + data.highNames[0]
          : '觀望盤（無 4/5 以上訊號）';
        const rows = data.options.map(o =>
          '<tr><td><strong>' + o.name + '</strong></td><td>' + o.signalType + '</td><td>' +
          o.initOdds.toFixed(2) + ' ➔ ' + o.currOdds.toFixed(2) + '</td><td>' +
          o.vwap.toFixed(3) + '</td><td>' + Math.round(o.recentCvd) + '</td><td><strong>' +
          o.score + '/5</strong></td></tr>'
        ).join('');
        out.innerHTML = '<div class="alert ' + cls + '">' + msg + '</div>' +
          '<div class="card"><div style="color:#94a3b8;font-size:.88rem;margin-bottom:8px;">來源：' +
          data.source + '｜區間：' + data.range + '｜總量：' + data.totalVol.toLocaleString() +
          '</div><table><thead><tr><th>選項</th><th>類型</th><th>初➔現</th><th>VWAP</th><th>近期CVD</th><th>評分</th></tr></thead><tbody>' +
          rows + '</tbody></table></div>';
      } catch (err) {
        out.innerHTML = '<div class="alert bad">連線錯誤：' + err.message + '</div>';
      }
    }
  </script>
</body>
</html>`;
