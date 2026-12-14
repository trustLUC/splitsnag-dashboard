"use strict";
const API = "https://ezjofxztpgzlxbteiocr.supabase.co/functions/v1/splitsnag";
const KEY_NAME = "snag_key";
const $ = (s) => document.querySelector(s);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = (v, sign = false) => {
  const n = Number(v) || 0;
  const s = "$" + Math.abs(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return n < 0 ? "−" + s : (sign && n > 0 ? "+" + s : s);
};
const cls = (v) => (v > 0 ? "pos" : v < 0 ? "neg" : "");
const DEMO = new URLSearchParams(location.search).has("demo");

// ---------- key ----------
function takeKeyFromLink() {
  const m = location.hash.match(/k=([A-Za-z0-9_\-]+)/);
  if (m) {
    localStorage.setItem(KEY_NAME, m[1]);
    history.replaceState(null, "", location.pathname + location.search);
  }
}
const getKey = () => localStorage.getItem(KEY_NAME);

// ---------- market time (all deadlines are New York market times) ----------
function etOffsetMin(d) {
  const p = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(d);
  const g = (t) => Number(p.find((x) => x.type === t).value);
  return (Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute")) - d.getTime()) / 60000;
}
function etTime(day, hh, mm) {
  const [y, m, d] = day.split("-").map(Number);
  const guess = new Date(Date.UTC(y, m - 1, d, hh, mm));
  return new Date(guess.getTime() - etOffsetMin(guess) * 60000);
}
function thanksgiving(y) { const d = new Date(Date.UTC(y, 10, 1)); const first = (4 - d.getUTCDay() + 7) % 7; return 1 + first + 21; }
function isEarlyClose(day) {
  const [y, m, d] = day.split("-").map(Number);
  if (m === 11 && d === thanksgiving(y) + 1) return true;
  if (m === 12 && d === 24) return true;
  if (m === 7 && d === 3) { const wd = new Date(Date.UTC(y, 6, 4)).getUTCDay(); return wd >= 1 && wd <= 5; }
  return false;
}
const closeOf = (day) => (isEarlyClose(day) ? etTime(day, 13, 0) : etTime(day, 16, 0));
const todayET = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
const fmtDay = (day) => day ? new Date(day + "T12:00:00Z").toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" }) : "—";
const fmtTime = (d) => d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
const addDays = (day, n) => { const d = new Date(day + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
function ago(iso) {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 90) return "just now";
  if (s < 3600) return Math.round(s / 60) + " min ago";
  if (s < 86400) return Math.round(s / 3600) + " h ago";
  return Math.round(s / 86400) + " days ago";
}

// ---------- data ----------
let state = { status: null, splits: [], fills: [], events: [], pending: [] };
let sent = new Map(); // split id -> action sent this session

async function load() {
  if (DEMO) { state = demoData(); return; }
  const r = await fetch(API + "/feed", { headers: { "x-snag-key": getKey() } });
  if (r.status === 401) { localStorage.removeItem(KEY_NAME); showGate("That key didn’t work. Paste the dashboard key from your PC."); throw new Error("unauthorized"); }
  if (!r.ok) throw new Error("feed " + r.status);
  state = await r.json();
}

function pnl() {
  const by = new Map();
  for (const f of state.fills) {
    const p = by.get(f.split_id) || { cost: 0, bought: 0, proceeds: 0, roundups: 0, leftovers: 0, brokers: {}, series: [] };
    const v = Number(f.qty) * Number(f.price || 0);
    const b = p.brokers[f.broker] || (p.brokers[f.broker] = { bought: 0, roundups: 0, leftovers: 0, cost: 0, proceeds: 0 });
    if (f.side === "buy") { p.cost += v; p.bought += Number(f.qty); b.bought += Number(f.qty); b.cost += v; }
    else {
      p.proceeds += v; b.proceeds += v;
      if (f.side === "sell") { p.roundups += Number(f.qty); b.roundups += Number(f.qty); } else { p.leftovers += 1; b.leftovers += 1; }
    }
    by.set(f.split_id, p);
  }
  const splits = new Map(state.splits.map((s) => [s.id, s]));
  let realized = 0, unreal = 0, openAccts = 0, hits = 0, done = 0;
  const brokers = {}, timeline = [];
  for (const [id, p] of by) {
    const cpa = p.bought ? p.cost / p.bought : 0;
    const closed = p.roundups + p.leftovers;
    p.realized = p.proceeds - cpa * closed;
    p.open = Math.max(0, p.bought - closed);
    const s = splits.get(id);
    p.unreal = p.open && s && s.price != null ? p.open * (Number(s.price) - cpa) : 0;
    realized += p.realized; unreal += p.unreal; openAccts += p.open; hits += p.roundups; done += closed;
    for (const [name, b] of Object.entries(p.brokers)) {
      const t = brokers[name] || (brokers[name] = { bought: 0, roundups: 0, leftovers: 0, pl: 0 });
      t.bought += b.bought; t.roundups += b.roundups; t.leftovers += b.leftovers;
      const bd = b.roundups + b.leftovers;
      t.pl += b.proceeds - (b.bought ? b.cost / b.bought : 0) * bd;
    }
  }
  // cumulative realized over time from sells
  let run = 0;
  const cpaOf = (id) => { const p = by.get(id); return p && p.bought ? p.cost / p.bought : 0; };
  for (const f of [...state.fills].sort((a, b) => String(a.at).localeCompare(String(b.at)))) {
    if (f.side === "buy") continue;
    run += Number(f.qty) * Number(f.price || 0) - cpaOf(f.split_id);
    timeline.push({ at: f.at, v: run });
  }
  return { by, realized, unreal, total: realized + unreal, openAccts, hitRate: done ? hits / done : null, brokers, timeline };
}

// ---------- render ----------
const VERDICT = { GO: "Go", RISKY: "Risky", CHECK: "Check", SKIP: "Skip" };
const FRACTION = { round_up: "Rounds up", cash: "Cash for the fraction", nearest: "Nearest share", round_down: "Rounds down", mixed: "Mixed terms", unknown: "Terms not stated" };
const STATUS = { new: "New", alerted: "Waiting for buy day", approved: "Approved", skipped: "Skipped", bought: "Bought", dry_bought: "Dry-run bought", selling: "Selling", sell_reminded: "Selling", sold: "Sold", closed: "Closed", gave_up: "Closed" };
const accounts = () => Math.max(1, (state.status?.info?.brokers || []).length);

function upcoming() {
  const t = todayET();
  return state.splits.filter((s) => s.buy_by && s.buy_by >= t && s.verdict !== "SKIP" && s.status !== "skipped").sort((a, b) => a.buy_by.localeCompare(b.buy_by));
}

function renderEngine() {
  const st = state.status, info = st?.info || {};
  const online = st?.heartbeat && Date.now() - new Date(st.heartbeat).getTime() < 3 * 60 * 1000;
  $("#engine").innerHTML = `
    <span class="chip keep"><span class="dot ${online ? "on" : "off"}"></span> ${online ? "PC running" : st?.heartbeat ? "PC offline, last seen " + esc(ago(st.heartbeat)) : "PC hasn’t connected yet"}</span>
    ${info.dry_run === false ? '<span class="chip live">Live trading</span>' : '<span class="chip dry">Dry run</span>'}
    ${info.auto_buy ? '<span class="chip">Auto-buy on</span>' : '<span class="chip">Auto-buy off</span>'}
    ${info.last_scan ? `<span class="chip">Scanned ${esc(ago(info.last_scan))}</span>` : ""}`;
}

function actionButtons(s) {
  const pending = state.pending.find((p) => p.split_id === s.id) || (sent.has(s.id) && { action: sent.get(s.id) });
  if (pending) return `<span class="state">${pending.action === "approve" ? "Approval" : "Skip"} sent, waiting for your PC</span>`;
  if (["bought", "dry_bought", "selling", "sell_reminded", "sold", "closed"].includes(s.status)) return `<span class="state">${esc(STATUS[s.status] || s.status)}</span>`;
  const approve = s.status === "approved" ? `<span class="state">Approved, buys on ${esc(fmtDay(s.buy_by))}</span>` :
    `<button class="btn primary" data-act="approve" data-id="${esc(s.id)}">${s.verdict === "GO" && state.status?.info?.auto_buy ? "Confirm buy" : "Approve buy"}</button>`;
  return approve + `<button class="btn skip" data-act="skip" data-id="${esc(s.id)}">Skip</button>`;
}

let heroTimer;
function renderHero() {
  const next = upcoming()[0];
  const el = $("#hero");
  clearInterval(heroTimer);
  if (!next) {
    el.className = "hero empty";
    el.innerHTML = `<div><p class="when">Nothing to buy right now</p><p class="ticker">All clear</p>
      <p class="company">SplitSnag checks SEC filings every 15 minutes and puts the next round-up here.</p></div>`;
    return;
  }
  el.className = "hero";
  const per = next.profit != null ? Number(next.profit) : null;
  const n = accounts();
  const close = closeOf(next.buy_by);
  el.innerHTML = `
    <div>
      <p class="when">${next.buy_by === todayET() ? "Buy today" : "Next buy, " + esc(fmtDay(next.buy_by))} <span class="badge ${esc(next.verdict)}">${esc(VERDICT[next.verdict] || next.verdict)}</span></p>
      <h1 class="ticker">${esc(next.ticker)}</h1>
      <p class="company">${esc(next.company || "")}</p>
      <div class="frac" aria-label="Each share you hold becomes 1/${esc(next.ratio ?? "?")} of a share, which is rounded up to 1 whole share">
        <span class="f"><span>1</span><i></i><span>${esc(next.ratio ?? "?")}</span></span>
        <span class="to">of a share after the split, rounded up to</span>
        <span class="whole">1</span>
      </div>
    </div>
    <div class="hero-side">
      <div class="count" id="count" aria-live="off"></div>
      <p class="deadline">Own 1 share at the close, <strong>${esc(fmtTime(close))}</strong> on ${esc(fmtDay(next.buy_by))}</p>
      <div class="est">
        <p><b>${per != null ? money(per) : "—"}</b><span>per account</span></p>
        <p><b>${per != null ? money(per * n) : "—"}</b><span>across ${n} broker${n > 1 ? "s" : ""}</span></p>
        <p><b>${next.price != null ? "$" + Number(next.price).toPrecision(3) : "—"}</b><span>price now</span></p>
      </div>
      <div class="actions">${actionButtons(next)}</div>
    </div>`;
  const tick = () => {
    const ms = close.getTime() - Date.now();
    const c = $("#count");
    if (!c) return;
    if (ms <= 0) { c.innerHTML = `<div><b>Closed</b><small>for today</small></div>`; return; }
    const d = Math.floor(ms / 864e5), h = Math.floor(ms / 36e5) % 24, m = Math.floor(ms / 6e4) % 60, s = Math.floor(ms / 1e3) % 60;
    const cell = (v, l) => `<div><b>${String(v).padStart(2, "0")}</b><small>${l}</small></div>`;
    c.innerHTML = (d ? cell(d, "days") : "") + cell(h, "hours") + cell(m, "min") + (d ? "" : cell(s, "sec"));
  };
  tick();
  heroTimer = setInterval(tick, 1000);
}

function stepsFor(s) {
  const t = todayET();
  const roundup = s.market_date ? addDays(s.market_date, 7) : null;
  const sold = ["sold", "closed"].includes(s.status);
  const steps = [
    ["Filed", s.filed, s.filed && s.filed <= t],
    ["Buy by", s.buy_by, ["bought", "selling", "sell_reminded", "sold", "closed"].includes(s.status) || (s.buy_by && s.buy_by < t)],
    ["Split", s.market_date, s.market_date && s.market_date <= t],
    ["Round-up", roundup, ["selling", "sold", "closed"].includes(s.status)],
    ["Sold", null, sold],
  ];
  const doneCount = steps.filter((x) => x[2]).length;
  const nowIdx = Math.min(doneCount, steps.length - 1);
  const pct = Math.max(0, (doneCount - 1) / (steps.length - 1)) * 100;
  return `<div class="track" aria-label="Progress"><span class="bar" style="width:calc(${pct}% - ${pct ? 0 : 0}px)"></span>${steps.map(([label, day, done], i) =>
    `<div class="step ${done ? "done" : i === nowIdx ? "now" : ""}"><b>${day ? esc(fmtDay(day)) : "—"}</b>${label}</div>`).join("")}</div>`;
}

function renderUpcoming() {
  const list = upcoming();
  $("#up-hint").textContent = list.length ? `${list.length} round-up${list.length > 1 ? "s" : ""} found in SEC filings` : "";
  $("#upcoming").innerHTML = list.length ? list.map((s) => `
    <li class="split">
      <div><div class="t">${esc(s.ticker)}</div><div class="r">1-for-${esc(s.ratio ?? "?")} split</div></div>
      <div>
        ${stepsFor(s)}
        <div class="meta"><span class="badge ${esc(s.verdict)}">${esc(VERDICT[s.verdict] || s.verdict)}</span>
          <span>${esc(FRACTION[s.method] || s.method)}${s.level === "participant" ? ", only at the broker level" : ""}</span>
          ${s.url ? `<a href="${esc(s.url)}" target="_blank" rel="noopener">Read the filing</a>` : ""}</div>
        ${(s.notes || []).length ? `<ul class="notes">${s.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : ""}
      </div>
      <div class="side">
        <div class="money-mini"><b>${s.profit != null ? money(s.profit) : "—"}</b><span>per account${s.price != null ? ", at $" + Number(s.price).toPrecision(3) : ""}</span></div>
        <div class="actions">${actionButtons(s)}</div>
      </div>
    </li>`).join("") : `<li class="empty-note">No upcoming round-ups. New ones show up here within 15 minutes of being filed.</li>`;
}

function renderMoney(p) {
  $("#pnl-total").textContent = money(p.total, true);
  $("#pnl-total").className = "big " + cls(p.total);
  $("#pnl-split").innerHTML = `${money(p.realized, true)} realized, ${money(p.unreal, true)} still open`;
  const bought = state.splits.filter((s) => p.by.has(s.id)).length;
  $("#facts").innerHTML = `
    <div><dt>Splits played</dt><dd>${bought}</dd></div>
    <div><dt>Round-up rate</dt><dd>${p.hitRate == null ? "—" : Math.round(p.hitRate * 100) + "%"}</dd></div>
    <div><dt>Accounts holding</dt><dd>${p.openAccts}</dd></div>
    <div><dt>Brokers</dt><dd>${(state.status?.info?.brokers || []).length || "—"}</dd></div>`;
  const svg = $("#pnl-chart");
  const pts = [{ v: 0 }, ...p.timeline];
  if (pts.length < 2) { svg.innerHTML = `<text x="0" y="80" fill="#8BA0C0" font-size="15">Profit builds here as round-up shares sell.</text>`; return; }
  const max = Math.max(...pts.map((x) => x.v), 0.01), min = Math.min(...pts.map((x) => x.v), 0);
  const X = (i) => (i / (pts.length - 1)) * 600, Y = (v) => 130 - ((v - min) / (max - min || 1)) * 120;
  const d = pts.map((x, i) => `${i ? "L" : "M"}${X(i).toFixed(1)},${Y(x.v).toFixed(1)}`).join("");
  svg.innerHTML = `<defs><linearGradient id="g" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#3B82F6" stop-opacity=".35"/><stop offset="1" stop-color="#3B82F6" stop-opacity="0"/></linearGradient></defs>
    <line x1="0" x2="600" y1="${Y(0)}" y2="${Y(0)}" stroke="#1D3557"/>
    <path d="${d}L600,130L0,130Z" fill="url(#g)"/><path d="${d}" fill="none" stroke="#3B82F6" stroke-width="2.5" vector-effect="non-scaling-stroke"/>`;
}

function renderPositions(p) {
  const rows = state.splits.filter((s) => ["bought", "selling", "sell_reminded"].includes(s.status));
  if (!rows.length) { $("#positions").innerHTML = `<p class="empty-note">Nothing open. Bought splits show here until every round-up share is sold.</p>`; return; }
  $("#positions").innerHTML = `<table class="ptable"><thead><tr><th>Split</th><th>Brokers</th><th>Profit</th></tr></thead><tbody>${rows.map((s) => {
    const x = p.by.get(s.id);
    const pills = x ? Object.entries(x.brokers).map(([b, v]) => {
      const done = v.roundups + v.leftovers;
      return `<span class="pill ${done >= v.bought ? "ok" : "wait"}">${esc(b)} ${done}/${v.bought}</span>`;
    }).join("") : "";
    return `<tr><td><span class="tk">${esc(s.ticker)}</span><br><span class="hint">split ${esc(fmtDay(s.market_date))}</span></td><td><div class="pills">${pills}</div></td>
      <td class="${cls(x ? x.realized + x.unreal : 0)}">${x ? money(x.realized + x.unreal, true) : "—"}</td></tr>`;
  }).join("")}</tbody></table>`;
}

function renderBrokers(p) {
  const configured = state.status?.info?.brokers || [];
  const names = [...new Set([...Object.keys(p.brokers), ...configured])];
  $("#brokers").innerHTML = names.length ? names.map((n) => {
    const b = p.brokers[n] || { roundups: 0, leftovers: 0, pl: 0 };
    const done = b.roundups + b.leftovers, rate = done ? b.roundups / done : null;
    return `<li><span>${esc(n[0].toUpperCase() + n.slice(1))}</span><span class="meter" aria-hidden="true"><i style="width:${rate == null ? 0 : Math.round(rate * 100)}%"></i></span>
      <span class="pct">${rate == null ? "—" : Math.round(rate * 100) + "%"}</span></li>`;
  }).join("") : `<li class="empty-note">Brokers appear once your PC connects.</li>`;
}

function renderFeed() {
  $("#activity").innerHTML = state.events.length ? state.events.slice(0, 40).map((e) =>
    `<li><time datetime="${esc(e.at)}">${esc(new Date(e.at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }))}</time><strong>${esc(e.title)}</strong>${e.body ? `<p>${esc(e.body.replace(/https?:\/\/\S+/g, "").trim())}</p>` : ""}</li>`).join("")
    : `<li class="empty-note">Activity from your PC shows up here.</li>`;
  const t = todayET();
  const past = state.splits.filter((s) => s.status === "skipped" || s.verdict === "SKIP" || ["sold", "closed", "gave_up", "dry_bought"].includes(s.status) || (s.buy_by && s.buy_by < t && !["bought", "selling", "sell_reminded"].includes(s.status)))
    .sort((a, b) => String(b.market_date).localeCompare(String(a.market_date))).slice(0, 40);
  $("#history").innerHTML = past.length ? past.map((s) => `<li><time>${esc(fmtDay(s.market_date))}</time><strong>${esc(s.ticker)}</strong> 1-for-${esc(s.ratio ?? "?")}
    <p>${s.verdict === "SKIP" ? esc(FRACTION[s.method] || "Skipped") : esc(STATUS[s.status] || s.status)}</p></li>`).join("") : `<li class="empty-note">Nothing yet.</li>`;
}

function render() {
  const p = pnl();
  renderEngine(); renderHero(); renderMoney(p); renderUpcoming(); renderPositions(p); renderBrokers(p); renderFeed();
}

// ---------- actions ----------
function toast(msg) { const t = $("#toast"); t.textContent = msg; t.classList.add("show"); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove("show"), 3200); }
document.addEventListener("click", async (e) => {
  const b = e.target.closest("button[data-act]");
  if (!b) return;
  const id = b.dataset.id, action = b.dataset.act, ticker = id.split("|")[0];
  b.disabled = true;
  try {
    if (!DEMO) {
      const r = await fetch(API + "/command", { method: "POST", headers: { "x-snag-key": getKey(), "content-type": "application/json" }, body: JSON.stringify({ split_id: id, action }) });
      if (!r.ok) throw new Error(String(r.status));
    }
    sent.set(id, action);
    toast(action === "approve" ? `Approval sent. Your PC buys ${ticker} on its buy day.` : `${ticker} skipped. Your PC won’t buy it.`);
    render();
  } catch {
    b.disabled = false;
    toast("Couldn’t reach the server. Check your connection and try again.");
  }
});

// ---------- settings ----------
$("#settings-btn").addEventListener("click", () => {
  const box = $("#qr");
  box.innerHTML = "";
  if (window.QRCode && getKey()) new QRCode(box, { text: location.origin + location.pathname + "#k=" + getKey(), width: 180, height: 180 });
  $("#ext-state").textContent = document.documentElement.dataset.snagExtension ? "The extension is installed and paired." : "No extension detected in this browser.";
  $("#settings").showModal();
});
$("#signout").addEventListener("click", () => { localStorage.removeItem(KEY_NAME); location.reload(); });

// ---------- boot ----------
function showGate(msg = "") { $("#app").hidden = true; $("#gate").hidden = false; $("#gate-error").textContent = msg; }
$("#gate-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const k = $("#gate-key").value.trim();
  if (!/^snag_dash_[A-Za-z0-9_\-]{10,}$/.test(k)) { $("#gate-error").textContent = "That doesn’t look like a dashboard key. It starts with snag_dash_."; return; }
  localStorage.setItem(KEY_NAME, k);
  start();
});

async function refresh() {
  try { await load(); sent = new Map(); render(); } catch (err) { if (String(err.message) !== "unauthorized") console.warn(err); }
}
async function start() {
  $("#gate").hidden = true; $("#app").hidden = false;
  await refresh();
  clearInterval(start.t);
  start.t = setInterval(refresh, 30000);
}
takeKeyFromLink();
if (DEMO || getKey()) start(); else showGate();

// ---------- demo data (only with ?demo) ----------
function demoData() {
  const t = todayET();
  const s = (ticker, company, ratio, buyIn, verdict, status, price, extra = {}) => {
    const buy_by = addDays(t, buyIn), market_date = addDays(buy_by, 1);
    return { id: `${ticker}|${market_date}`, ticker, company, ratio, buy_by, market_date, filed: addDays(t, buyIn - 4), verdict, status,
      method: verdict === "SKIP" ? "cash" : "round_up", level: verdict === "RISKY" ? "participant" : "unspecified", price, profit: +(price * ratio - price).toFixed(2), url: "https://www.sec.gov/", notes: [], ...extra };
  };
  const splits = [
    s("BGL", "Blue Gold Limited", 20, 0, "GO", "alerted", 0.0358),
    s("MEGL", "Magic Empire Global Ltd", 100, 2, "GO", "alerted", 0.1456),
    s("KAPA", "Kairos Pharma, Ltd.", 10, 4, "GO", "approved", 0.275),
    s("BLNK", "Blink Energy Co.", 30, 6, "RISKY", "alerted", 0.41, { notes: ["Rounds up at the DTC participant (broker) level; your account may not get the share."] }),
    s("AIFC", "AI Financial Corp", 40, -6, "GO", "selling", 2.31),
    s("PCSA", "Processa Pharmaceuticals", 9, -3, "GO", "bought", 1.9),
    s("FULC", "Fulcrum Therapeutics", 30, -1, "SKIP", "skipped", 0.5),
  ];
  const f = (split, broker, side, qty, price, daysAgo) => ({ id: Math.random().toString(36).slice(2), split_id: split, broker, side, qty, price, at: new Date(Date.now() - daysAgo * 864e5).toISOString() });
  const aifc = splits[4].id, pcsa = splits[5].id;
  const fills = [
    ...["fidelity", "public", "robinhood", "schwab", "webull"].map((b) => f(aifc, b, "buy", 1, 0.06, 8)),
    f(aifc, "fidelity", "sell", 1, 2.38, 2), f(aifc, "schwab", "sell", 1, 2.31, 1.5), f(aifc, "webull", "sell", 1, 2.29, 1),
    ...["fidelity", "public", "schwab", "sofi"].map((b) => f(pcsa, b, "buy", 1, 0.21, 4)),
  ];
  return {
    status: { heartbeat: new Date().toISOString(), info: { dry_run: true, auto_buy: true, brokers: ["robinhood", "public", "fidelity", "sofi", "schwab", "webull"], last_scan: new Date(Date.now() - 4 * 6e4).toISOString() } },
    splits, fills, pending: [],
    events: [
      { at: new Date(Date.now() - 2 * 6e4).toISOString(), title: "New split: BGL", body: "BGL 1-for-20 GO, buy by today ~$0.68/acct. will auto-buy." },
      { at: new Date(Date.now() - 3 * 36e5).toISOString(), title: "Sold AIFC", body: "Fidelity: 1/1 | Schwab: 1/1" },
      { at: new Date(Date.now() - 26 * 36e5).toISOString(), title: "Bought 1 PCSA", body: "Fidelity: 1/1 | Public: 1/1 | Schwab: 1/1 | Sofi: 1/1" },
    ],
  };
}
