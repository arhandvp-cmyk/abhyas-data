/**
 * Abhyas – live data proxy (Cloudflare Worker)  · v2
 *
 * DEPLOY (free, ~2 minutes):
 *   1. dash.cloudflare.com  ->  Workers & Pages  ->  Create  ->  "Hello World" worker  ->  Deploy
 *   2. "Edit code" -> delete everything -> paste this whole file -> Deploy
 *   3. Copy the worker URL (https://something.your-name.workers.dev) and paste it in the app:
 *      Profile -> gear icon (Settings) -> Live data server -> Save
 *   4. Open  <your-worker-url>/diag  in a browser. It tells you exactly which sources work.
 *
 * OPTIONAL – real option chain when NSE blocks Cloudflare (needs a free Upstox account):
 *   Upstox Developer portal -> create an app -> generate an "Analytics token" (read-only market data).
 *   Worker -> Settings -> Variables and Secrets -> add secret  UPSTOX_TOKEN  = <that token> -> Deploy.
 *   Works for NIFTY, BANKNIFTY and SENSEX option chains.
 *
 * ENDPOINTS
 *   /health
 *   /diag                                       which data sources are reachable right now
 *   /quote?s=RELIANCE.NS,^NSEI,NVDA             latest price + previous close      (Yahoo Finance)
 *   /chart?s=RELIANCE.NS&r=1D|1W|1M|3M|6M|1Y|5Y|ALL|5D   OHLC candles               (Yahoo Finance)
 *   /options?s=NIFTY|BANKNIFTY|SENSEX|RELIANCE&e=2026-12-01   option chain          (NSE, then Upstox)
 *   /nifty500                                   current Nifty 500 constituents      (NSE index CSV)
 */

const YH = ["https://query1.finance.yahoo.com", "https://query2.finance.yahoo.com"];
const UA = "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "*",
};

const RANGES = {            // app range -> [yahoo range, yahoo interval, cache seconds]
  "1D": ["1d", "5m", 15],
  "1W": ["5d", "15m", 120],
  "1M": ["1mo", "60m", 600],
  "5D": ["5d", "1d", 600],      // daily candles: today's open/high/low + previous day (pivot levels)
  "3M": ["3mo", "1d", 900],
  "6M": ["6mo", "1d", 900],
  "1Y": ["1y", "1d", 1800],
  "5Y": ["5y", "1wk", 3600],
  "ALL": ["max", "1mo", 3600],
};

const json = (obj, status = 200, pretty = false) =>
  new Response(JSON.stringify(obj, null, pretty ? 2 : 0), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });

/** fetch with Cloudflare edge cache */
async function cachedFetch(url, init, ttl, ctx) {
  const key = new Request(url, { method: "GET" });
  const cache = caches.default;
  if (ttl > 0) {
    const hit = await cache.match(key);
    if (hit) return hit;
  }
  const res = await fetch(url, init);
  if (ttl > 0 && res.ok) {
    const copy = new Response(res.clone().body, res);
    copy.headers.set("Cache-Control", `public, max-age=${ttl}`);
    ctx && ctx.waitUntil(cache.put(key, copy));
  }
  return res;
}

/** Yahoo chart call, tries query1 then query2 */
async function yahooChart(sym, range, interval, ttl, ctx) {
  let last;
  for (const host of YH) {
    try {
      const r = await cachedFetch(
        `${host}/v8/finance/chart/${encodeURIComponent(sym)}?range=${range}&interval=${interval}&includePrePost=false`,
        { headers: { "User-Agent": UA, Accept: "application/json" } },
        ttl,
        ctx
      );
      if (r.ok) return r;
      last = r;
    } catch (e) { /* try next host */ }
  }
  return last || new Response("{}", { status: 502 });
}

/* ---------------- /quote ---------------- */
async function quote(url, ctx) {
  const syms = (url.searchParams.get("s") || "").split(",").map((x) => x.trim()).filter(Boolean).slice(0, 40);
  if (!syms.length) return json({ error: "s required" }, 400);
  const out = {};
  await Promise.all(
    syms.map(async (sym) => {
      try {
        const r = await yahooChart(sym, "1d", "1d", 1, ctx);
        if (!r.ok) return;
        const j = await r.json();
        const m = j && j.chart && j.chart.result && j.chart.result[0] && j.chart.result[0].meta;
        if (!m || typeof m.regularMarketPrice !== "number") return;
        const pc = typeof m.previousClose === "number" ? m.previousClose : m.chartPreviousClose;
        out[sym] = {
          p: m.regularMarketPrice,
          pc: typeof pc === "number" ? pc : m.regularMarketPrice,
          t: m.regularMarketTime || 0,
          dh: m.regularMarketDayHigh ?? null,
          dl: m.regularMarketDayLow ?? null,
          cur: m.currency || "",
        };
      } catch (e) { /* skip this symbol */ }
    })
  );
  return json({ q: out, ts: Date.now() });
}

/* ---------------- /chart ---------------- */
async function chart(url, ctx) {
  const sym = url.searchParams.get("s");
  const spec = RANGES[(url.searchParams.get("r") || "1D").toUpperCase()];
  if (!sym || !spec) return json({ error: "bad params" }, 400);
  const r = await yahooChart(sym, spec[0], spec[1], spec[2], ctx);
  if (!r.ok) return json({ error: "upstream " + r.status }, 502);
  const j = await r.json();
  const res = j && j.chart && j.chart.result && j.chart.result[0];
  if (!res || !res.timestamp) return json({ error: "no data" }, 404);
  const q = (res.indicators && res.indicators.quote && res.indicators.quote[0]) || {};
  const t = [], o = [], h = [], l = [], c = [], v = [];
  res.timestamp.forEach((ts, i) => {
    if (q.close && q.close[i] != null) {
      const cl = q.close[i];
      t.push(ts);
      o.push(q.open && q.open[i] != null ? q.open[i] : cl);
      h.push(q.high && q.high[i] != null ? q.high[i] : cl);
      l.push(q.low && q.low[i] != null ? q.low[i] : cl);
      c.push(cl);
      v.push(q.volume && q.volume[i] != null ? q.volume[i] : 0);
    }
  });
  const m = res.meta || {};
  return json({
    t, o, h, l, c, v,
    pc: m.previousClose ?? m.chartPreviousClose ?? null,
    meta: {
      cur: m.currency || "",
      dh: m.regularMarketDayHigh ?? null,
      dl: m.regularMarketDayLow ?? null,
      h52: m.fiftyTwoWeekHigh ?? null,
      l52: m.fiftyTwoWeekLow ?? null,
      vol: m.regularMarketVolume ?? null,
      tz: m.exchangeTimezoneName || "",
    },
  });
}

/* ---------------- option chain: NSE ---------------- */
const NSE_INDICES = new Set(["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY"]);
const MON = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
const MONN = Object.keys(MON);
const nseDateToISO = (s) => {          // "02-Dec-2026" -> "2026-12-02"
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(s || "");
  if (!m) return s;
  return `${m[3]}-${String(MON[m[2]] + 1).padStart(2, "0")}-${m[1].padStart(2, "0")}`;
};
const isoToNse = (iso) => {            // "2026-12-02" -> "02-Dec-2026"
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || "");
  return m ? `${m[3]}-${MONN[+m[2] - 1]}-${m[1]}` : iso;
};

async function nseCookie(ctx, fresh) {
  const key = new Request("https://cache.local/nse-cookie");
  if (!fresh) {
    const hit = await caches.default.match(key);
    if (hit) {
      const t = await hit.text();
      if (t) return t;
    }
  }
  const home = await fetch("https://www.nseindia.com/option-chain", {
    headers: {
      "User-Agent": UA, Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
    },
  });
  let raw = [];
  if (home.headers.getSetCookie) raw = home.headers.getSetCookie();
  else if (home.headers.get("set-cookie")) raw = home.headers.get("set-cookie").split(/,(?=\s*[A-Za-z0-9_\-]+=)/);
  const cookie = raw.map((x) => x.split(";")[0].trim()).filter(Boolean).join("; ");
  if (!cookie) throw new Error(`nse: homepage gave no cookies (HTTP ${home.status})`);
  ctx && ctx.waitUntil(caches.default.put(key, new Response(cookie, { headers: { "Cache-Control": "public, max-age=240" } })));
  return cookie;
}

async function nseGet(path, ctx) {
  let err;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const cookie = await nseCookie(ctx, attempt > 0);
      const r = await fetch("https://www.nseindia.com" + path, {
        headers: {
          "User-Agent": UA, Accept: "*/*", "Accept-Language": "en-US,en;q=0.9",
          Referer: "https://www.nseindia.com/option-chain", Cookie: cookie, "X-Requested-With": "XMLHttpRequest",
        },
      });
      const text = await r.text();
      if (!r.ok) { err = new Error(`nse: HTTP ${r.status}`); continue; }
      try { return JSON.parse(text); } catch (e) { err = new Error("nse: not JSON -> " + text.slice(0, 80)); }
    } catch (e) { err = e; }
  }
  throw err || new Error("nse: failed");
}

const nseSide = (x) => x ? { ltp: x.lastPrice, oi: x.openInterest, ch: x.changeinOpenInterest, iv: x.impliedVolatility, pc: x.pChange } : null;
function nseRows(data, expIso) {
  return data
    .filter((d) => !d.expiryDate || nseDateToISO(d.expiryDate) === expIso)
    .map((d) => ({ k: d.strikePrice, c: nseSide(d.CE), p: nseSide(d.PE) }))
    .filter((r) => typeof r.k === "number")
    .sort((a, b) => a.k - b.k);
}

async function nseChain(sym, wantIso, ctx) {
  const idx = NSE_INDICES.has(sym);
  let err;
  /* current NSE site API (v3) */
  try {
    const ci = await nseGet(`/api/option-chain-contract-info?symbol=${encodeURIComponent(sym)}`, ctx);
    const expiries = (ci.expiryDates || []).map(nseDateToISO);
    if (expiries.length) {
      const exp = expiries.includes(wantIso) ? wantIso : expiries[0];
      const j = await nseGet(`/api/option-chain-v3?type=${idx ? "Indices" : "Equity"}&symbol=${encodeURIComponent(sym)}&expiry=${isoToNse(exp)}`, ctx);
      const rec = j && j.records;
      if (rec && rec.data && rec.data.length) {
        const rows = nseRows(rec.data, exp);
        if (rows.length) return { src: "nse", spot: rec.underlyingValue, expiries, exp, rows };
      }
      err = new Error("nse v3: empty chain");
    } else err = new Error("nse: no expiries");
  } catch (e) { err = e; }
  /* legacy API */
  try {
    const j = await nseGet(`/api/${idx ? "option-chain-indices" : "option-chain-equities"}?symbol=${encodeURIComponent(sym)}`, ctx);
    const rec = j && j.records;
    if (rec && rec.data && rec.data.length) {
      const expiries = (rec.expiryDates || []).map(nseDateToISO);
      const exp = expiries.includes(wantIso) ? wantIso : expiries[0];
      const rows = nseRows(rec.data, exp);
      if (rows.length) return { src: "nse", spot: rec.underlyingValue, expiries, exp, rows };
    }
    err = new Error("nse legacy: empty chain");
  } catch (e) { err = e; }
  throw err || new Error("nse: no data");
}

/* ---------------- option chain: Upstox (optional fallback) ---------------- */
const UPX_KEYS = { NIFTY: "NSE_INDEX|Nifty 50", BANKNIFTY: "NSE_INDEX|Nifty Bank", SENSEX: "BSE_INDEX|SENSEX" };
async function upx(path, env) {
  const r = await fetch("https://api.upstox.com" + path, { headers: { Accept: "application/json", Authorization: "Bearer " + env.UPSTOX_TOKEN } });
  const t = await r.text();
  if (!r.ok) throw new Error(`upstox: HTTP ${r.status} ${t.slice(0, 100)}`);
  return JSON.parse(t);
}
async function upstoxExpiries(key, env) {
  const j = await upx(`/v2/option/contract?instrument_key=${encodeURIComponent(key)}`, env);
  const today = new Date().toISOString().slice(0, 10);
  return [...new Set((j.data || []).map((x) => x.expiry).filter(Boolean))].map((e) => String(e).slice(0, 10)).filter((e) => e >= today).sort();
}
async function upstoxChain(sym, wantIso, env) {
  const key = UPX_KEYS[sym];
  if (!key) throw new Error("upstox: symbol not supported");
  if (!env.UPSTOX_TOKEN) throw new Error("upstox: UPSTOX_TOKEN not set");
  const expiries = await upstoxExpiries(key, env);
  if (!expiries.length) throw new Error("upstox: no expiries");
  const exp = expiries.includes(wantIso) ? wantIso : expiries[0];
  const j = await upx(`/v2/option/chain?instrument_key=${encodeURIComponent(key)}&expiry_date=${exp}`, env);
  const data = j.data || [];
  if (!data.length) throw new Error("upstox: empty chain");
  const side = (o) => {
    if (!o) return null;
    const md = o.market_data || {}, g = o.option_greeks || {};
    const ltp = md.ltp ?? 0, cl = md.close_price;
    return { ik: o.instrument_key, ltp, oi: md.oi ?? 0, ch: (md.oi ?? 0) - (md.prev_oi ?? 0), iv: g.iv, pc: cl ? (ltp / cl - 1) * 100 : 0 };
  };
  const rows = data.map((d) => ({ k: d.strike_price, c: side(d.call_options), p: side(d.put_options) })).sort((a, b) => a.k - b.k);
  return { src: "upstox", spot: data[0].underlying_spot_price, expiries, exp, rows };
}

async function options(url, ctx, env) {
  const sym = (url.searchParams.get("s") || "").toUpperCase();
  const want = url.searchParams.get("e") || "";
  if (!sym) return json({ error: "s required" }, 400);

  const ck = new Request(`https://cache.local/opt/${sym}/${want}`);
  const hit = await caches.default.match(ck);
  if (hit) return json(await hit.json());

  const tried = [];
  let res = null;
  if (env && env.UPSTOX_TOKEN && UPX_KEYS[sym]) {   // Upstox first (NSE blocks Cloudflare)
    try { res = await upstoxChain(sym, want, env); } catch (e) { tried.push(String(e.message || e)); }
  }
  if (!res && sym !== "SENSEX") {                   // SENSEX is a BSE index: not on NSE
    try { res = await nseChain(sym, want, ctx); } catch (e) { tried.push(String(e.message || e)); }
  }
  if (!res) return json({ error: "no live option chain source worked", tried }, 502);
  res.ts = Date.now();
  ctx && ctx.waitUntil(caches.default.put(ck, new Response(JSON.stringify(res), { headers: { "Cache-Control": "public, max-age=10" } })));
  return json(res);
}

/* ---------------- /oltp: fast LTP for option contracts (1s cache) ---------------- */
async function oltp(url, ctx, env) {
  const ks = (url.searchParams.get("k") || "").split(",").filter(Boolean).slice(0, 120);
  if (!ks.length || !env || !env.UPSTOX_TOKEN) return json({ error: "k and UPSTOX_TOKEN required" }, 400);
  const ck = new Request("https://cache.local/oltp/" + ks.join(","));
  const hit = await caches.default.match(ck);
  if (hit) return json(await hit.json());
  const j = await upx("/v3/market-quote/ltp?instrument_key=" + ks.map(encodeURIComponent).join(","), env);
  const q = {};
  for (const [name, v] of Object.entries(j.data || {})) q[v.instrument_token || name] = { p: v.last_price, cp: v.cp };
  const res = { ts: Date.now(), q };
  ctx && ctx.waitUntil(caches.default.put(ck, new Response(JSON.stringify(res), { headers: { "Cache-Control": "public, max-age=1" } })));
  return json(res);
}

/* ---------------- device approval (KV binding: DEVICES, secret: ADMIN_KEY) ---------------- */
const DC = new Map();   // per-isolate cache: id -> {s, t}
const okId = (d) => /^[a-f0-9]{32}$/.test(d || "");
async function devStatus(env, id) {
  if (!env.DEVICES || !okId(id)) return "none";
  const c = DC.get(id);
  if (c && Date.now() - c.t < 15000) return c.s;
  const m = await env.DEVICES.getWithMetadata("d:" + id, { cacheTtl: 30 });
  const s = m.value === null ? "none" : (m.metadata && m.metadata.s) || "pending";
  DC.set(id, { s, t: Date.now() });
  return s;
}
async function authCheck(url, env) {
  if (!env.DEVICES) return json({ s: "error" });
  const id = url.searchParams.get("d");
  if (!okId(id)) return json({ s: "bad" }, 400);
  let s = await devStatus(env, id);
  if (s === "none") {                                   // first visit: register as pending (auto-expires in 7 days)
    const n = (url.searchParams.get("n") || "").slice(0, 60);
    await env.DEVICES.put("d:" + id, "1", { metadata: { s: "pending", n, t: Date.now() }, expirationTtl: 604800 });
    DC.delete(id); s = "pending";
  }
  return json({ s });
}
async function admin(url, req, env) {
  if (!env.ADMIN_KEY || req.headers.get("x-admin-key") !== env.ADMIN_KEY) return json({ error: "unauthorized" }, 401);
  if (!env.DEVICES) return json({ error: "KV not bound" }, 500);
  if (url.pathname === "/admin/list") {
    const l = await env.DEVICES.list({ prefix: "d:" });
    return json({ devices: l.keys.map((k) => ({ id: k.name.slice(2), ...(k.metadata || {}) })) });
  }
  if (url.pathname === "/admin/set") {
    const id = url.searchParams.get("d"), s = url.searchParams.get("s");
    if (!okId(id)) return json({ error: "bad id" }, 400);
    if (s === "delete") await env.DEVICES.delete("d:" + id);
    else if (s === "approved" || s === "blocked") {
      const m = await env.DEVICES.getWithMetadata("d:" + id);
      await env.DEVICES.put("d:" + id, "1", { metadata: { ...(m.metadata || {}), s } });   // no TTL: stays
    } else return json({ error: "bad status" }, 400);
    DC.delete(id);
    return json({ ok: true });
  }
  return json({ error: "not found" }, 404);
}

/* ---------------- /nifty500 ---------------- */
const N500_URLS = [
  "https://nsearchives.nseindia.com/content/indices/ind_nifty500list.csv",
  "https://archives.nseindia.com/content/indices/ind_nifty500list.csv",
  "https://www.niftyindices.com/IndexConstituent/ind_nifty500list.csv",
];
function csvRow(line) {            // handles "quoted, values"
  const out = []; let cur = "", q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') { if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q; }
    else if (ch === "," && !q) { out.push(cur); cur = ""; }
    else cur += ch;
  }
  out.push(cur);
  return out.map((x) => x.trim());
}
const cleanName = (n) => n.replace(/\s+(Ltd\.?|Limited)$/i, "").replace(/\s+/g, " ").trim();
async function nifty500(ctx) {
  const ck = new Request("https://cache.local/n500");
  const hit = await caches.default.match(ck);
  if (hit) return json(await hit.json());
  const errs = [];
  for (const u of N500_URLS) {
    try {
      const r = await fetch(u, { headers: { "User-Agent": UA, Accept: "text/csv,*/*", Referer: "https://www.nseindia.com/" } });
      if (!r.ok) { errs.push(`${new URL(u).host}: HTTP ${r.status}`); continue; }
      const lines = (await r.text()).split(/\r?\n/).filter((l) => l.trim());
      const head = csvRow(lines[0]).map((h) => h.toLowerCase());
      const iN = head.findIndex((h) => h.startsWith("company")), iI = head.findIndex((h) => h.startsWith("industry")),
        iS = head.findIndex((h) => h.startsWith("symbol")), iC = head.findIndex((h) => h.startsWith("isin"));
      if (iS < 0 || iN < 0) { errs.push(`${new URL(u).host}: unexpected header`); continue; }
      const list = lines.slice(1).map(csvRow).filter((c) => c[iS]).map((c) => [c[iS], cleanName(c[iN]), c[iI] || "", c[iC] || ""]);
      if (list.length < 300) { errs.push(`${new URL(u).host}: only ${list.length} rows`); continue; }
      const body = { ts: Date.now(), n: list.length, list };
      ctx && ctx.waitUntil(caches.default.put(ck, new Response(JSON.stringify(body), { headers: { "Cache-Control": "public, max-age=43200" } })));
      return json(body);
    } catch (e) { errs.push(String(e.message || e)); }
  }
  return json({ error: "could not fetch the Nifty 500 list", tried: errs }, 502);
}

/* ---------------- /diag ---------------- */
async function diag(ctx, env) {
  const out = { time: new Date().toISOString(), yahoo: {}, nse: {}, upstox: { configured: !!(env && env.UPSTOX_TOKEN) } };
  try {
    const r = await yahooChart("^NSEI", "1d", "1d", 0, ctx);
    out.yahoo = { ok: r.ok, status: r.status };
    if (r.ok) {
      const j = await r.json();
      const m = j && j.chart && j.chart.result && j.chart.result[0] && j.chart.result[0].meta;
      out.yahoo.nifty = m && m.regularMarketPrice;
      out.yahoo.marketTime = m && m.regularMarketTime ? new Date(m.regularMarketTime * 1000).toISOString() : null;
      out.yahoo.ageSec = m && m.regularMarketTime ? Math.round(Date.now() / 1000 - m.regularMarketTime) : null;
    }
  } catch (e) { out.yahoo = { ok: false, error: String(e.message || e) }; }
  try {
    const c = await nseChain("NIFTY", "", ctx);
    out.nse = { ok: true, source: c.src, spot: c.spot, expiries: c.expiries.slice(0, 3), strikes: c.rows.length };
  } catch (e) { out.nse = { ok: false, error: String(e.message || e) }; }
  if (out.upstox.configured) {
    try {
      const c = await upstoxChain("NIFTY", "", env);
      out.upstox = { configured: true, ok: true, spot: c.spot, expiries: c.expiries.slice(0, 3), strikes: c.rows.length };
    } catch (e) { out.upstox = { configured: true, ok: false, error: String(e.message || e) }; }
  }
  out.optionChain = out.nse.ok ? "LIVE from NSE" : out.upstox.ok ? "LIVE from Upstox" : "NOT live (no option chain source reachable)";
  out.prices = out.yahoo.ok ? "LIVE from Yahoo Finance" : "NOT live (no price source reachable)";
  return out;
}

export default {
  async fetch(req, env, ctx) {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    const url = new URL(req.url);
    try {
      const pth = url.pathname;
      if (pth === "/auth/check") return await authCheck(url, env);
      if (pth.startsWith("/admin/")) return await admin(url, req, env);
      if (pth !== "/" && pth !== "/health" && (await devStatus(env, req.headers.get("x-device"))) !== "approved")
        return json({ error: "device not approved" }, 403);
      switch (pth) {
        case "/":
        case "/health": return json({ ok: true, name: "abhyas-data", v: 3, oltp: true, ts: Date.now() });
        case "/diag": return json(await diag(ctx, env), 200, true);
        case "/quote": return await quote(url, ctx);
        case "/chart": return await chart(url, ctx);
        case "/options": return await options(url, ctx, env);
        case "/oltp": return await oltp(url, ctx, env);
        case "/nifty500": return await nifty500(ctx);
        default: return json({ error: "not found" }, 404);
      }
    } catch (e) {
      return json({ error: String((e && e.message) || e) }, 500);
    }
  },
};
