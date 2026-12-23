export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // 1. 手動貼上明細分析（備援模式，無 CSV）
    if (url.pathname === "/api/analyze" && request.method === "POST") {
      let body = {};
      try {
        body = await request.json();
      } catch (_) {
        return json({ ok: false, error: "請送出有效的 JSON 內容" }, 400);
      }
      const rawText = String(body.rawText || "");
      const matchId = extractMatchId(body.matchId || body.url || "") || "manual";
      const rows = parseBetfairText(rawText);
      if (!rows.length) {
        return json(
          {
            ok: false,
            matchId,
            error: "貼上的文字中找不到時間序列明細列，請確認包含日期、時間與賠率/成交量。",
          },
          422
        );
      }
      const result = analyzeMatch(rows);
      return json({ ok: true, matchId, source: "pasted_text", ...result });
    }

    // 2. 貼 7M 網址或輸入賽事 ID 查詢
    if (url.pathname === "/api/analyze" && request.method === "GET") {
      const rawInput = url.searchParams.get("url") || url.searchParams.get("id") || "";
      const matchId = extractMatchId(rawInput);

      if (!matchId) {
        return json(
          { ok: false, error: "請貼上有效的 7M 網址或輸入賽事 ID（例如 5205036）" },
          400
        );
      }

      let rawText = "";
      let source = "none";

      // 優先走環境變數 FEED_ENDPOINT（支援 {id} 佔位符）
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

      // Fallback：直接向 7M 請求（多數情況會因動態載入或機房 IP 限制拿不到明細）
      if (!rawText) {
        const target = `https://www.7m.hk/football/betfair-trading/details/${matchId}`;
        try {
          const res = await fetch(target, {
            headers: {
              "User-Agent":
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
              Referer: "https://www.7m.hk/",
              "Accept-Language": "zh-HK,zh;q=0.9,en;q=0.8",
            },
          });
          const html = await res.text();
          rawText = html.replace(/<[^>]+>/g, " ");
          source = "7m_direct";
        } catch (err) {
          return json({ ok: false, matchId, error: `抓取失敗：${err.message}` }, 502);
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
              "此 ID 未取得完整時間序列明細（7M 動態載入或擋機房 IP）。請設定 FEED_ENDPOINT 供稿，或切到「貼上明細」分頁分析。",
          },
          422
        );
      }

      const result = analyzeMatch(rows);
      return json({ ok: true, matchId, source, ...result });
    }

    // 3. 首頁 HTML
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

function extractMatchId(rawInput) {
  const text = String(rawInput || "").trim();
  if (!text) return "";

  const pathMatch = text.match(/\/details\/(\d{4,})/i);
  if (pathMatch) return pathMatch[1];

  const queryMatch = text.match(/[?&](?:id|match_?id)=([0-9]{4,})/i);
  if (queryMatch) return queryMatch[1];

  const numMatch = text.match(/\b(\d{4,})\b/);
  return numMatch ? numMatch[1] : "";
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

  return {
    name,
    initOdds,
    currOdds,
    vwap,
    avwap,
    isGolden,
    rvol,
    rsi,
    recentCvd,
    score,
    signalType,
  };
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
  <title>必發衝突盤分析（Worker 完整版）</title>
  <style>
    body{font-family:system-ui,-apple-system,sans-serif;background:#0f172a;color:#e2e8f0;margin:0;padding:16px}
    .wrap{max-width:920px;margin:0 auto}
    .card{background:#1e293b;border:1px solid #334155;border-radius:12px;padding:16px;margin-bottom:12px}
    .tabs{display:flex;gap:8px;margin-bottom:12px}
    .tab{padding:8px 14px;border-radius:8px;border:1px solid #475569;background:#0b1220;color:#cbd5e1;cursor:pointer;font-weight:600}
    .tab.active{background:#38bdf8;color:#06121f;border-color:#38bdf8}
    .bar{display:flex;gap:8px;flex-wrap:wrap}
    input,textarea{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:8px;border:1px solid #475569;background:#0b1220;color:#fff;font-size:1rem}
    .bar input{flex:1;min-width:220px}
    textarea{min-height:140px;font-family:ui-monospace,monospace;font-size:.86rem;margin-bottom:10px}
    button.primary{padding:10px 18px;border:0;border-radius:8px;background:#38bdf8;color:#06121f;font-weight:700;cursor:pointer}
    .alert{padding:12px;border-radius:8px;margin-bottom:12px;font-weight:600;background:rgba(245,158,11,.16);border-left:4px solid #f59e0b}
    .alert.bad{background:rgba(239,68,68,.18);border-left-color:#ef4444}
    .alert.ok{background:rgba(34,197,94,.16);border-left-color:#22c55e}
    .table-wrap{overflow-x:auto}
    table{width:100%;border-collapse:collapse;font-size:.9rem}
    th,td{padding:8px;border-bottom:1px solid #334155;text-align:left;white-space:nowrap}
    .hint{color:#94a3b8;font-size:.85rem;margin-top:8px}
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <div class="tabs">
        <button id="tabUrl" class="tab active" type="button">網址／ID 查詢</button>
        <button id="tabPaste" class="tab" type="button">貼上明細備援</button>
      </div>

      <div id="panelUrl">
        <div class="bar">
          <input id="targetInput" placeholder="貼上 7M 網址或輸入 ID，例如 https://www.7m.hk/football/betfair-trading/details/5205036" />
          <button id="btnUrl" class="primary" type="button">開始分析</button>
        </div>
        <div class="hint">會自動抽 ID；若 7M 擋機房 IP 且未設 FEED_ENDPOINT，可切到「貼上明細備援」。</div>
      </div>

      <div id="panelPaste" style="display:none;">
        <input id="pasteMeta" placeholder="選填：貼上 7M 網址或賽事 ID" style="margin-bottom:8px;" />
        <textarea id="rawText" placeholder="貼上 7M 必發交易明細文字..."></textarea>
        <button id="btnPaste" class="primary" type="button">解析並分析</button>
      </div>
    </div>

    <div id="out"></div>
  </div>

  <script>
    const tabUrl = document.getElementById("tabUrl");
    const tabPaste = document.getElementById("tabPaste");
    const panelUrl = document.getElementById("panelUrl");
    const panelPaste = document.getElementById("panelPaste");

    tabUrl.addEventListener("click", () => {
      tabUrl.classList.add("active");
      tabPaste.classList.remove("active");
      panelUrl.style.display = "block";
      panelPaste.style.display = "none";
    });
    tabPaste.addEventListener("click", () => {
      tabPaste.classList.add("active");
      tabUrl.classList.remove("active");
      panelPaste.style.display = "block";
      panelUrl.style.display = "none";
    });

    document.getElementById("btnUrl").addEventListener("click", runUrl);
    document.getElementById("btnPaste").addEventListener("click", runPaste);

    function renderError(msg) {
      document.getElementById("out").innerHTML = '<div class="alert bad">' + msg + "</div>";
    }

    function renderResult(data) {
      const cls = data.conflictLevel === "conflict" ? "bad" : data.conflictLevel === "single" ? "ok" : "";
      const msg =
        data.conflictLevel === "conflict"
          ? "⚠️ 衝突盤警示（" + data.highNames.join("＋") + " 同達 4/5 以上），建議降級觀望"
          : data.conflictLevel === "multi"
            ? "⚠️ 多高分警示（" + data.highNames.join("＋") + " 同達 4/5 以上）"
            : data.conflictLevel === "single"
              ? "✅ 單一主導：" + data.highNames[0]
              : "觀望盤（無 4/5 以上訊號）";

      const rows = data.options
        .map(
          (o) =>
            "<tr><td><strong>" +
            o.name +
            "</strong></td><td>" +
            o.signalType +
            "</td><td>" +
            o.initOdds.toFixed(2) +
            " ➔ " +
            o.currOdds.toFixed(2) +
            "</td><td>" +
            o.vwap.toFixed(3) +
            "</td><td>" +
            o.avwap.toFixed(3) +
            "</td><td>" +
            Math.round(o.recentCvd) +
            "</td><td><strong>" +
            o.score +
            "/5</strong></td></tr>"
        )
        .join("");

      document.getElementById("out").innerHTML =
        '<div class="alert ' +
        cls +
        '">' +
        msg +
        '</div><div class="card"><div class="hint" style="margin-top:0;margin-bottom:8px;">ID：' +
        data.matchId +
        "｜來源：" +
        data.source +
        "｜區間：" +
        data.range +
        "｜總量：" +
        data.totalVol.toLocaleString() +
        '</div><div class="table-wrap"><table><thead><tr><th>選項</th><th>類型</th><th>初➔現</th><th>VWAP</th><th>AVWAP</th><th>近期CVD</th><th>評分</th></tr></thead><tbody>' +
        rows +
        "</tbody></table></div></div>";
    }

    async function runUrl() {
      const raw = document.getElementById("targetInput").value.trim();
      if (!raw) return renderError("請貼上 7M 網址或輸入賽事 ID");
      document.getElementById("out").innerHTML = '<div class="card">查詢中...</div>';
      try {
        const res = await fetch("/api/analyze?url=" + encodeURIComponent(raw));
        const text = await res.text();
        let data;
        try {
          data = JSON.parse(text);
        } catch {
          return renderError("回傳非 JSON（HTTP " + res.status + "）：" + text.slice(0, 140));
        }
        if (!data.ok) return renderError(data.error || "查詢失敗");
        renderResult(data);
      } catch (err) {
        renderError("連線錯誤：" + err.message);
      }
    }

    async function runPaste() {
      const rawText = document.getElementById("rawText").value;
      const meta = document.getElementById("pasteMeta").value.trim();
      if (!rawText.trim()) return renderError("請先貼上明細文字");
      document.getElementById("out").innerHTML = '<div class="card">分析中...</div>';
      try {
        const res = await fetch("/api/analyze", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ rawText, url: meta }),
        });
        const text = await res.text();
        let data;
        try {
          data = JSON.parse(text);
        } catch {
          return renderError("回傳非 JSON（HTTP " + res.status + "）：" + text.slice(0, 140));
        }
        if (!data.ok) return renderError(data.error || "分析失敗");
        renderResult(data);
      } catch (err) {
        renderError("連線錯誤：" + err.message);
      }
    }
  </script>
</body>
</html>`;
