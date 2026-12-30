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
let state = { status: null, splits: [], fills: [], events: [], pending: [], locks: [] };
let sent = new Map(); // split id -> action sent this session

async function load() {
  if (DEMO) { state = demoData(); return; }
  const r = await fetch(API + "/feed", { headers: { "x-snag-key": getKey() } });
  if (r.status === 401) { localStorage.removeItem(KEY_NAME); showGate("That key didn’t work. Paste the dashboard key from your PC."); throw new Error("unauthorized"); }
  if (!r.ok) throw new Error("feed " + r.status);
  state = await r.json();
  state.locks = state.locks || [];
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
  // live holdings by ticker|broker. Public shows a temporary symbol (like F047306) while a split settles: those
  // are matched to the split at that broker holding the same number of accounts.
  const held = new Map(), temp = [];
  for (const h of (state.status && state.status.holdings) || []) {
    const k = String(h.ticker).toUpperCase() + "|" + h.broker;
    const prev = held.get(k);
    held.set(k, prev ? { ...prev, value: prev.value + Number(h.value || 0), accounts: prev.accounts + Number(h.accounts || 0) } : { ...h, value: Number(h.value || 0), accounts: Number(h.accounts || 0) });
    if (/^[A-Z]\d{6}$/.test(String(h.ticker))) temp.push({ ...h, used: false });
  }
  const today = todayET();
  let realized = 0, unreal = 0, openAccts = 0, hits = 0, done = 0, missing = 0;
  const brokers = {}, timeline = [];
  for (const [id, p] of by) {
    const cpa = p.bought ? p.cost / p.bought : 0;
    const closed = p.roundups + p.leftovers;
    p.realized = p.proceeds - cpa * closed;
    p.open = Math.max(0, p.bought - closed);
    const s = splits.get(id);
    const tk = String((s && s.ticker) || id.split("|")[0]).toUpperCase();
    const split = !!(s && s.market_date && s.market_date <= today);
    p.unreal = 0; p.missing = 0; p.value = 0;
    for (const [name, b] of Object.entries(p.brokers)) {
      const ob = Math.max(0, b.bought - b.roundups - b.leftovers);
      b.missing = 0;
      if (!ob) continue;
      let h = held.get(tk + "|" + name);
      if (!h) {
        const t = ob >= 3 && temp.find((x) => !x.used && x.broker === name && Number(x.accounts) === ob);
        if (t) { t.used = true; h = t; }
      }
      if (h && Number(h.price) > 0) {
        const v = Number(h.value) * Math.min(1, ob / (Number(h.accounts) || ob));
        p.value += v; p.unreal += v - cpa * ob;
      } else if (!h && split) {
        b.missing = ob; p.missing += ob;  // gone from the account, no sale recorded yet: counted at cost
      }
    }
    realized += p.realized; unreal += p.unreal; openAccts += p.open - p.missing; hits += p.roundups; done += closed; missing += p.missing;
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
    // a round-up sell closes one account per share; a leftover sell closes one account
    run += Number(f.qty) * Number(f.price || 0) - cpaOf(f.split_id) * (f.side === "sell" ? Number(f.qty) : 1);
    timeline.push({ at: f.at, v: run });
  }
  return { by, realized, unreal, total: realized + unreal, openAccts, missing, hitRate: done ? hits / done : null, brokers, timeline };
}

// ---------- render ----------
const VERDICT = { GO: "Go", RISKY: "Risky", CHECK: "Check", SKIP: "Skip" };
const FRACTION = { round_up: "Rounds up", cash: "Cash for the fraction", nearest: "Nearest share", round_down: "Rounds down", mixed: "Mixed terms", unknown: "Terms not stated" };
const STATUS = { new: "New", alerted: "Waiting for buy day", approved: "Approved", skipped: "Skipped", bought: "Bought", dry_bought: "Dry-run bought", selling: "Selling", sell_reminded: "Selling", sold: "Sold", closed: "Closed", gave_up: "Closed" };
const accounts = () => {
  const ok = (state.status?.health || []).filter((h) => h.state === "ok");
  if (ok.length) return Math.max(1, ok.reduce((n, h) => n + (h.accounts?.length || h.configured || 0), 0));
  return Math.max(1, (state.status?.info?.brokers || []).length);
};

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
    ${(() => { const c = connected(); return c.hs.length ? `<a class="chip keep acct-chip ${c.bad.length ? "warn" : ""}" href="#lg-h">${c.accts} accounts connected${c.bad.length ? ` · ${c.bad.length} login problem${c.bad.length > 1 ? "s" : ""}` : ""}</a>` : ""; })()}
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

const TO_BUY = new Set(["new", "alerted", "approved", "buying"]);
const IN_WORKS = new Set(["bought", "dry_bought", "selling", "sell_reminded"]);
// the top card is only for a split you still have to buy; once it's bought it moves to "In the works"
const toBuy = () => upcoming().filter((s) => TO_BUY.has(s.status));

function stageOf(s) {
  const t = todayET();
  if (s.market_date && s.market_date > t) return `Bought · splits ${fmtDay(s.market_date)}`;
  if (["selling", "sell_reminded"].includes(s.status)) return "Selling the round-ups";
  return "Split done · watching for round-ups";
}

let heroTimer;
function renderHero(p) {
  const next = toBuy()[0];
  const el = $("#hero");
  clearInterval(heroTimer);
  if (!next) {
    p = p || pnl();
    const works = state.splits.filter((s) => IN_WORKS.has(s.status))
      .sort((a, b) => String(a.market_date || "9").localeCompare(String(b.market_date || "9")));
    const byHand = works.filter((s) => (s.books || []).some((k) => k.state === "manual")).length;
    el.className = "hero idle";
    el.innerHTML = `
      <div>
        <p class="when">Nothing left to buy</p>
        <p class="pl ${p.total >= 0 ? "up" : "down"}">${esc(money(p.total, true))}</p>
        <p class="company">Total P&amp;L · ${esc(money(p.realized, true))} realized, ${esc(money(p.unreal, true))} still open${p.hitRate != null ? ` · ${Math.round(p.hitRate * 100)}% rounded up` : ""}${p.missing ? ` · ${p.missing} accounts with no sale recorded` : ""}</p>
        <p class="hint">SplitSnag checks SEC filings every 15 minutes. The next split to buy shows up here.</p>
      </div>
      <div class="hero-side">
        <h2 class="works-h">In the works${works.length ? ` <span>${works.length}</span>` : ""}</h2>
        ${works.length ? `<ul class="works">${works.slice(0, 6).map((s) => {
          const o = p.by.get(s.id);
          return `<li><span class="tk">${esc(s.ticker)}</span><span class="st">${esc(stageOf(s))}</span>${o && o.missing ? `<span class="n gone" title="These shares left the account but no sale was recorded yet. SplitSnag checks the broker's history for the cash.">${o.missing} not found</span>` : o && o.open ? `<span class="n">${o.open} acct${o.open > 1 ? "s" : ""}</span>` : ""}</li>`;
        }).join("")}</ul>${works.length > 6 ? `<p class="hint">+${works.length - 6} more on the Hold &amp; sell tab</p>` : ""}`
          : `<p class="hint">Nothing waiting on a split. Bought tickers show here until they're sold.</p>`}
        ${byHand ? `<p class="hint">Fidelity is by hand: check the alerts for what to buy or sell there.</p>` : ""}
      </div>`;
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
        <p><b>${per != null ? money(per * n) : "—"}</b><span>across ${n} ${(state.status?.health || []).some((h) => h.state === "ok") ? "account" : "broker"}${n > 1 ? "s" : ""}</span></p>
        <p><b>${next.price != null ? "$" + Number(next.price).toPrecision(3) : "—"}</b><span>price now</span></p>
      </div>
      <div class="actions">${actionButtons(next)}</div>
    </div>
    ${heroBooks(next)}`;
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
  $("#pnl-split").innerHTML = `${money(p.realized, true)} realized, ${money(p.unreal, true)} still open${p.missing ? `, ${p.missing} accounts with no sale recorded (counted at cost)` : ""}`;
  const bought = state.splits.filter((s) => p.by.has(s.id)).length;
  $("#facts").innerHTML = `
    <div><dt>Splits played</dt><dd>${bought}</dd></div>
    <div><dt>Round-up rate</dt><dd>${p.hitRate == null ? "—" : Math.round(p.hitRate * 100) + "%"}</dd></div>
    <div><dt>Accounts holding</dt><dd>${p.openAccts}</dd></div>
    <div><dt>Accounts connected</dt><dd>${(() => { const c = connected(); return c.hs.length ? `<a class="fact-link" href="#lg-h">${c.accts}</a><small>${c.ok.length} of ${c.hs.length} brokers${c.bad.length ? `, ${c.bad.length} problem` : ""}</small>` : "—"; })()}</dd></div>`;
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
      if (v.missing) return `<span class="pill wait gone" title="Not in the account anymore and no sale recorded yet">${esc(b)} ${done}/${v.bought} · ${v.missing} not found</span>`;
      return `<span class="pill ${done >= v.bought ? "ok" : "wait"}">${esc(b)} ${done}/${v.bought}</span>`;
    }).join("") : "";
    return `<tr><td><span class="tk">${esc(s.ticker)}</span><br><span class="hint">split ${esc(fmtDay(s.market_date))}</span></td><td><div class="pills">${pills}</div></td>
      <td class="${cls(x ? x.realized + x.unreal : 0)}">${x ? money(x.realized + x.unreal, true) : "—"}</td></tr>`;
  }).join("")}</tbody></table>`;
}

// accounts a broker said were short on cash at the last buy: add money there before the next buy-by close
function renderCash() {
  const rows = health().flatMap((h) => (h.low_cash || []).map((c) => ({ ...c, broker: h.broker })));
  let box = document.getElementById("cash-alert");
  if (!box) {
    const up = document.getElementById("upcoming")?.closest("section");
    if (!up) return;
    box = document.createElement("section");
    box.id = "cash-alert"; box.className = "block"; box.dataset.panel = "overview";
    box.setAttribute("role", "status");
    up.parentNode.insertBefore(box, up);
  }
  box.hidden = !rows.length;
  if (!rows.length) { box.innerHTML = ""; return; }
  box.innerHTML = `<div class="block-head"><h2>\u{1F4B5} Needs cash</h2><p class="hint">These accounts couldn\u2019t buy. Add a few dollars; SplitSnag retries before the buy-by close and clears this when it buys.</p></div>
    <ul class="brokers">${rows.map((c) => `<li><span><b>${esc(bname(c.broker))} ${esc(c.account)}</b></span><span>${esc(c.need || "not enough cash")}</span><span class="pct">${esc(c.ticker || "")}</span></li>`).join("")}</ul>`;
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

// ---------- broker logins + who has what ----------
const BNAME = { public: "Public", fidelity: "Fidelity", schwab: "Schwab", robinhood: "Robinhood", sofi: "SoFi", firstrade: "Firstrade",
  webull: "Webull", tastytrade: "tastytrade", tradier: "Tradier", vanguard: "Vanguard", wellsfargo: "Wells Fargo", fennel: "Fennel" };
const bname = (b) => BNAME[b] || (b ? b[0].toUpperCase() + b.slice(1) : "");
const LOGIN = { ok: ["Logged in", "ok"], failed: ["Login problem", "bad"], not_set_up: ["Not set up", "none"], unknown: ["Not checked yet", "none"] };
const BOOK = {
  bought: ["✓", "Bought"], owned: ["●", "Already owned"], sold: ["$", "Sold"], dry_run: ["✓", "Dry run"],
  waiting: ["…", "Waiting for buy day"], missed: ["✕", "Didn’t get it"], login_problem: ["!", "Login problem"],
  skipped: ["–", "Skipped"], not_set_up: ["", "Not set up"], manual: ["✋", "Buy by hand"],
};
// Shares bought for a split that hasn't finished (split pending, or round-up not in yet) must not be sold by
// accident: selling them gives up the round-up. SplitSnag refuses these unless you press "Sell anyway".
const PROTECT = new Set(["new", "alerted", "approved", "buying", "bought", "dry_bought"]);
function protectedWhy(t) {
  const today = todayET();
  const s = state.splits.filter((x) => x.ticker === t && PROTECT.has(x.status))
    .sort((a, b) => String(b.market_date).localeCompare(String(a.market_date)))[0];
  if (!s || !s.market_date || s.market_date < addDays(today, -14)) return "";
  return s.market_date > today ? `Bought for split · splits ${fmtDay(s.market_date)}` : "Split done · waiting for the round-up";
}
// Your own locks: tickers you keep as investments. SplitSnag never treats them as leftovers or sells them in bulk.
const lockFlip = new Map(); // ticker -> locked, while the change is on its way
const isLocked = (t) => lockFlip.has(t) ? lockFlip.get(t) : (state.locks || []).includes(t) || (state.status?.holdings || []).some((h) => h.ticker === t && h.locked);
document.addEventListener("click", async (e) => {
  const b = e.target.closest("button[data-lock]");
  if (!b) return;
  const t = b.dataset.lock, lock = !isLocked(t);
  b.disabled = true;
  try {
    if (!DEMO) {
      const r = await fetch(API + "/command", { method: "POST", headers: { "x-snag-key": getKey(), "content-type": "application/json" }, body: JSON.stringify({ action: lock ? "lock" : "unlock", ticker: t }) });
      if (!r.ok) throw new Error(String(r.status));
    }
    lockFlip.set(t, lock);
    state.locks = lock ? [...new Set([...(state.locks || []), t])] : (state.locks || []).filter((x) => x !== t);
    toast(lock ? `${t} locked. SplitSnag won’t treat it as a leftover or sell it in bulk.` : `${t} unlocked.`);
    render();
  } catch {
    toast("Couldn’t reach the server. Check your connection and try again.");
  } finally { b.disabled = false; }
});
const health = () => state.status?.health || [];
const brokerOrder = () => {
  const h = health().map((x) => x.broker);
  return h.length ? h : (state.status?.info?.brokers || []);
};
const activeBrokers = () => brokerOrder().filter((b) => {
  const h = health().find((x) => x.broker === b);
  return !h || h.state !== "not_set_up" || state.splits.some((s) => (s.books || []).some((k) => k.broker === b && k.state !== "not_set_up"));
});

function connected() {
  const hs = (state.status?.health || []).filter((h) => h.state !== "not_set_up");
  const ok = hs.filter((h) => h.state === "ok"), bad = hs.filter((h) => h.state === "failed");
  return { hs, ok, bad, accts: ok.reduce((n, h) => n + (h.accounts?.length || h.configured || 0), 0) };
}

function renderLogins() {
  const hs = health();
  const pending = state.pending.some((p) => p.action === "check_logins") || sent.has("*");
  const btn = $("#check-logins");
  btn.disabled = pending;
  btn.textContent = pending ? "Checking… (your PC logs in to each broker)" : "Check logins now";
  if (!hs.length) {
    $("#logins").innerHTML = `<li class="empty-note">Login status shows here after your PC restarts with the latest SplitSnag.</li>`;
    $("#lg-hint").textContent = ""; $("#lg-sum").innerHTML = "";
    return;
  }
  const c = connected();
  const last = hs.map((h) => h.checked_at).filter(Boolean).sort().pop();
  $("#lg-hint").textContent = last ? `Checked ${ago(last)}` : "";
  $("#lg-sum").innerHTML = `<div class="lg-total"><b>${c.accts}</b><span>account${c.accts === 1 ? "" : "s"} connected</span></div>
    <div class="lg-parts">${c.ok.map((h) => `<span class="chip ok-chip">${esc(bname(h.broker))} <b>${h.accounts?.length || h.configured || 0}</b></span>`).join("")}
      ${c.bad.map((h) => `<span class="chip bad-chip">${esc(bname(h.broker))} login problem</span>`).join("")}</div>
    <p class="hint">${c.ok.length} of ${c.hs.length} brokers logged in${c.bad.length ? ` · ${c.bad.length} need${c.bad.length === 1 ? "s" : ""} attention` : ""}</p>`;
  const order = { ok: 0, failed: 1, unknown: 2, not_set_up: 3 };
  // only brokers you're signed into by default; the ones not set up sit behind a show/hide toggle (remembered here)
  let showAll = false;
  try { showAll = localStorage.getItem("snag_show_unset_logins") === "1"; } catch (e) { /* storage off: stay hidden */ }
  const unset = hs.filter((h) => h.state === "not_set_up");
  const shown = showAll ? hs : hs.filter((h) => h.state !== "not_set_up");
  const toggle = unset.length ? `<li class="login-toggle" style="list-style:none;grid-column:1/-1;border:0;background:none;padding:0"><button class="btn small ghost" type="button" data-unset-toggle>${showAll ? `Hide ${unset.length} not set up` : `Show ${unset.length} not set up (${unset.map((h) => esc(bname(h.broker))).join(", ")})`}</button></li>` : "";
  $("#logins").innerHTML = [...shown].sort((a, b) => order[a.state] - order[b.state]).map((h) => {
    const [label, tone] = LOGIN[h.state] || LOGIN.unknown;
    const n = h.accounts?.length || 0;
    const count = h.state === "not_set_up" ? "" : `<p class="acct-n"><b>${n || h.configured || 0}</b> account${(n || h.configured) === 1 ? "" : "s"}${h.configured && n && h.configured !== n ? ` <span class="hint">from ${h.configured} login${h.configured > 1 ? "s" : ""}</span>` : ""}</p>`;
    const list = n ? `<details><summary>Show accounts</summary><ul>${h.accounts.map((a) => `<li>${esc(a)}</li>`).join("")}</ul></details>` : "";
    return `<li class="login ${tone}">
      <div class="login-top"><strong>${esc(bname(h.broker))}</strong><span class="lstate"><span class="dot ${tone === "ok" ? "on" : tone === "bad" ? "off" : ""}"></span>${label}</span></div>
      ${count}
      ${h.state === "failed" && h.error ? `<p class="lerr">${esc(h.error)}</p>` : ""}
      ${h.state === "not_set_up" ? `<p class="hint">Run SplitSnag Brokers on your PC to add it.</p>` : h.checked_at ? `<p class="hint">Checked ${esc(ago(h.checked_at))}</p>` : ""}
      ${list}</li>`;
  }).join("") + toggle;
}
document.addEventListener("click", (e) => {
  if (!e.target.closest("[data-unset-toggle]")) return;
  try { localStorage.setItem("snag_show_unset_logins", localStorage.getItem("snag_show_unset_logins") === "1" ? "0" : "1"); } catch (err) { /* ignore */ }
  renderLogins();
});

function bookRows() {
  const t = todayET(), since = addDays(t, -30);
  return state.splits.filter((s) => s.verdict !== "SKIP" && (s.buy_by >= t || ["bought", "dry_bought", "selling", "sell_reminded", "sold", "closed", "buying"].includes(s.status) || (s.buy_by >= since && s.status !== "skipped")))
    .sort((a, b) => {
      const fa = a.buy_by >= t, fb = b.buy_by >= t;
      if (fa !== fb) return fa ? -1 : 1;                       // upcoming first, soonest at the top
      return fa ? String(a.buy_by).localeCompare(String(b.buy_by)) : String(b.buy_by).localeCompare(String(a.buy_by));
    });
}
function cell(k) {
  if (!k) return `<td class="bk none" title="No data yet">·</td>`;
  const [mark, label] = BOOK[k.state] || ["?", k.state];
  const frac = k.total > 1 && ["bought", "owned", "sold", "dry_run"].includes(k.state) ? `<small>${k.have}/${k.total}</small>` : "";
  const tip = label + (k.note ? ": " + k.note : "") + (k.total ? ` (${k.have} of ${k.total} accounts)` : "");
  return `<td class="bk ${esc(k.state)}" title="${esc(tip)}"><span class="mk" aria-label="${esc(tip)}">${mark}</span>${frac}</td>`;
}
function renderBooks() {
  const rows = bookRows(), cols = activeBrokers();
  const legend = ["bought", "owned", "sold", "waiting", "missed", "login_problem", "dry_run"];
  $("#legend").innerHTML = legend.map((k) => `<li><span class="bk ${k}"><span class="mk">${BOOK[k][0]}</span></span>${BOOK[k][1]}</li>`).join("");
  if (!rows.length) { $("#books").innerHTML = `<p class="empty-note">Splits you can buy show here with a mark for every broker.</p>`; return; }
  if (!rows.some((s) => (s.books || []).length)) {
    $("#books").innerHTML = `<p class="empty-note">Restart SplitSnag on your PC to fill this in.</p>`; return;
  }
  const off = brokerOrder().filter((b) => !cols.includes(b));
  $("#books").innerHTML = `<table class="grid"><thead><tr><th scope="col">Ticker</th>${cols.map((b) => `<th scope="col">${esc(bname(b))}</th>`).join("")}<th scope="col">Got it</th></tr></thead><tbody>
    ${rows.map((s) => {
      const by = Object.fromEntries((s.books || []).map((k) => [k.broker, k]));
      const got = cols.filter((b) => ["bought", "owned", "sold", "dry_run"].includes(by[b]?.state)).length;
      const live = cols.filter((b) => by[b] && by[b].state !== "not_set_up").length;
      return `<tr><th scope="row"><span class="tk">${esc(s.ticker)}</span><span class="hint">${s.buy_by >= todayET() ? "buy by " : ""}${esc(fmtDay(s.buy_by))}</span></th>
        ${cols.map((b) => cell(by[b])).join("")}<td class="got ${got && got === live ? "all" : ""}">${got}/${live}</td></tr>`;
    }).join("")}</tbody></table>` + (off.length ? `<p class="hint off">Not set up: ${off.map(bname).join(", ")}</p>` : "");
}
// ---------- everything you hold ----------
function renderHoldings() {
  const all = state.status?.holdings || [];
  if (!all.length) {
    $("#holdings").innerHTML = `<p class="empty-note">Your positions show here after the next login check.</p>`;
    $("#hd-hint").textContent = ""; return;
  }
  const q = $("#hd-q").value.trim().toUpperCase(), leftOnly = $("#hd-left").checked;
  const brokers = [...new Set(all.map((h) => h.broker))].sort((a, b) => brokerOrder().indexOf(a) - brokerOrder().indexOf(b));
  const by = new Map();
  for (const h of all) { if (!by.has(h.ticker)) by.set(h.ticker, {}); by.get(h.ticker)[h.broker] = h; }
  let tickers = [...by.keys()].sort();
  const isLeft = (t) => !isLocked(t) && Object.values(by.get(t)).some((h) => h.fractions > 0 && h.leftover);
  const nLeft = tickers.filter(isLeft).length;
  const total = all.reduce((n, h) => n + (h.value || 0), 0);
  $("#hd-hint").textContent = `${tickers.length} tickers · ${money(total)} · ${nLeft} with leftovers`;
  if (q) tickers = tickers.filter((t) => t.includes(q));
  if (leftOnly) tickers = tickers.filter(isLeft);
  const cellH = (h) => {
    if (!h) return `<td class="hc none">·</td>`;
    const whole = h.whole ? `<b>${h.whole}</b> acct${h.whole > 1 ? "s" : ""} × ${h.qty / Math.max(1, h.accounts) >= 1 ? Math.round((h.qty) / h.accounts) : 1}` : "";
    let tag = "";
    if (h.fractions) {
      const when = h.sell_on ? fmtDay(h.sell_on) : "";
      tag = h.leftover === "selling" ? `<span class="lt selling">Selling</span>`
        : h.leftover === "cant_sell" ? `<span class="lt bad" title="The broker won’t sell this fraction">Can’t sell</span>`
        : `<span class="lt wait" title="Leftover fraction">${h.fractions} leftover${h.fractions > 1 ? "s" : ""}${when ? ", sells " + esc(when) : ""}</span>`;
    }
    const queued = sellPending(h.ticker, h.broker);
    const lock = protectedWhy(h.ticker);
    if (lock) tag = `<span class="lt lock" title="Selling now gives up the round-up">${esc(lock)}</span>`;
    else if (h.fractions && !h.leftover) tag = "";
    if (isLocked(h.ticker)) tag = `<span class="lt kept" title="You locked it: not a leftover, never sold in bulk">Kept</span>`;
    const sell = queued ? `<span class="lt selling">Sell sent</span>`
      : lock ? `<button type="button" class="sell-btn locked" data-sell="${esc(h.ticker)}|${esc(h.broker)}" aria-label="${esc(h.ticker)} at ${esc(bname(h.broker))} is protected: ${esc(lock)}">🔒 Locked</button>`
      : `<button type="button" class="sell-btn" data-sell="${esc(h.ticker)}|${esc(h.broker)}" aria-label="Sell ${esc(h.ticker)} at ${esc(bname(h.broker))}">Sell</button>`;
    return `<td class="hc" title="${esc(`${bname(h.broker)}: ${h.qty} shares in ${h.accounts} account${h.accounts > 1 ? "s" : ""}, ${money(h.value)}`)}">${whole}${whole && tag ? "<br>" : ""}${tag}<div class="hc-sell">${sell}</div></td>`;
  };
  const left = leftoverPlan();
  const bulk = left.tickers.length ? `<div class="bulk-bar"><button type="button" class="btn danger" id="sell-left">Sell all leftovers · ${left.tickers.length} ticker${left.tickers.length > 1 ? "s" : ""} · ~${money(left.value)}</button>
    <span class="hint">Every leftover fraction at every broker, in one go. Skips split-pending and locked tickers${left.locked ? ` (${left.locked})` : ""}. Robinhood pieces under $1 go out as Sell All.</span></div>` : "";
  $("#holdings").innerHTML = bulk + (tickers.length ? `<table class="grid hold"><thead><tr><th scope="col">Ticker</th>${brokers.map((b) => `<th scope="col">${esc(bname(b))}</th>`).join("")}<th scope="col">Value</th><th scope="col"><span class="sr">Sell everywhere</span></th></tr></thead><tbody>
    ${tickers.map((t) => {
      const row = by.get(t), val = Object.values(row).reduce((n, h) => n + (h.value || 0), 0);
      const lk = protectedWhy(t);
      const mine = isLocked(t);
      const lockBtn = `<button type="button" class="lock-btn${mine ? " on" : ""}" data-lock="${esc(t)}" aria-pressed="${mine}" title="${mine ? "Unlock: SplitSnag may treat fractions as leftovers again" : "Lock: keep this ticker, never treat it as a leftover"}">${mine ? "🔒 Locked" : "Lock"}</button>`;
      return `<tr class="${lk || mine ? "locked-row" : ""}"><th scope="row"><span class="tk">${esc(t)}</span>${lk ? `<span class="lock-pill">🔒 Split pending</span>` : ""}${lockBtn}</th>${brokers.map((b) => cellH(row[b])).join("")}<td class="num-t">${money(val)}</td><td>${Object.keys(row).length > 1 ? `<button type="button" class="sell-btn all${lk ? " locked" : ""}" data-sell="${esc(t)}|all">${lk ? "🔒 Locked" : "Sell all"}</button>` : ""}</td></tr>`;
    }).join("")}</tbody></table>` : `<p class="empty-note">No tickers match.</p>`);
}
$("#hd-q").addEventListener("input", renderHoldings);
// every leftover fraction you can sell right now (not split-pending, not already sent, not "can't sell")
function leftoverPlan() {
  const out = new Set(); let value = 0, locked = 0;
  for (const h of state.status?.holdings || []) {
    if (!h.fractions || !h.leftover || h.leftover === "cant_sell") continue;
    if (protectedWhy(h.ticker) || isLocked(h.ticker)) { locked++; continue; }
    if (sellPending(h.ticker, h.broker)) continue;
    out.add(h.ticker);
    value += Math.max(0, (h.qty || 0) - (h.whole || 0)) * (h.price || 0);
  }
  return { tickers: [...out].sort(), value, locked };
}

// ---------- manual sells ----------
const sellPending = (t, b) => state.pending.some((p) => p.action === "sell" && (p.split_id === `${t}|${b}` || p.split_id === `${t}|all`))
  || sent.has(`sell:${t}|${b}`) || sent.has(`sell:${t}|all`);
const WHAT = { all: "everything you hold", whole: "the whole shares", fraction: "the leftover fraction" };
function heldText(t) {
  const rows = (state.status?.holdings || []).filter((h) => h.ticker === t);
  if (!rows.length) return (state.status?.holdings || []).length
    ? `You don’t hold ${t} at any broker, as of the last login check.`
    : `Holdings show after the next login check, so SplitSnag looks up ${t} when it sells.`;
  const lk = protectedWhy(t);
  return (lk ? `⚠️ ${t} is protected (${lk}). Selling it now gives up the round-up. ` : "") + `You hold ${t}: ` + rows.map((h) => `${bname(h.broker)} ${h.qty} sh in ${h.accounts} acct${h.accounts > 1 ? "s" : ""} (${money(h.value)})`).join(", ") + ".";
}
function renderSells() {
  const sel = $("#sf-b"), cur = sel.value;
  const bs = brokerOrder().filter((b) => (health().find((x) => x.broker === b)?.state ?? "ok") !== "not_set_up");
  sel.innerHTML = `<option value="all">Every broker</option>` + bs.map((b) => `<option value="${esc(b)}">${esc(bname(b))}</option>`).join("");
  if ([...sel.options].some((o) => o.value === cur)) sel.value = cur;
  const t = $("#sf-t").value.trim().toUpperCase();
  $("#sf-held").textContent = t ? heldText(t) : "";
  const mine = [...state.pending.filter((p) => p.action === "sell").map((p) => p.args || { ticker: p.split_id.split("|")[0], broker: p.split_id.split("|")[1] })];
  for (const [k] of sent) if (k.startsWith("sell:")) { const [tk, b] = k.slice(5).split("|"); if (!mine.some((m) => m.ticker === tk && m.broker === b)) mine.push({ ticker: tk, broker: b }); }
  $("#sells").innerHTML = mine.map((m) => `<li><span class="tk">${esc(m.ticker)}</span> at ${m.broker === "all" ? "every broker" : esc(bname(m.broker))}: sent, waiting for your PC</li>`).join("");
}
$("#sf-t").addEventListener("input", renderSells);
let sellAsk = null;
function askSell(ticker, broker, what = "all") {
  if (!/^[A-Z0-9.\-]{1,12}$/.test(ticker)) { toast("Type a ticker, like SMTK."); return; }
  if (isLocked(ticker)) { toast(`${ticker} is locked. Press 🔒 Locked next to it to unlock, then sell.`); return; }
  const lock = protectedWhy(ticker);
  sellAsk = { ticker, broker, what, ...(lock ? { force: true } : {}) };
  const where = broker === "all" ? "at every broker" : `at ${bname(broker)}`;
  $("#sell-dlg").classList.toggle("warn", !!lock);
  if (lock) {
    $("#sell-h").textContent = `${ticker} is waiting for its split. Sell anyway?`;
    $("#sell-text").textContent = `${lock}. You bought ${ticker} to collect the rounded-up share; selling it now gives that up. ` +
      `Only continue if you really mean to sell ${ticker} ${where}. ${heldText(ticker).replace(/^⚠️[^.]*\.[^.]*\. /, "")}`;
    $("#sell-go").textContent = `Sell anyway`;
  } else {
    $("#sell-h").textContent = `Sell ${ticker} ${where}?`;
    $("#sell-text").textContent = `Your PC sells ${WHAT[what]} in ${ticker} ${where}, in every account that holds it. ${heldText(ticker)}`;
    $("#sell-go").textContent = `Sell ${ticker}`;
  }
  $("#sell-dlg").showModal();
}
$("#sell-form").addEventListener("submit", (e) => { e.preventDefault(); askSell($("#sf-t").value.trim().toUpperCase(), $("#sf-b").value, $("#sf-w").value); });
$("#sell-cancel").addEventListener("click", () => { sellAsk = null; $("#sell-dlg").close(); });
document.addEventListener("click", (e) => {
  if (!e.target.closest("#sell-left")) return;
  const p = leftoverPlan();
  if (!p.tickers.length) return;
  sellAsk = { bulk: p.tickers };
  $("#sell-dlg").classList.remove("warn");
  $("#sell-h").textContent = `Sell all leftovers?`;
  $("#sell-text").textContent = `Your PC sells the leftover fraction of ${p.tickers.length} ticker${p.tickers.length > 1 ? "s" : ""} ` +
    `(about ${money(p.value)}) at every broker, in one batch: ${p.tickers.join(", ")}. Whole shares stay. Split-pending tickers` +
    ` are skipped; Robinhood pieces under $1 sell with Sell All (the whole position in that account).`;
  $("#sell-go").textContent = p.tickers.length > 1 ? `Sell ${p.tickers.length} leftovers` : `Sell the leftover`;
  $("#sell-dlg").showModal();
});
document.addEventListener("click", (e) => {
  const b = e.target.closest("button[data-sell]");
  if (!b) return;
  const [t, br] = b.dataset.sell.split("|");
  askSell(t, br, "all");
});
$("#sell-confirm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const a = sellAsk; if (!a) return;
  $("#sell-go").disabled = true;
  try {
    if (!DEMO) {
      const body = a.bulk ? { action: "sell_many", tickers: a.bulk, broker: "all", what: "fraction" } : { action: "sell", ...a };
      const r = await fetch(API + "/command", { method: "POST", headers: { "x-snag-key": getKey(), "content-type": "application/json" }, body: JSON.stringify(body) });
      if (!r.ok) throw new Error(String(r.status));
    }
    if (a.bulk) a.bulk.forEach((t) => sent.set(`sell:${t}|all`, "sell")); else sent.set(`sell:${a.ticker}|${a.broker}`, "sell");
    $("#sell-dlg").close(); sellAsk = null; $("#sf-t").value = "";
    toast(a.bulk ? `Sent ${a.bulk.length} leftover sells. Your PC sells them in one batch, within a minute or two while the market is open.`
      : `Sell sent. Your PC sells ${a.ticker} within a minute while the market is open.`);
    render();
  } catch {
    toast("Couldn’t reach the server. Check your connection and try again.");
  } finally { $("#sell-go").disabled = false; }
});

// ---------- tabs ----------
const TABS = ["overview", "results", "sell", "brokers", "activity"];
function showTab() {
  const t = TABS.includes(location.hash.slice(1)) ? location.hash.slice(1) : "overview";
  document.querySelectorAll("[data-panel]").forEach((el) => { el.hidden = el.dataset.panel !== t; });
  document.querySelectorAll(".tabs a").forEach((a) => a.setAttribute("aria-current", a.dataset.tab === t ? "page" : "false"));
}
window.addEventListener("hashchange", () => { showTab(); scrollTo(0, 0); });
showTab();
$("#hd-left").addEventListener("change", renderHoldings);

function heroBooks(s) {
  const ks = (s.books || []).filter((k) => k.state !== "not_set_up");
  if (!ks.length) return "";
  return `<ul class="hero-books" aria-label="Brokers for ${esc(s.ticker)}">${ks.map((k) => {
    const [mark, label] = BOOK[k.state] || ["?", k.state];
    return `<li class="bk ${esc(k.state)}" title="${esc(label + (k.note ? ": " + k.note : ""))}"><span class="mk">${mark}</span>${esc(bname(k.broker))}</li>`;
  }).join("")}</ul>`;
}

// ---------- results: profit by period, and how each split turned out ----------
let resView = "month", resFilter = "all";
function periodRows(p, view) {
  const cpaOf = (id) => { const x = p.by.get(id); return x && x.bought ? x.cost / x.bought : 0; };
  const key = (iso) => {
    const d = new Date(iso);
    if (view === "month") return d.toLocaleDateString("en-CA", { timeZone: "America/Chicago" }).slice(0, 7);
    const day = new Date(d.toLocaleDateString("en-CA", { timeZone: "America/Chicago" }) + "T12:00:00Z");
    day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));   // Monday of that week
    return day.toISOString().slice(0, 10);
  };
  const rows = new Map();
  for (const f of state.fills) {
    if (f.side === "buy" || !f.at) continue;
    const v = Number(f.qty) * Number(f.price || 0) - cpaOf(f.split_id) * (f.side === "sell" ? Number(f.qty) : 1);
    const k = key(f.at), r = rows.get(k) || { v: 0, splits: new Set(), up: 0 };
    r.v += v; r.splits.add(f.split_id); if (f.side === "sell") r.up += Number(f.qty);
    rows.set(k, r);
  }
  return [...rows.entries()].sort((a, b) => b[0].localeCompare(a[0]));
}
function splitOutcome(s, x) {
  const today = todayET();
  if (!s.market_date || s.market_date > today) return { k: "pending", label: "Not split yet", cls: "" };
  let up = 0, frac = 0, none = 0, wait = 0;
  for (const b of Object.values(x.brokers)) {
    const ob = Math.max(0, b.bought - b.roundups - b.leftovers);
    up += b.roundups; frac += b.leftovers; none += b.missing || 0; wait += Math.max(0, ob - (b.missing || 0));
  }
  // right after a split the shares leave the account for a few days (temporary symbol) before the round-up lands
  const fresh = addDays(s.market_date, 7) > today;
  if (!up && !frac && (!none || fresh)) return { k: "waiting", label: fresh ? "Just split, waiting for round-up" : "Split, holding shares", cls: "wait" };
  if (up && !frac && !none) return { k: "up", label: wait ? "Rounded up, selling" : "Rounded up", cls: "ok" };
  if (up) return { k: "partial", label: "Partly rounded up", cls: "wait" };
  return { k: "no", label: none && !frac ? "No share back (cash instead?)" : "Didn't round up", cls: "bad" };
}
function renderResults(p) {
  // money by period
  const now = new Date();
  const ck = (d) => d.toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
  const months = periodRows(p, "month"), weeks = periodRows(p, "week");
  const thisMonth = ck(now).slice(0, 7);
  const monday = (() => { const d = new Date(ck(now) + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); })();
  const pick = (list, k) => (list.find(([x]) => x === k) || [k, { v: 0 }])[1].v;
  const ytd = months.filter(([m]) => m.startsWith(thisMonth.slice(0, 4))).reduce((n, [, r]) => n + r.v, 0);
  const avg = months.length ? months.reduce((n, [, r]) => n + r.v, 0) / months.length : 0;
  const cell = (k, v, sub) => `<div><dt>${k}</dt><dd class="${cls(v)}">${esc(money(v, true))}${sub ? `<small>${esc(sub)}</small>` : ""}</dd></div>`;
  $("#res-facts").innerHTML = cell("This week", pick(weeks, monday), "since Monday") + cell("This month", pick(months, thisMonth), new Date(thisMonth + "-15T12:00:00Z").toLocaleDateString(undefined, { month: "long", timeZone: "UTC" }))
    + cell("This year", ytd, thisMonth.slice(0, 4)) + cell("Average month", avg, `${months.length} month${months.length === 1 ? "" : "s"} with sales`);
  document.querySelectorAll("#res-seg button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.v === resView)));
  const list = resView === "month" ? months : weeks;
  const label = (k) => resView === "month" ? new Date(k + "-15T12:00:00Z").toLocaleDateString(undefined, { month: "long", year: "numeric", timeZone: "UTC" })
    : "Week of " + new Date(k + "T12:00:00Z").toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
  $("#res-periods").innerHTML = list.length ? `<table class="ptable"><thead><tr><th>${resView === "month" ? "Month" : "Week"}</th><th>Splits sold</th><th>Round-up shares sold</th><th>Profit</th></tr></thead><tbody>${list.map(([k, r]) =>
    `<tr><td>${esc(label(k))}</td><td>${r.splits.size}</td><td>${r.up}</td><td class="${cls(r.v)}">${esc(money(r.v, true))}</td></tr>`).join("")}</tbody></table>`
    : `<p class="empty-note">Profit shows up here as round-up shares sell.</p>`;
  // how each split turned out
  const rows = state.splits.filter((s) => p.by.has(s.id) && p.by.get(s.id).bought)
    .map((s) => ({ s, x: p.by.get(s.id), o: splitOutcome(s, p.by.get(s.id)) }))
    .sort((a, b) => String(b.s.market_date || "").localeCompare(String(a.s.market_date || "")));
  const count = (k) => rows.filter((r) => r.o.k === k).length;
  const chips = [["all", "All", rows.length], ["up", "Rounded up", count("up")], ["partial", "Partly", count("partial")], ["no", "Didn't round up", count("no")], ["waiting", "Split, holding", count("waiting")], ["pending", "Not split yet", count("pending")]];
  $("#res-chips").innerHTML = chips.map(([k, l, n]) => `<button type="button" class="btn small" data-res="${k}" aria-pressed="${k === resFilter}">${l} <span class="hint">${n}</span></button>`).join("");
  const shown = rows.filter((r) => resFilter === "all" || r.o.k === resFilter);
  $("#res-splits").innerHTML = shown.length ? `<table class="ptable"><thead><tr><th>Split</th><th>Result</th><th>By broker</th><th>Profit</th></tr></thead><tbody>${shown.map(({ s, x, o }) => {
    const pills = Object.entries(x.brokers).map(([b, v]) => {
      const ob = Math.max(0, v.bought - v.roundups - v.leftovers - (v.missing || 0));
      const bits = [v.roundups && `${v.roundups} rounded up`, ob && `${ob} holding`, v.leftovers && `${v.leftovers} fraction only`, v.missing && `${v.missing} no share`].filter(Boolean);
      const c = v.missing || v.leftovers ? (v.roundups ? "wait" : "bad") : v.roundups ? "ok" : "";
      return `<span class="pill ${c}" title="${esc(bits.join(", "))}">${esc(bname(b))}: ${esc(bits.join(", ") || v.bought + " bought")}</span>`;
    }).join("");
    const pl = x.realized + x.unreal;
    return `<tr><td><span class="tk">${esc(s.ticker)}</span><br><span class="hint">split ${esc(fmtDay(s.market_date))}${s.ratio ? ` · 1-for-${esc(s.ratio)}` : ""}</span></td>
      <td><span class="pill ${o.cls}">${esc(o.label)}</span></td><td><div class="pills">${pills}</div></td><td class="${cls(pl)}">${esc(money(pl, true))}</td></tr>`;
  }).join("")}</tbody></table>` : `<p class="empty-note">Nothing here yet.</p>`;
}
document.addEventListener("click", (e) => {
  const seg = e.target.closest("#res-seg button"), chip = e.target.closest("#res-chips button");
  if (seg) { resView = seg.dataset.v; renderResults(pnl()); }
  if (chip) { resFilter = chip.dataset.res; renderResults(pnl()); }
});

function render() {
  const p = pnl();
  renderEngine(); renderHero(p); renderMoney(p); renderLogins(); renderBooks(); renderHoldings(); renderSells(); renderUpcoming(); renderPositions(p); renderBrokers(p); renderCash(); renderFeed(); renderResults(p);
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

$("#check-logins").addEventListener("click", async () => {
  const b = $("#check-logins");
  b.disabled = true;
  try {
    if (!DEMO) {
      const r = await fetch(API + "/command", { method: "POST", headers: { "x-snag-key": getKey(), "content-type": "application/json" }, body: JSON.stringify({ action: "check_logins" }) });
      if (!r.ok) throw new Error(String(r.status));
    }
    sent.set("*", "check_logins");
    toast("Login check sent. Your PC logs in to each broker; results show here in a few minutes.");
    renderLogins();
  } catch {
    b.disabled = false;
    toast("Couldn’t reach the server. Check your connection and try again.");
  }
});

// ---------- 2FA codes: your PC asks, you answer here ----------
const codeSeen = new Set();   // request ids answered or dismissed on this device
let codeOpen = null, codeTimer;
async function pollCodes() {
  if (document.hidden) return;
  let list = [];
  if (DEMO) list = new URLSearchParams(location.search).has("code") ? [{ id: "demo1", broker: "robinhood", kind: "code", prompt: "Enter the sms verification code sent to your device:", created_at: new Date(Date.now() - 20e3).toISOString() }] : [];
  else {
    try {
      const r = await fetch(API + "/codes", { headers: { "x-snag-key": getKey() } });
      if (!r.ok) return;
      list = (await r.json()).codes || [];
    } catch { return; }
  }
  const apps = list.filter((c) => c.kind === "app" && !codeSeen.has(c.id));
  for (const a of apps) { codeSeen.add(a.id); toast(`${bname(a.broker)}${acctOf(a)}: open its app on your phone and approve the sign-in.`); }
  const next = list.find((c) => c.kind === "code" && !c.answered_at && !codeSeen.has(c.id));
  if (codeOpen && !list.some((c) => c.id === codeOpen.id && !c.answered_at)) closeCode();   // answered elsewhere or expired
  if (next && !codeOpen) openCode(next);
}
const acctOf = (c) => { const m = /^Account (\d+):/.exec(c.prompt || ""); return m ? ` account ${m[1]}` : ""; };
function openCode(c) {
  codeOpen = c;
  $("#code-h").textContent = `${bname(c.broker)}${acctOf(c)} needs a code`;
  $("#code-text").textContent = "Type the code from your text message, email or authenticator app. Your PC is waiting to finish the login.";
  $("#code-in").value = ""; $("#code-err").textContent = ""; $("#code-send").disabled = false;
  const end = new Date(c.created_at).getTime() + 4 * 6e4;
  const tickc = () => {
    const s = Math.max(0, Math.round((end - Date.now()) / 1000));
    $("#code-when").textContent = s ? `Waiting ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : "Time ran out";
    if (!s) closeCode();
  };
  tickc(); clearInterval(codeTimer); codeTimer = setInterval(tickc, 1000);
  $("#code-dlg").showModal();
  $("#code-in").focus();
  try { navigator.vibrate?.(200); } catch {}
  if (document.hidden && "Notification" in window && Notification.permission === "granted") new Notification(`${bname(c.broker)} needs a code`);
}
function closeCode() {
  clearInterval(codeTimer);
  if (codeOpen) codeSeen.add(codeOpen.id);
  codeOpen = null;
  if ($("#code-dlg").open) $("#code-dlg").close();
}
$("#code-later").addEventListener("click", closeCode);
$("#code-dlg").addEventListener("cancel", (e) => { e.preventDefault(); closeCode(); });
$("#code-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const code = $("#code-in").value.replace(/\s+/g, "");
  if (!/^[0-9A-Za-z]{4,10}$/.test(code)) { $("#code-err").textContent = "Enter the 4 to 10 characters from the message."; return; }
  $("#code-send").disabled = true;
  try {
    if (!DEMO) {
      const r = await fetch(API + "/code", { method: "POST", headers: { "x-snag-key": getKey(), "content-type": "application/json" }, body: JSON.stringify({ id: codeOpen.id, code }) });
      if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.error || "Couldn’t send it."); }
    }
    const b = bname(codeOpen.broker);
    closeCode();
    toast(`Code sent. Your PC is finishing the ${b} login.`);
  } catch (err) {
    $("#code-send").disabled = false;
    $("#code-err").textContent = err.message === "Failed to fetch" ? "Couldn’t reach the server. Try again." : err.message;
  }
});
document.addEventListener("visibilitychange", pollCodes);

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
  clearInterval(start.c);
  pollCodes();
  start.c = setInterval(pollCodes, 4000);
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
  const brokers = ["public", "fidelity", "schwab", "robinhood", "sofi", "webull", "firstrade"];
  const ago_ = (m) => new Date(Date.now() - m * 6e4).toISOString();
  const pubAccts = [...Array(14)].map((_, i) => `Public ${i < 7 ? 1 : 2} (xxxx${String(4100 + i * 37).slice(-4)})`);
  const healthD = [
    { broker: "public", state: "ok", accounts: pubAccts, configured: 2, error: "", checked_at: ago_(6) },
    { broker: "fidelity", state: "ok", accounts: ["Fidelity 1 (xxxx2231)", "Fidelity 1 (xxxx9012)"], configured: 1, error: "", checked_at: ago_(6) },
    { broker: "schwab", state: "ok", accounts: ["Schwab 1 (xxxx7781)"], configured: 1, error: "", checked_at: ago_(6) },
    { broker: "robinhood", state: "ok", accounts: ["Robinhood 1 (xxxx0450)"], configured: 1, error: "", checked_at: ago_(6) },
    { broker: "sofi", state: "failed", accounts: [], configured: 1, error: "Login didn’t finish: 2FA code needed", checked_at: ago_(6) },
    { broker: "webull", state: "not_set_up", accounts: [], configured: 0, error: "", checked_at: ago_(6) },
    { broker: "firstrade", state: "not_set_up", accounts: [], configured: 0, error: "", checked_at: ago_(6) },
  ];
  const tot = Object.fromEntries(healthD.map((h) => [h.broker, h.accounts.length || h.configured]));
  const bk = (spec) => brokers.map((b) => { const [state, have = 0, note = ""] = spec[b] || ["not_set_up"]; return { broker: b, state, have, total: tot[b], note }; });
  const W = { public: ["waiting"], fidelity: ["waiting"], schwab: ["waiting"], robinhood: ["waiting"], sofi: ["login_problem", 0, "Login didn’t finish"] };
  splits[0].books = bk({ ...W, public: ["owned", 14, "14 accounts already had it"] });
  splits[1].books = bk(W);
  splits[2].books = bk({ ...W, public: ["owned", 14, "14 accounts already had it"] });
  splits[3].books = bk(W);
  splits[4].books = bk({ public: ["bought", 14], fidelity: ["sold", 2], schwab: ["sold", 1], robinhood: ["bought", 1], sofi: ["missed", 0, "login or order failed"] });
  splits[5].books = bk({ public: ["bought", 14, "holding for fee rule"], fidelity: ["bought", 2], schwab: ["bought", 1], robinhood: ["missed", 0, "timed out"], sofi: ["missed", 0, "login or order failed"] });
  const H = (ticker, broker, accounts, qty, price, whole, fractions, leftover = "", sell_on = null) => ({ ticker, broker, accounts, qty, price, value: +(qty * price).toFixed(2), whole, fractions, leftover, sell_on });
  const holdingsD = [
    H("BGL", "public", 14, 14, 0.04, 14, 0), H("KAPA", "public", 14, 14, 0.22, 14, 0),
    H("APRE", "public", 14, 1.75, 1.6, 0, 14, "waiting", addDays(t, 61)), H("CETX", "public", 14, 2.33, 1.55, 0, 14, "waiting", addDays(t, 61)),
    H("AIFC", "fidelity", 2, 0.05, 2.31, 0, 2, "waiting", addDays(t, 3)), H("AIFC", "robinhood", 1, 1, 2.31, 1, 0),
    H("PCSA", "schwab", 1, 1, 1.9, 1, 0), H("PCSA", "fidelity", 2, 2, 1.9, 2, 0), H("NIVF", "robinhood", 1, 0.01, 0.05, 0, 1, "cant_sell"),
    H("SPY", "fidelity", 1, 2, 600, 1, 0), H("YAAS", "public", 14, 2.33, 1.96, 0, 14, "selling", t),
  ];
  return {
    status: { heartbeat: new Date().toISOString(), health: healthD, holdings: holdingsD, info: { dry_run: true, auto_buy: true, brokers, last_scan: new Date(Date.now() - 4 * 6e4).toISOString() } },
    splits, fills, pending: [], locks: ["SPY"],
    events: [
      { at: new Date(Date.now() - 2 * 6e4).toISOString(), title: "New split: BGL", body: "BGL 1-for-20 GO, buy by today ~$0.68/acct. will auto-buy." },
      { at: new Date(Date.now() - 3 * 36e5).toISOString(), title: "Sold AIFC", body: "Fidelity: 1/1 | Schwab: 1/1" },
      { at: new Date(Date.now() - 26 * 36e5).toISOString(), title: "Bought 1 PCSA", body: "Fidelity: 1/1 | Public: 1/1 | Schwab: 1/1 | Sofi: 1/1" },
    ],
  };
}
