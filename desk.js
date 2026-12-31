"use strict";
/*
 * AIFE Desk: the paper account, research and machines in one installable app.
 * Reads everything from GitHub (the paper-state branch and the repo itself) with the
 * user's own token, kept only on this device. Paper money only: there is no code
 * path from here to a broker. It writes two things: it starts the paper-daily
 * workflow, and it records approve/reject decisions on proposals that already
 * passed the risk gate (data/decisions/<signal day>.json). The daily run applies a
 * decision only if it was made before the fill session's 09:15 open.
 * It is also the FYERS login redirect: it hands the one-time auth code to the Mac
 * (data/fyers/auth.json), which exchanges it with the app secret that stays there.
 */

const APP_VERSION = "desk-app-v25";   // v25: stocks with no known sector shown under the cap when the account counts them as one sector (paper-risk-v6); v24: the real account names the fund bar and the stop (follow-best-v2) and the core mix; v23: the main account is the baseline (its 12-1 momentum failed in research); your FYERS account says which paper account it follows and why; the small-cap momentum account (H66); v22: a sector over its cap says what happens (no new buys, no forced sale); v21: your FYERS account (orders to place by hand, books matched to FYERS trades) on Orders and Overview; v20: tax panel on Book, coming up and this week on Overview with a printable weekly report, all accounts together on Risk; v19: after tax, if sold today, as a headline and on every strategy; no "missing run" alert on a holiday a machine already checked; v18: recorder silence judged as of the data's download, and data refreshed every 5 minutes while open; v17: System matches who does what now (no GitHub run button), Orders opens on fills when nothing is planned, Research filters by verdict, Book without duplicate panels; v16: Overview with daily P&L and allocation, Strategies cards, Risk screen
const DECISIONS_VERSION = "desk-decisions-v1";
const FYERS_HANDOFF = { path: "data/fyers/auth.json", version: "fyers-auth-v1" };
const IST_OFFSET_MIN = 330;
const DEFAULT_REPO = "pavan-kumar-v-pkv/ai-investment-trading-engine";
const STATE_BRANCH = "paper-state";
const QUOTES_BRANCH = "quotes";       // sealed quote days only (scripts/sync_quotes.py)
const HEARTBEAT_BRANCH = "recorder-heartbeat";   // the recorder's live status (src/market_data/heartbeat.py)
const STALE_AFTER_MS = 5 * 60 * 1000;
const KEYS = { token: "aife.token", repo: "aife.repo", snapshot: "aife.snapshot", tab: "aife.tab" };

const saved = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode: works without memory */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
};

const ui = { tab: saved.get(KEYS.tab) || "desk", snap: null, loading: false, error: null,
             sort: { key: "value", dir: -1 }, orderFilter: null,
             stock: null, confirm: null, saving: null, decisionMessage: null, fyers: null };

/* ---------- formatting ---------- */
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const N = (x) => (x === null || x === undefined || x === "" ? null : Number(x));
const inr0 = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 });
const inr2 = new Intl.NumberFormat("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const isNum = (v) => typeof v === "number" && isFinite(v);
const sign = (v) => (v > 0 ? "+" : v < 0 ? "−" : "");
const rs = (v) => (isNum(v) ? (v < 0 ? "−" : "") + "₹" + inr0.format(Math.abs(v)) : "–");
const rs2 = (v) => (isNum(v) ? (v < 0 ? "−" : "") + "₹" + inr2.format(Math.abs(v)) : "–");
const rsSigned = (v) => (isNum(v) ? sign(v) + "₹" + inr0.format(Math.abs(v)) : "–");
const pct = (v, d = 2) => (isNum(v) ? sign(v) + Math.abs(v * 100).toFixed(d) + "%" : "–");
const pctPlain = (v, d = 1) => (isNum(v) ? (v * 100).toFixed(d) + "%" : "–");
const tone = (v) => (isNum(v) ? (v > 0 ? "up" : v < 0 ? "down" : "") : "");
const day = (s) => (s ? new Date(s + "T00:00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }) : "–");
const dayShort = (s) => (s ? new Date(s + "T00:00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short" }) : "–");
const when = (iso) => (iso ? new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) + " IST" : "–");
function ago(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}
const daysBetween = (a, b) => Math.round((new Date(b + "T00:00:00") - new Date(a + "T00:00:00")) / 86400000);

/* The newest weekday whose end-of-day file NSE should have published by now (same rule as the daily run). */
function expectedSession() {
  const now = new Date();
  const ist = new Date(now.getTime() + (330 + now.getTimezoneOffset()) * 60000);
  const d = new Date(ist);
  if (ist.getHours() * 60 + ist.getMinutes() < 19 * 60 + 15) d.setDate(d.getDate() - 1);
  while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() - 1);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/* The session the account should hold: the last weekday, unless a machine ran on or after it and found no prices
   for it, which is a market holiday (on 25 Dec 2026 the weekday guess raised "no run recorded" for a holiday). */
function expectedFor(snap) {
  const guess = expectedSession(), st = latestStatus(snap), newest = st ? dataDay(st) : "";
  if (newest && newest < guess && String(st.generated_at || "").slice(0, 10) >= guess) return newest;
  return guess;
}

/* 09:15 IST on the first weekday after the signal day: the fill session's open. A market holiday
   only moves the real open later, so this deadline is never later than the one the run enforces. */
function decisionDeadline(signalDay) {
  const d = new Date(signalDay + "T00:00:00Z");
  do { d.setUTCDate(d.getUTCDate() + 1); } while (d.getUTCDay() === 0 || d.getUTCDay() === 6);
  return new Date(d.getTime() + (9 * 60 + 15 - IST_OFFSET_MIN) * 60000);
}
function nowIstIso() {
  const ist = new Date(Date.now() + IST_OFFSET_MIN * 60000).toISOString().slice(0, 19);
  return ist + "+05:30";
}
const b64encode = (text) => { let s = ""; for (const b of new TextEncoder().encode(text)) s += String.fromCharCode(b); return btoa(s); };
const b64decode = (data) => new TextDecoder().decode(Uint8Array.from(atob(data.replace(/\s/g, "")), (c) => c.charCodeAt(0)));

/* ---------- GitHub ---------- */
class GitHubError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

class GitHub {
  constructor(repo, token) { this.repo = repo; this.token = token; }

  async req(path, { method = "GET", raw = false, body } = {}) {
    let res;
    try {
      res = await fetch("https://api.github.com" + path, {
        method, cache: "no-store",
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new GitHubError(0, "Can't reach GitHub. Check the internet connection.");
    }
    if (!res.ok) {
      let detail = "";
      try { detail = (await res.json()).message || ""; } catch { /* not JSON */ }
      throw new GitHubError(res.status, detail || res.statusText);
    }
    if (res.status === 204) return null;
    return raw ? res.text() : res.json();
  }

  file(path, ref = STATE_BRANCH) {
    const p = path.split("/").map(encodeURIComponent).join("/");
    return this.req(`/repos/${this.repo}/contents/${p}?ref=${encodeURIComponent(ref)}`, { raw: true });
  }
  async json(path, ref) { return JSON.parse(await this.file(path, ref)); }
  dir(path, ref = STATE_BRANCH) { return this.req(`/repos/${this.repo}/contents/${path}?ref=${encodeURIComponent(ref)}`); }
  commits() { return this.req(`/repos/${this.repo}/commits?sha=${STATE_BRANCH}&per_page=15`); }
  /* {sha, text} of a file on the state branch, or null when it doesn't exist yet */
  async fileWithSha(path) {
    try {
      const meta = await this.req(`/repos/${this.repo}/contents/${path}?ref=${STATE_BRANCH}`);
      return { sha: meta.sha, text: b64decode(meta.content) };
    } catch (err) {
      if (err instanceof GitHubError && err.status === 404) return null;
      throw err;
    }
  }
  putFile(path, text, sha, message) {
    return this.req(`/repos/${this.repo}/contents/${path}`, { method: "PUT",
      body: { message, content: b64encode(text), branch: STATE_BRANCH, ...(sha ? { sha } : {}) } });
  }
  check() { return this.req(`/repos/${this.repo}`); }
}

function explain(err, what) {
  if (!(err instanceof GitHubError)) return `${what}: ${err.message}`;
  if (err.status === 0) return err.message;
  if (err.status === 401) return "GitHub refused the token (expired or mistyped). Add a new one in System > Settings.";
  if (err.status === 403) return `${what}: the token doesn't have permission (${err.message}).`;
  if (err.status === 404) return `${what}: not found. Check the repository name and that the token can see it.`;
  return `${what}: GitHub said ${err.status} ${err.message}`;
}

function parseCloses(csv) {
  const out = {};
  for (const line of csv.trim().split("\n").slice(1)) {
    const [d, c] = line.split(",");
    if (d && c) out[d] = Number(c);
  }
  return out;
}

async function loadSnapshot(gh) {
  const settle = (p) => p.then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
  const [summary, account, index, nifty50, vix, statusDir, commits, hyp, quoteDir, beatDir] = await Promise.all([
    settle(gh.json("data/paper/summary.json")),
    settle(gh.json("data/paper/account.json")),
    settle(gh.file("data/cache/index/NIFTY_500.csv")),
    settle(gh.file("data/cache/index/NIFTY_50.csv")),
    settle(gh.file("data/cache/index/INDIA_VIX.csv")),
    settle(gh.dir("data/status")),
    settle(gh.commits()),
    settle(gh.json("docs/hypotheses.json", "main")),
    settle(gh.dir("data/quotes", QUOTES_BRANCH)),
    settle(gh.dir("data/heartbeat", HEARTBEAT_BRANCH)),
  ]);
  if (!summary.ok) throw summary.error;
  const statuses = {};
  if (statusDir.ok && Array.isArray(statusDir.value)) {
    const files = statusDir.value.filter((f) => f.name.endsWith(".json"));
    const loaded = await Promise.all(files.map((f) => settle(gh.json(f.path))));
    // only the machines' own reports (they name their runner); live_drill.json, order_shadow.json and the like
    // in the same folder are read through those reports, and have no runner to sort or show by
    loaded.forEach((r, i) => { if (r.ok && r.value?.runner) statuses[files[i].name.replace(/\.json$/, "")] = r.value; });
  }
  const heartbeats = [];
  if (beatDir.ok && Array.isArray(beatDir.value)) {
    const files = beatDir.value.filter((f) => f.name.endsWith(".json"));
    const loaded = await Promise.all(files.map((f) => settle(gh.json(f.path, HEARTBEAT_BRANCH))));
    loaded.forEach((r) => { if (r.ok) heartbeats.push(r.value); });
  }
  // each forward account's summary, trimmed to what the Strategies and Risk screens use (about 43 KB each)
  const names = [...new Set(Object.values(statuses).flatMap((st) => (st.forward_tests || []).map((t) => t.name)).concat(["h50"]))];
  const keep = ["strategy_id", "equity", "initial_capital", "cash", "return_since_start", "drawdown", "halted", "halt_reason",
                "equity_curve", "positions", "sector_exposure", "risk_limits", "signal_day"];
  const fwd = await Promise.all(names.map((n) => settle(gh.json(`data/paper/${n}/summary.json`))));
  const forward = {};
  fwd.forEach((r, i) => { if (r.ok) forward[names[i]] = Object.fromEntries(keep.map((k) => [k, r.value[k]])); });
  const signalDay = summary.value.signal_day;
  const decisions = signalDay ? await settle(gh.json(`data/decisions/${signalDay}.json`)) : { ok: false };
  return {
    loadedAt: Date.now(),
    repo: gh.repo,
    summary: summary.value,
    account: account.ok ? account.value : null,
    closes: index.ok ? parseCloses(index.value) : {},
    market: { "NIFTY 50": nifty50.ok ? parseCloses(nifty50.value) : {},
              "NIFTY 500": index.ok ? parseCloses(index.value) : {},
              "India VIX": vix.ok ? parseCloses(vix.value) : {} },
    decisions: decisions.ok ? decisions.value : { version: DECISIONS_VERSION, decisions: {} },
    statuses,
    forward,
    heartbeats,
    quoteDays: quoteDir.ok && Array.isArray(quoteDir.value)
      ? quoteDir.value.filter((f) => f.type === "dir" && /^\d{4}-\d{2}-\d{2}$/.test(f.name)).map((f) => f.name) : null,
    commits: commits.ok ? commits.value : [],
    hypothesesFallback: hyp.ok ? hyp.value : null,
  };
}

/* ---------- derived views of the snapshot (display only) ---------- */
/* the newest price day a machine's report holds; a machine that could not download is older than one that did */
function dataDay(status) {
  return String(status.project?.data?.[0]?.last || "");
}
function newestFirst(a, b) {
  return dataDay(b).localeCompare(dataDay(a)) || String(b.generated_at).localeCompare(String(a.generated_at));
}
function latestStatus(snap) {
  return Object.values(snap.statuses || {}).sort(newestFirst)[0] || null;
}
function proposals(snap) { return (snap.account?.proposals || snap.summary.proposals || []).slice(); }
function hypothesesOf(snap) {
  const st = latestStatus(snap);
  if (st?.project?.hypotheses?.hypotheses?.length) return st.project.hypotheses.hypotheses;
  return snap.hypothesesFallback?.hypotheses || [];
}
function recorderStatus(snap) {
  // only a machine that records quotes reports any; prefer the one with the most sealed days
  const rec = Object.values(snap.statuses || {}).map((s) => s.project?.recorder).filter((r) => r && r.recorded_days > 0)
    .sort((a, b) => b.sealed_days - a.sealed_days)[0] || null;
  return withQuoteBranch(rec, snap.quoteDays);
}
/* A machine's report is written by its evening run, so a day sent later (the phone's 21:42 send, the 16:00/19:00
   safety net) would still show as missed. The quotes branch holds only sealed, verified days: any day on it is
   recorded, whatever the report says. Days are never added to the missed list here, only removed. */
function withQuoteBranch(rec, quoteDays) {
  if (!rec || !quoteDays?.length) return rec;
  const onBranch = new Set(quoteDays);
  const newest = quoteDays.slice().sort().at(-1);
  return { ...rec,
    missing_trading_days: (rec.missing_trading_days || []).filter((d) => !onBranch.has(d)),
    recorded_days: Math.max(rec.recorded_days, onBranch.size),
    sealed_days: Math.max(rec.sealed_days, onBranch.size),
    last: rec.last && rec.last > newest ? rec.last : newest };
}
/* The recorder right now, from its newest heartbeat; null outside a weekday session or with no heartbeat at all.
   `now` is a Date. A recorder that has not written for BEAT_STALE_MIN during the session is reported as silent:
   it beats every 10 minutes while recording, so that is two missed beats. */
const BEAT_STALE_MIN = 20;
function liveRecorder(heartbeats, now) {
  if (!heartbeats?.length) return null;
  const ist = new Date(now.getTime() + (IST_OFFSET_MIN + now.getTimezoneOffset()) * 60000);
  if (ist.getDay() === 0 || ist.getDay() === 6) return null;
  const minute = ist.getHours() * 60 + ist.getMinutes();
  const p = (n) => String(n).padStart(2, "0");
  const today = `${ist.getFullYear()}-${p(ist.getMonth() + 1)}-${p(ist.getDate())}`;
  const beat = heartbeats.slice().sort((a, b) => String(b.at).localeCompare(String(a.at)))[0];
  const inSession = minute >= 9 * 60 + 20 && minute <= 15 * 60 + 30;
  if (String(beat.at).slice(0, 10) !== today)
    return inSession ? { kind: "bad", text: "No word from the recorder today", alert: true } : null;
  const age = Math.max(0, Math.round((now.getTime() - new Date(beat.at).getTime()) / 60000));
  const ago = age < 1 ? "just now" : `${age} min ago`;
  switch (beat.state) {
    case "holiday": return { kind: "plain", text: "NSE holiday" };
    case "session over": return { kind: "good", text: "Session recorded" };
    case "stopped": return { kind: "bad", text: `Stopped at ${String(beat.at).slice(11, 16)}`, alert: true };
    case "waiting for login":
      return { kind: minute >= 9 * 60 + 5 ? "bad" : "warn", text: "Waiting for the FYERS login", alert: minute >= 9 * 60 + 5 };
    default:
      if (inSession && age > BEAT_STALE_MIN)
        return { kind: "bad", text: `Silent for ${age} min (last ${beat.runner} beat ${String(beat.at).slice(11, 16)})`, alert: true };
      return { kind: "good", text: beat.state === "recording" ? `Recording · ${ago}` : `Started · ${ago}` };
  }
}

/* closes and the day's move of one stock, from the newest machine report that has it */
function stockOf(snap, symbol) {
  const reports = Object.values(snap.statuses || {}).filter((s) => s.stocks?.[symbol]).sort(newestFirst);
  const info = reports[0]?.stocks?.[symbol];
  if (!info) return null;
  const close = N(info.close), prev = N(info.prev_close);
  return { closes: (info.closes || []).map(([d, c]) => [d, Number(c)]), close, prev,
           move: close && prev ? close / prev - 1 : null,
           candles: info.candles || [], ma50: info.ma50 || [], ma200: info.ma200 || [], rsi14: info.rsi14 || [],
           company: info.company || null, insider: info.insider || null };
}
function holdingRows(snap) {
  const s = snap.summary, equity = N(s.equity);
  return (s.positions || []).map((p) => {
    const cost = N(p.cost_basis), value = N(p.value), gain = N(p.gain), qty = N(p.quantity);
    const info = stockOf(snap, p.symbol);
    const dayGain = info?.move !== null && info?.move !== undefined && info.prev ? (info.close - info.prev) * qty : null;
    return { symbol: p.symbol, sector: p.sector || "Unknown sector", qty, avg: cost / qty, price: N(p.price), value, gain,
             gainPct: gain / cost, weight: value / equity, dayGain, dayPct: info?.move ?? null,
             rank: p.rank === undefined ? undefined : N(p.rank), entryPrice: N(p.entry_price), peak: N(p.peak_close),
             held: p.entry_day && s.signal_day ? daysBetween(p.entry_day, s.signal_day) : null, entry: p.entry_day };
  });
}
/* where a holding stands against the sell rule: sold once its rank passes the exit rank */
function exitStanding(snap, rank) {
  const exit = N(snap.summary.exit_rank);
  if (rank === undefined || !exit) return null;     // summary from before ranks were published
  if (rank === null) return { text: "Not ranked: proposed for sale", kind: "bad", room: 0 };
  const room = 1 - rank / exit;
  return { text: `#${rank}, exit ${exit}`, kind: room < 0.2 ? "warn" : "plain", room };   // short, so the column fits
}
const isOpen = (p) => p.status === "APPROVED" || p.status === "AWAITING_USER";
function decisionOf(snap, id) { return snap.decisions?.decisions?.[id] || null; }

/* ---------- small renderers ---------- */
const chip = (text, kind = "plain") => `<span class="chip ${kind}">${esc(text)}</span>`;
const statusChip = (status) => {
  const kind = { APPROVED: "good", FILLED: "plain", REJECTED_BY_RISK: "bad", REJECTED_BY_AI: "bad", REJECTED_BY_USER: "bad",
                 AWAITING_USER: "warn", NOT_FILLED: "warn", EXPIRED: "plain" }[status] || "plain";
  const label = { APPROVED: "Planned", FILLED: "Filled", REJECTED_BY_RISK: "Blocked", REJECTED_BY_AI: "Vetoed by AI",
                  REJECTED_BY_USER: "Rejected by you", AWAITING_USER: "Needs your OK", NOT_FILLED: "Not filled", EXPIRED: "Expired" }[status] || status;
  return chip(label, kind);
};
const symBtn = (symbol) => `<button type="button" class="sym-btn" data-act="stock" data-key="${esc(symbol)}">${esc(symbol)}</button>`;

/* Approve / reject a proposal of the latest signal that passed the risk gate, until the fill session opens. */
function decisionControls(snap, p) {
  if (p.signal_day !== snap.summary.signal_day || !isOpen(p)) return "";
  const deadline = decisionDeadline(p.signal_day);
  const d = decisionOf(snap, p.proposal_id);
  const id = esc(p.proposal_id);
  if (ui.saving === p.proposal_id) return `<div class="decide"><span class="muted">Saving…</span></div>`;
  if (Date.now() >= deadline.getTime())
    return d ? `<div class="decide">${chip(d.action === "reject" ? "You rejected it" : "You approved it", d.action === "reject" ? "bad" : "good")}</div>` : "";
  const by = `before ${deadline.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", weekday: "short", hour: "2-digit", minute: "2-digit" })}`;
  if (d) return `<div class="decide">${chip(d.action === "reject" ? "You rejected it" : "You approved it", d.action === "reject" ? "bad" : "good")}
      <span class="muted">applies at the next run</span><button class="btn small" type="button" data-act="decide" data-key="${id}" data-action="undo">Undo</button></div>`;
  if (ui.confirm === p.proposal_id)
    return `<div class="decide"><span>Reject ${esc(p.side === "BUY" ? "this buy" : "this sale")}?</span>
      <button class="btn small danger" type="button" data-act="decide" data-key="${id}" data-action="reject">Yes, reject</button>
      <button class="btn small" type="button" data-act="decide" data-key="${id}" data-action="cancel">Keep</button></div>`;
  return `<div class="decide">${p.status === "AWAITING_USER" ? `<button class="btn small primary" type="button" data-act="decide" data-key="${id}" data-action="approve">Approve</button>` : ""}
    <button class="btn small" type="button" data-act="decide" data-key="${id}" data-action="ask-reject">Reject</button>
    <span class="muted">${esc(by)}</span></div>`;
}

function marketStrip(snap) {
  const cells = Object.entries(snap.market || {}).map(([name, closes]) => {
    const days = Object.keys(closes).sort();
    if (!days.length) return `<div class="mkt"><div class="label">${esc(name)}</div><div class="value num muted">–</div><div class="sub">after the next run</div></div>`;
    const last = closes[days[days.length - 1]], prev = days.length > 1 ? closes[days[days.length - 2]] : null;
    const ch = prev ? last / prev - 1 : null;
    const vix = name === "India VIX";
    return `<div class="mkt"><div class="label">${esc(name)}</div>
      <div class="value num">${inr2.format(last)}</div>
      <div class="sub" title="close of ${esc(day(days[days.length - 1]))}"><span class="num ${vix ? "" : tone(ch)}">${prev ? `${sign(last - prev)}${inr2.format(Math.abs(last - prev))} (${pct(ch)})` : "–"}</span></div></div>`;
  }).join("");
  const breadth = N(snap.summary.breadth);
  return `<div class="market" aria-label="Market at the last close">${cells}
    <div class="mkt"><div class="label">Breadth</div><div class="value num">${pctPlain(breadth)}</div>
      <div class="sub">${snap.summary.gate_open ? `<span class="up">buys allowed</span>` : `<span class="down">buys blocked</span>`}</div></div></div>`;
}
const verdictChip = (status) => chip(status, { "NO SIGNAL": "bad", "NOT SUPPORTED": "bad", "INSUFFICIENT DATA": "warn", VOID: "warn", SIGNAL: "good", SUPPORTED: "good" }[status] || "plain");
const bar = (fraction, cls = "") => `<div class="bar ${cls}"><span style="width:${Math.max(0, Math.min(1, fraction || 0)) * 100}%"></span></div>`;
const panel = (title, body, aside = "") => `<div class="panel"><h2><span>${esc(title)}</span>${aside ? `<span class="aside">${aside}</span>` : ""}</h2>${body}</div>`;
const kpi = (label, value, sub = "", cls = "", valueCls = "") =>
  `<div class="kpi ${cls}"><div class="label">${esc(label)}</div><div class="value ${valueCls}">${value}</div>${sub ? `<div class="sub">${sub}</div>` : ""}</div>`;

function lineChart(series, { height = 220, fmt = (v) => v.toFixed(1), label = "Account value against the NIFTY 500, both starting at 100",
                             empty = "The chart starts once the account has two sessions.", ref = null } = {}) {
  const pts = series.flatMap((s) => s.points);
  if (ref) pts.push([pts[0]?.[0], ref.value]);
  if (pts.length < 2) return `<div class="empty">${esc(empty)}</div>`;
  const W = 640, H = height, L = 46, R = 14, T = 12, B = 26;
  const dates = [...new Set(series.flatMap((s) => s.points).map((p) => p[0]))].sort();
  const xi = Object.fromEntries(dates.map((d, i) => [d, i]));
  let lo = Math.min(...pts.map((p) => p[1])), hi = Math.max(...pts.map((p) => p[1]));
  const padY = Math.max((hi - lo) * 0.15, 0.25);
  lo -= padY; hi += padY;
  const x = (d) => L + (dates.length === 1 ? 0 : (xi[d] / (dates.length - 1)) * (W - L - R));
  const y = (v) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
  const ticks = 4, grid = [];
  for (let i = 0; i <= ticks; i++) {
    const v = lo + ((hi - lo) * i) / ticks;
    grid.push(`<line class="grid-line" x1="${L}" x2="${W - R}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}"/>` +
      `<text x="${L - 6}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end">${esc(fmt(v))}</text>`);
  }
  if (ref) grid.push(`<line class="ref-line" x1="${L}" x2="${W - R}" y1="${y(ref.value).toFixed(1)}" y2="${y(ref.value).toFixed(1)}"/>` +
    `<text x="${L + 6}" y="${(y(ref.value) - 5).toFixed(1)}">${esc(ref.label)}</text>`);
  const lines = series.map((s) => {
    if (s.points.length < 1) return "";
    const path = s.points.map((p, i) => `${i ? "L" : "M"}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join(" ");
    const last = s.points[s.points.length - 1];
    const area = s.area ? `<path d="${path} L${x(last[0]).toFixed(1)},${H - B} L${x(s.points[0][0]).toFixed(1)},${H - B} Z" fill="${s.color}" fill-opacity="0.08"/>` : "";
    return `${area}<path d="${path}" fill="none" stroke="${s.color}" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"/>` +
      `<circle cx="${x(last[0]).toFixed(1)}" cy="${y(last[1]).toFixed(1)}" r="3.5" fill="${s.color}"/>`;
  }).join("");
  const xl = `<text x="${L}" y="${H - 6}">${esc(dayShort(dates[0]))}</text><text x="${W - R}" y="${H - 6}" text-anchor="end">${esc(dayShort(dates[dates.length - 1]))}</text>`;
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label)}">${grid.join("")}${lines}${xl}</svg>`;
}

function cssVar(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || "#888"; }

/* ---------- views ---------- */
function viewDesk(snap) {
  const s = snap.summary;
  const equity = N(s.equity), cash = N(s.cash);
  const curve = (s.equity_curve || []).map(([d, e]) => [d, Number(e)]);
  const prev = curve.length > 1 ? curve[curve.length - 2][1] : null;
  const dayChange = prev ? equity - prev : null;
  const st = latestStatus(snap);
  const card = st?.scorecard;
  const since = N(s.return_since_start);
  const indexRet = card ? N(card.index_return) : null;
  const equalCard = st?.scorecard_equal_weight;
  const equalRet = equalCard ? N(equalCard.index_return) : null;
  const factors = st?.scorecard_factors || {};
  const factorLine = Object.entries(factors).filter(([, c]) => c).map(([name, c]) =>
    `${esc(name.replace("NIFTY200 ", "").replace("NIFTY ", ""))} <span class="${tone(N(c.index_return))}">${pct(N(c.index_return))}</span>`).join(" · ");
  const afterTax = card?.after_tax;
  const hasAfterTax = afterTax && afterTax.index_return !== "None";
  const atRet = hasAfterTax ? N(afterTax.strategy_return) : null, atIndex = hasAfterTax ? N(afterTax.index_return) : null;

  const alerts = [];
  if (s.halted) alerts.push(`<div class="alert bad"><b>Trading halted.</b> ${esc(s.halt_reason || "The risk gate stopped new trades.")}</div>`);
  const expected = expectedFor(snap);
  if (s.signal_day && s.signal_day < expected)
    alerts.push(`<div class="alert warn"><div><b>No run recorded for ${esc(day(expected))} yet</b> (unless it was a market holiday). The Mac runs at 19:30 and the Nord 2 at 21:00; keep one of them on.</div></div>`);
  const live = liveRecorder(snap.heartbeats, new Date(snap.loadedAt));   // as of the download, not now
  if (live?.alert)
    alerts.push(`<div class="alert bad"><div><b>Quote recorder: ${esc(live.text)}.</b> Open Termux on the phone and check <code>tail -3 ~/aife-recorder.log</code>; the watchdog restarts a stopped recorder within 5 minutes, and a missing FYERS login is approved from the morning notification.</div></div>`);
  const rec = recorderStatus(snap);
  if (rec?.missing_trading_days?.length)
    alerts.push(`<div class="alert warn"><div><b>Quote recorder missed ${rec.missing_trading_days.length} trading day${rec.missing_trading_days.length > 1 ? "s" : ""}:</b> ${esc(rec.missing_trading_days.map(dayShort).join(", "))}. Those quotes can't be recovered. Approve the FYERS login from the morning notification before 09:15 each trading day.</div></div>`);
  const notes = s.notes || [];
  if (notes.length) alerts.push(`<details class="alert info notes"><summary>${notes.length} note${notes.length > 1 ? "s" : ""} from the last run</summary>
    <ul>${notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul></details>`);

  const kpis = `<div class="kpis">
    ${kpi("Account value", rs(equity), dayChange !== null ? `<span class="${tone(dayChange)}">${rsSigned(dayChange)} (${pct(dayChange / prev)}) last session</span>` : "first session", "hero")}
    ${kpi("Since start, before tax", `<span class="${tone(since)}">${pct(since)}</span>`, indexRet !== null ? `NIFTY 500 <span class="${tone(indexRet)}">${pct(indexRet)}</span>` + (equalRet !== null ? ` · Equal wt <span class="${tone(equalRet)}">${pct(equalRet)}</span>` : "") + (factorLine ? `<br>Factor indices: ${factorLine}` : "") : `from ${rs(N(s.initial_capital))}`)}
    ${kpi("After tax, if sold today", hasAfterTax ? `<span class="${tone(atRet)}">${pct(atRet)}</span>` : "–",
      hasAfterTax ? `NIFTY 500 after tax <span class="${tone(atIndex)}">${pct(atIndex)}</span> · lead <span class="${tone(atRet - atIndex)}">${pct(atRet - atIndex)}</span><br>tax ${rs(N(afterTax.tax))} and sale costs ${rs(N(afterTax.sale_costs))} included`
        : "appears when every holding has a close for the latest session")}
    ${kpi("Drawdown", pct(-N(s.drawdown)), `peak ${rs(N(s.peak_equity))}`, "", N(s.drawdown) > 0 ? "down" : "")}
    ${kpi("Cash", rs(cash), `${pctPlain(cash / equity)} of the account`)}
    ${kpi("Holdings", String((s.positions || []).length), `costs paid ${rs(N(s.total_costs))}`)}
  </div>`;

  // account vs index, both rebased to 100 on the first day both exist
  const closes = snap.closes || {};
  const common = curve.filter(([d]) => closes[d]);
  const base = common[0];
  const series = [];
  if (base) {
    series.push({ name: "Account", color: cssVar("--accent"), area: true, points: common.map(([d, e]) => [d, (e / base[1]) * 100]) });
    series.push({ name: "NIFTY 500", color: cssVar("--brand"), points: common.map(([d]) => [d, (closes[d] / closes[base[0]]) * 100]) });
  } else if (curve.length) {
    series.push({ name: "Account", color: cssVar("--accent"), area: true, points: curve.map(([d, e]) => [d, (e / curve[0][1]) * 100]) });
  }
  const sessions = card ? card.sessions : curve.length;
  const reading = card?.reading || "TOO EARLY";
  const readingChip = chip(reading === "TOO EARLY" ? `Too early: ${sessions} of 60 sessions` : reading, reading === "AHEAD" ? "good" : reading === "BEHIND" ? "bad" : "warn");
  const chart = panel("Account vs NIFTY 500", `${lineChart(series, { fmt: (v) => pct((v - 100) / 100, 1) })}
    <div class="inline" style="justify-content:space-between;margin-top:8px">
      <div class="legend">${series.map((x) => `<span><i style="background:${x.color}"></i>${esc(x.name)}</span>`).join("")}</div>
      ${readingChip}
    </div>
    <div class="big-note" style="margin-top:8px">Change since the account's first session. A reading of ahead or behind counts only after 60 sessions, so a lucky week can't be over-read.</div>`,
    card ? `difference <span class="num ${tone(N(card.excess_return))}">${pct(N(card.excess_return))}</span>` : "");

  const planned = proposals(snap).filter((p) => p.signal_day === s.signal_day && isOpen(p))
    .sort((a, b) => (a.side === b.side ? (a.rank ?? 999) - (b.rank ?? 999) : a.side === "SELL" ? -1 : 1));
  const waiting = planned.filter((p) => p.status === "AWAITING_USER" && !decisionOf(snap, p.proposal_id)).length;
  const orders = panel(`Next session's orders`, planned.length ? `<div class="rows">${planned.map(orderRow).join("")}</div>
      <div class="big-note" style="margin-top:6px">Filled at the next session's open. Reject one before 09:15 that day and the run skips it. Planned on ${esc(day(s.signal_day))}.</div>
      ${ui.decisionMessage ? `<div class="alert warn" style="margin-top:8px">${esc(ui.decisionMessage)}</div>` : ""}`
    : `<div class="empty">No orders planned for the next session.</div>`, waiting ? `<span class="chip warn">${waiting} need your OK</span>` : `${planned.length} planned`);
  function orderRow(p) {
    return `<div class="row wrap"><div>${chip(p.side, p.side === "BUY" ? "good" : "bad")}</div>
        <div class="grow"><div class="title">${symBtn(p.symbol)}</div><div class="detail">${esc(p.reason)}</div></div>
        <div class="right num">${esc(p.quantity)} × ${rs2(N(p.reference_price))}<div class="detail">${rs(N(p.quantity) * N(p.reference_price))}</div></div>
        ${decisionControls(snap, p)}
      </div>`;
  }

  const sv = s.surveillance || {};
  const market = panel("Market and strategy", `<div class="rows">
      <div class="row"><div class="grow"><div class="title">New buys</div><div class="detail">The market-breadth gate decides whether the strategy may buy.</div></div>
        <div class="right">${s.gate_open ? chip("Allowed", "good") : chip("Blocked", "bad")}</div></div>
      <div class="row"><div class="grow"><div class="title">Market breadth</div><div class="detail">Share of the ${esc(s.universe_size || 500)} stocks in an uptrend</div></div>
        <div class="right num">${pctPlain(N(s.breadth))}</div></div>
      <div class="row"><div class="grow"><div class="title">Surveillance lists</div><div class="detail">NSE ASM/GSM as of ${esc(dayShort(sv.as_of))}. Listed stocks are never bought.</div></div>
        <div class="right num">${Object.entries(sv.counts || {}).map(([k, v]) => `${esc(k.replace("_", " "))} ${esc(v)}`).join("<br>") || "–"}</div></div>
      <div class="row"><div class="grow"><div class="title">Strategy</div><div class="detail">${esc(s.strategy_id)}</div></div>
        <div class="right">${chip("Paper only", "warn")}</div></div>
    </div>`);

  const pnl = panel("Daily change", dailyPnlChart(curve), "last 30 sessions");
  return `${mlBanner(snap)}${realStrip(snap)}${healthStrip(snap, waiting)}${alerts.length ? `<div class="stack">${alerts.join("")}</div>` : ""}${kpis}
    <div class="grid">${chart}${pnl}</div>${strategyStrip(snap)}<div class="grid">${orders}${allocationPanel(s)}</div>
    <div class="grid">${weekPanel(snap)}${eventsPanel(snap)}</div>
    ${marketStrip(snap)}${whyMarketMoved(snap)}${newsPanel(snap)}<div class="grid">${roadToLive(snap)}${market}${journalSummary(snap)}</div>`;
}

/* Headlines from public RSS feeds (H54): the session's tone and anything naming a holding. Recorded forward only. */
function newsPanel(snap) {
  const n = (latestStatus(snap) || {}).news;
  if (!n) return "";
  const safeLink = (u) => (/^https:\/\//.test(u) ? u : "#");
  const held = Object.entries(n.holdings || {}).map(([sym, items]) => items.map((h) => `<div class="row wrap">
      <div>${symBtn(sym)}</div><div class="grow"><a href="${esc(safeLink(h.link))}" target="_blank" rel="noopener noreferrer">${esc(h.title)}</a>
      <div class="detail">${esc(h.source)} · ${esc(new Date(h.published).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }))}</div></div></div>`).join("")).join("");
  const toneText = isNum(n.tone) ? `${n.negative} negative and ${n.positive} positive of ${n.headlines} headlines` : "no headlines in the session window";
  return panel("News", `<div class="rows"><div class="row"><div class="grow"><div class="title">Tone of the session to ${esc(dayShort(n.session))} 15:30</div>
      <div class="detail">${esc(toneText)}</div></div></div></div>
    ${held ? `<div class="section-h">About your holdings</div><div class="rows">${held}</div>` : `<div class="empty">No recorded headline names a holding this week.</div>`}
    <div class="big-note" style="margin-top:8px">Economic Times, Mint and BusinessLine market feeds, recorded since ${esc(day(n.recorded_since))}. Tone is a fixed word count, not a model; whether it predicts anything is test H54.</div>`);
}

/* What moved with the market on the last session (market-explainer-v1): things that happened together, not causes. */
function whyMarketMoved(snap) {
  const m = (latestStatus(snap) || {}).market_day;
  if (!m) return "";
  const mover = (x) => `<div class="row"><div class="grow"><div class="title">${symBtn(x.symbol)}</div>
      <div class="detail">${esc(x.sector)}${x.filings?.length ? ` · filed: ${esc(x.filings.slice(0, 2).join("; "))}` : ""}</div></div>
      <div class="right num ${tone(x.change)}">${pct(x.change, 1)}</div></div>`;
  const sectors = (m.sectors || []).slice(0, 4).map((x) => `<div class="row"><div class="grow"><div class="title">${esc(x.sector)}</div>
      <div class="detail">${esc(x.rose)} of ${esc(x.members)} rose</div></div><div class="right num ${tone(x.average)}">${pct(x.average, 1)}</div></div>`).join("");
  return panel(`What moved the market, ${dayShort(m.day)}`, `<p style="margin:0 0 12px">${esc(m.summary)}</p>
    <div class="grid">
      <div><div class="section-h">Widest industry moves <span class="aside">average member</span></div><div class="rows">${sectors}</div></div>
      <div><div class="section-h">Biggest gainers</div><div class="rows">${(m.gainers || []).slice(0, 3).map(mover).join("")}</div>
        <div class="section-h">Biggest fallers</div><div class="rows">${(m.losers || []).slice(0, 3).map(mover).join("")}</div></div>
    </div>
    <div class="big-note" style="margin-top:8px">NIFTY 500 members only, from NSE's closing prices, filings and FII/DII figures. These moved together on the day; they are not proven causes.</div>`);
}

/* "4 quote days ... need 60" -> {have: 4, need: 60}; null when a check carries no count */
function checkCount(check) {
  const m = check?.detail?.match(/^(\d+)\b.*?need (\d+)/);
  return m ? { have: Number(m[1]), need: Number(m[2]) } : null;
}
function readinessCheck(snap, name) {
  return latestStatus(snap)?.readiness?.checks?.find((c) => c.name === name) || null;
}
const tile = (state, label, value, sub) =>
  `<div class="tile ${state}"><div class="label">${esc(label)}</div><div class="value">${value}</div><div class="sub">${sub}</div></div>`;

/* One line a trader reads first: is today's data in, did the recorder run, how far along, anything to decide? */
function healthStrip(snap, waiting) {
  const s = snap.summary, st = latestStatus(snap), expected = expectedFor(snap);
  const fresh = s.signal_day && s.signal_day >= expected;
  const data = tile(fresh ? "good" : "warn", "Account data", esc(dayShort(s.signal_day)),
    fresh ? `up to date${st ? ` · ${esc(st.runner)}` : ""}` : `waiting for ${esc(dayShort(expected))}`);
  const rec = recorderStatus(snap), quotes = checkCount(readinessCheck(snap, "observed_bid_ask"));
  const recFresh = rec?.last && rec.last >= expected;
  const live = liveRecorder(snap.heartbeats, new Date(snap.loadedAt));   // as of the download, not now
  const quote = tile(live?.kind === "bad" ? "bad" : !rec ? "plain" : recFresh ? "good" : "warn", "Quote recorder",
    rec ? esc(dayShort(rec.last)) : "–",
    (live ? `${esc(live.text)} · ` : "") + (quotes ? `${quotes.have} of ${quotes.need} full days` : "no report yet"));
  const paper = checkCount(readinessCheck(snap, "paper_trading_history"));
  const dec = st?.decision;
  const record = tile(dec?.reading === "STOP" ? "warn" : "plain", "Paper record",
    paper ? `${paper.have} <small>of ${paper.need}</small>` : "–",
    (paper ? `${Math.max(0, paper.need - paper.have)} sessions to go` : "sessions")
      + (dec ? ` · reads ${esc(dec.reading.toLowerCase())}` : ""));
  const decide = tile(waiting ? "warn" : "good", "Your decisions", String(waiting),
    waiting ? "orders need your OK before 09:15" : "nothing to approve");
  return `<div class="health" aria-label="Status at a glance">${data}${quote}${record}${decide}</div>`;
}

/* The readiness checklist as progress, so the distance to real money is visible every day. */
function roadToLive(snap) {
  const ready = latestStatus(snap)?.readiness;
  if (!ready) return panel("Road to live", `<div class="empty">Appears after the next daily run publishes a machine report.</div>`);
  const label = { edge_established: "A proven strategy", observed_bid_ask: "Days of real bid/ask", paper_trading_history: "Paper sessions",
    paper_drawdown_controlled: "Paper worst fall under 15%", shadow_fills_at_real_quotes: "Fills checked against real quotes",
    ai_reviewer_evaluated: "AI reviewer (if used)", broker_reconciliation_and_idempotent_execution: "Safe order placement built",
    explicit_live_opt_in: "Your go-ahead" };
  const dec = latestStatus(snap)?.decision;
  const verdictKind = { CONTINUE: "good", CANDIDATE: "good", STOP: "bad", "ACCEPT THE INDEX": "warn" };
  const decisionRow = dec ? `<div class="row wrap"><div class="grow"><div class="title">The paper decision at ${esc(dec.checkpoint)} sessions</div>
      <div class="detail">${dec.verdict === "TOO EARLY" ? `${esc(dec.sessions)} of ${esc(dec.checkpoint)} sessions. If decided today: ` : ""}${esc(dec.reasons.join("; "))}. Rules fixed in advance (${esc(dec.version)}): stop if 10 points behind the NIFTY 500, halted, or real fills cost too much; nothing is promoted before 250 sessions.</div></div>
      <div class="right">${chip(dec.verdict === "TOO EARLY" ? dec.reading : dec.verdict, verdictKind[dec.verdict === "TOO EARLY" ? dec.reading : dec.verdict] || "plain")}</div></div>` : "";
  const rows = ready.checks.map((c) => {
    const n = checkCount(c);
    return `<div class="row"><div class="grow"><div class="title">${esc(label[c.name] || c.name.replaceAll("_", " "))}</div>
      ${n ? `<div class="progress">${bar(n.have / n.need, c.passed ? "" : "brand")}<span class="num">${n.have}/${n.need}</span></div>` : `<div class="detail">${esc(c.detail)}</div>`}</div>
      <div class="right">${c.passed ? chip("Done", "good") : chip("Open", "plain")}</div></div>`;
  }).join("");
  const done = ready.checks.filter((c) => c.passed).length;
  return panel("Road to live", `<div class="rows">${decisionRow}${rows}</div>
    <div class="big-note" style="margin-top:6px">Real orders stay blocked until every line is done. Computed from the data on disk; the app cannot change it.</div>`,
    `${done} of ${ready.checks.length} done`);
}

/* H53: the same money split equally between the six paper strategies, or tilted monthly toward the ones beating the index. */
const ALLOC_LABEL = { main: "Baseline (main)", h17: "H20", h29a: "H30", h31a: "H32", h34a: "H35", h36d: "H37" };
function allocatorRows(a) {
  if (!a) return "";
  const w = Object.entries(a.weights || {}).sort((x, y) => y[1] - x[1])
    .map(([k, v]) => `${esc(ALLOC_LABEL[k] || k)} ${pctPlain(v)}`).join(" · ");
  return `<div class="section-h">All six together (H53) <span class="aside">since ${esc(dayShort(a.first_day))}, ${esc(a.sessions)}/${esc(a.verdict_after)} sessions</span></div>
    <div class="rows">
      <div class="row"><div class="grow"><div class="title">Split equally, reset monthly</div></div><div class="right num ${tone(a.equal_return)}">${pct(a.equal_return)}</div></div>
      <div class="row wrap"><div class="grow"><div class="title">Tilted toward the ones beating the index</div><div class="detail">This month: ${w}</div></div><div class="right num ${tone(a.tilted_return)}">${pct(a.tilted_return)}</div></div>
    </div>`;
}

function journalSummary(snap) {
  const realised = snap.account?.realised_by_year || {};
  const years = Object.entries(realised);
  const s = snap.summary;
  return panel("Tax and costs", `<div class="rows">
      <div class="row"><div class="grow"><div class="title">Realised gains</div><div class="detail">${years.length ? years.map(([fy, v]) => `${esc(fy)}: ${esc(rs(N(v?.total ?? v)))}`).join(", ") : "No closed trades yet"}</div></div></div>
      <div class="row"><div class="grow"><div class="title">Estimated tax on realised gains</div></div><div class="right num">${rs(N(s.estimated_tax_on_realised_gains))}</div></div>
      <div class="row"><div class="grow"><div class="title">Trading costs paid</div><div class="detail">Brokerage, STT, exchange and stamp charges</div></div><div class="right num">${rs2(N(s.total_costs))}</div></div>
    </div>`);
}

function viewBook(snap) {
  const s = snap.summary, equity = N(s.equity);
  const rows = holdingRows(snap);
  const { key, dir } = ui.sort;
  rows.sort((a, b) => (typeof a[key] === "string" ? a[key].localeCompare(b[key]) : (a[key] ?? -Infinity) - (b[key] ?? -Infinity)) * dir);
  const tot = rows.reduce((t, r) => ({ value: t.value + r.value, gain: t.gain + r.gain, cost: t.cost + r.value - r.gain,
                                       day: r.dayGain === null || t.day === null ? null : t.day + r.dayGain }), { value: 0, gain: 0, cost: 0, day: 0 });
  const dayTot = rows.length ? tot.day : null;
  const exitCell = (r) => { const x = exitStanding(snap, r.rank); return x ? chip(x.text, x.kind) : "–"; };
  const col = (k, label, cls = "") => `<th class="${cls}" data-act="sort" data-key="${k}" aria-sort="${key === k ? (dir > 0 ? "ascending" : "descending") : "none"}">${esc(label)}${key === k ? (dir > 0 ? " ↑" : " ↓") : ""}</th>`;
  const table = `<div class="tablewrap wide-only"><table>
      <thead><tr>${col("symbol", "Stock", "text")}${col("qty", "Qty")}${col("avg", "Avg cost")}${col("price", "Last")}${col("dayPct", "Today")}${col("value", "Value")}${col("gain", "P&L")}${col("gainPct", "P&L %")}${col("weight", "Weight")}${col("held", "Held")}${col("rank", "Rank", "text")}</tr></thead>
      <tbody>${rows.map((r) => `<tr>
        <td>${symBtn(r.symbol)}<span class="sec">${esc(r.sector)}</span></td>
        <td class="num">${esc(r.qty)}</td><td class="num">${rs2(r.avg)}</td><td class="num">${rs2(r.price)}</td>
        <td class="num ${tone(r.dayPct)}">${pct(r.dayPct)}<span class="sec">${rsSigned(r.dayGain)}</span></td>
        <td class="num">${rs(r.value)}</td><td class="num ${tone(r.gain)}">${rsSigned(r.gain)}</td>
        <td class="num ${tone(r.gainPct)}">${pct(r.gainPct)}</td><td class="num">${pctPlain(r.weight)}</td>
        <td class="num" title="since ${esc(day(r.entry))}">${r.held === null ? "–" : r.held === 0 ? "new" : esc(r.held) + "d"}</td><td class="text">${exitCell(r)}</td></tr>`).join("")}</tbody>
      <tfoot><tr><td>${rows.length} holdings</td><td></td><td></td><td></td><td class="num ${tone(dayTot)}">${rsSigned(dayTot)}</td><td class="num">${rs(tot.value)}</td>
        <td class="num ${tone(tot.gain)}">${rsSigned(tot.gain)}</td><td class="num ${tone(tot.gain)}">${pct(tot.gain / tot.cost)}</td>
        <td class="num">${pctPlain(tot.value / equity)}</td><td></td><td></td></tr></tfoot></table></div>`;
  // phone: one card per holding, P&L always in view; sorted the same way
  const sortChoices = [["value", "Value"], ["gain", "P&L"], ["gainPct", "P&L %"], ["dayPct", "Today"], ["rank", "Rank"]];
  const cards = `<div class="narrow-only stack">
      <div class="hold-sum"><div><div class="label">Value</div><div class="num">${rs(tot.value)}</div></div>
        <div><div class="label">P&L</div><div class="num ${tone(tot.gain)}">${rsSigned(tot.gain)} <small>${pct(tot.gain / tot.cost)}</small></div></div>
        <div><div class="label">Today</div><div class="num ${tone(dayTot)}">${rsSigned(dayTot)}</div></div></div>
      <div class="seg" role="group" aria-label="Sort holdings">${sortChoices.map(([k, l]) =>
        `<button type="button" data-act="sort" data-key="${k}" aria-pressed="${key === k}">${l}${key === k ? (dir > 0 ? " ↑" : " ↓") : ""}</button>`).join("")}</div>
      <div class="rows">${rows.map((r) => { const x = exitStanding(snap, r.rank); return `
        <div class="hold" data-act="stock" data-key="${esc(r.symbol)}" role="button" tabindex="0">
          <div class="hold-top"><span class="sym">${esc(r.symbol)}</span><span class="num ${tone(r.gain)}">${rsSigned(r.gain)}</span></div>
          <div class="hold-mid"><span class="muted">${esc(r.qty)} × ${rs2(r.price)} · ${pctPlain(r.weight)}</span><span class="num ${tone(r.gainPct)}">${pct(r.gainPct)}</span></div>
          <div class="hold-low"><span class="num ${tone(r.dayPct)}">Today ${pct(r.dayPct)}</span><span class="muted">${r.held === null ? "" : r.held === 0 ? "bought this session" : esc(r.held) + "d held"}</span>${x ? chip(x.text, x.kind) : ""}</div>
        </div>`; }).join("")}</div></div>`;
  const holdings = rows.length ? table + cards : `<div class="empty">No holdings. The account is all cash.</div>`;
  const exitNote = N(s.exit_rank)
    ? `<div class="big-note" style="margin-top:8px">Exit rule: a holding is sold at the next open once its momentum rank falls past ${esc(s.exit_rank)} of ${esc(s.ranked_count)}${s.stops?.stop_loss_pct || s.stops?.trailing_stop_pct ? "" : ". There is no price stop-loss in this strategy"}. Tap a stock for its chart.</div>`
    : `<div class="big-note" style="margin-top:8px">Ranks and the exit rule appear after the next daily run. Tap a stock for its chart.</div>`;

  const cashShare = N(s.cash) / equity;
  const largest = rows.reduce((m, r) => Math.max(m, r.weight), 0);
  const conc = panel("Concentration", `<div class="rows">
      <div class="row"><div class="grow"><div class="title">Largest holding</div></div><div class="right num">${pctPlain(largest)}</div></div>
      <div class="row"><div class="grow"><div class="title">Holdings</div></div><div class="right num">${rows.length}</div></div>
      <div class="row"><div class="grow"><div class="title">Invested</div></div><div class="right num">${pctPlain(1 - cashShare)}</div></div>
      <div class="row"><div class="grow"><div class="title">Unrealised P&L</div></div><div class="right num ${tone(tot.gain)}">${rsSigned(tot.gain)}</div></div>
    </div>`);
  const elsewhere = `<div class="big-note" style="margin:0 2px">Allocation by sector is on Overview; limits, a bad day and past crashes are on Risk.</div>`;
  return `${panel("Holdings", holdings + exitNote, `prices as of ${esc(day(s.signal_day))} close`)}${taxPanel(snap)}<div class="grid">${conc}</div>${elsewhere}`;
}

function viewOrders(snap) {
  const all = proposals(snap).sort((a, b) => b.signal_day.localeCompare(a.signal_day) || (a.rank ?? 999) - (b.rank ?? 999));
  const filters = { planned: isOpen, blocked: (p) => p.status.startsWith("REJECTED"),
                    filled: (p) => p.status === "FILLED", all: () => true };
  const counts = Object.fromEntries(Object.entries(filters).map(([k, f]) => [k, all.filter(f).length]));
  const labels = { planned: "Planned", blocked: "Blocked", filled: "Filled", all: "All" };
  // open on what has entries: the next session's orders when there are any, else the fills
  const current = ui.orderFilter || (counts.planned ? "planned" : "filled");
  const seg = `<div class="seg" role="group" aria-label="Filter orders">${Object.keys(filters).map((k) =>
    `<button type="button" data-act="filter" data-key="${k}" aria-pressed="${current === k}">${labels[k]} <span class="num">${counts[k]}</span></button>`).join("")}</div>`;
  const shown = all.filter(filters[current]);
  const byDay = {};
  for (const p of shown) (byDay[p.signal_day] ||= []).push(p);
  const groups = Object.entries(byDay).map(([d, ps]) => `<div class="panel"><h2><span>Signal of ${esc(day(d))}</span><span class="aside">${ps.length}</span></h2><div class="rows">
    ${ps.map((p) => {
      const ref = N(p.reference_price), fill = N(p.fill_price);
      const slip = fill && ref ? (fill - ref) / ref : null;
      const controls = decisionControls(snap, p);
      const right = p.status === "FILLED"
        ? `${esc(p.quantity)} @ ${rs2(fill)}<div class="detail">${dayShort(p.fill_day)} · vs signal ${slip === null ? "–" : `<span class="${p.side === "BUY" ? tone(-slip) : tone(slip)}">${pct(slip)}</span>`}${p.realised_gain ? ` · P&L <span class="${tone(N(p.realised_gain))}">${rsSigned(N(p.realised_gain))}</span>` : ""}</div>`
        : `${N(p.quantity) ? esc(p.quantity) + " × " : ""}${rs2(ref)}`;
      return `<div class="row wrap"><div>${chip(p.side, p.side === "BUY" ? "good" : "bad")}</div>
        <div class="grow"><div class="title">${symBtn(p.symbol)} ${statusChip(p.status)}</div>
          <div class="detail">${esc(p.reason)}${p.status_reason && p.status_reason !== "within every limit" ? ` · <b>${esc(p.status_reason)}</b>` : ""}</div></div>
        <div class="right num">${right}</div>${controls}</div>`;
    }).join("")}</div></div>`).join("");
  const empty = `<div class="panel"><div class="empty">${{ planned: "Nothing planned for the next session.", blocked: "No orders blocked by the risk gate.", filled: "No fills yet.", all: "No orders yet." }[current]}</div></div>`;
  return `<div class="inline" style="justify-content:space-between">${seg}<span class="muted" style="font-size:12.5px">Blocked = stopped by the risk gate, the AI reviewer or you, with the reason.</span></div>
    ${ui.decisionMessage ? `<div class="alert warn">${esc(ui.decisionMessage)}</div>` : ""}${realPanel(snap)}${groups || empty}`;
}

function viewResearch(snap) {
  const s = snap.summary;
  const held = new Set((s.positions || []).map((p) => p.symbol));
  const latest = Object.fromEntries(proposals(snap).filter((p) => p.signal_day === s.signal_day).map((p) => [p.symbol, p]));
  const top = (s.top_ranked || []).map((t, i) => {
    const p = latest[t.symbol];
    const state = held.has(t.symbol) ? chip("Held", "plain") : p ? statusChip(p.status) : "";
    return `<tr><td class="num">${i + 1}</td><td class="text">${symBtn(t.symbol)}${p?.status_reason && p.status.startsWith("REJECTED") ? `<span class="sec">${esc(p.status_reason)}</span>` : ""}</td>
      <td class="num up">${pct(N(t.score), 0)}</td><td class="num">${rs2(N(t.close))}</td><td>${state}</td></tr>`;
  }).join("");
  const signals = panel("Strongest momentum today", top
    ? `<div class="tablewrap"><table><thead><tr><th>#</th><th class="text">Stock</th><th>12-1 return</th><th>Close</th><th>Status</th></tr></thead><tbody>${top}</tbody></table></div>
       <div class="big-note" style="margin-top:8px">Ranked by return over the last 12 months excluding the latest month, among the ${esc(s.universe_size || 500)} most traded stocks. This ranking has not beaten the index in testing (H14), so the account trades it on paper only.</div>`
    : `<div class="empty">No ranking in this run.</div>`, esc(day(s.signal_day)));

  const hyps = hypothesesOf(snap).slice().reverse();          // newest first
  const counts = {};
  hyps.forEach((h) => { counts[h.status] = (counts[h.status] || 0) + 1; });
  const filterOn = ui.hypFilter && counts[ui.hypFilter] ? ui.hypFilter : null;
  const listed = hyps.filter((h) => !filterOn || h.status === filterOn);
  const shownHyps = ui.hypAll || filterOn ? listed : listed.slice(0, 25);
  const filterBtn = (key, label, n) => `<button type="button" class="hf" data-act="hyp-filter" data-key="${esc(key)}" aria-pressed="${(filterOn || "") === key}">${label}<span class="num">${n}</span></button>`;
  const hypPanel = panel("Strategies tested", `<div class="hfs" role="group" aria-label="Show by verdict">${filterBtn("", "All", hyps.length)}${Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([k, v]) => filterBtn(k, verdictChip(k), v)).join("")}</div>
    <div class="rows">${shownHyps.map((h) => `<div class="row"><div class="num muted" style="width:40px">${esc(h.id)}</div>
      <div class="grow"><div class="title">${esc(h.name)}</div><div class="detail">${esc(h.why)}</div></div><div class="right">${verdictChip(h.status)}</div></div>`).join("")}</div>
    ${shownHyps.length < listed.length ? `<button type="button" class="btn small" data-act="hyp-all" style="margin-top:10px">Show all ${listed.length}</button>` : ""}
    <div class="big-note" style="margin-top:8px">Each was written down before it was run, and none was changed after. A backtest that passes is a candidate, not proof: it earns a forward paper test before any money.</div>`,
    `${hyps.length} total`);

  const st = latestStatus(snap);
  const ready = st?.readiness;
  const readyPanel = panel("Live readiness", ready ? `<div style="margin-bottom:8px">${ready.verdict === "LIVE_READY" ? chip("Ready for live", "good") : chip("Live trading blocked", "bad")}</div>
    <div class="rows">${ready.checks.map((c) => `<div class="row"><div>${c.passed ? chip("Pass", "good") : chip("Not yet", "bad")}</div>
      <div class="grow"><div class="title">${esc(c.name.replaceAll("_", " "))}</div><div class="detail">${esc(c.detail)}</div></div></div>`).join("")}</div>`
    : `<div class="empty">Appears after the next daily run publishes a machine report.</div>`);

  const proj = st?.project;
  let planPanel = panel("Plan progress", `<div class="empty">Appears after the next daily run publishes a machine report.</div>`);
  if (proj?.milestones?.length) {
    const c = proj.milestone_counts, total = c.done + c.partial + c.open;
    const list = (state) => proj.milestones.filter((m) => m.state === state).map((m) => `<div class="row"><div class="grow"><div class="title">${esc(m.name)}</div><div class="detail">${esc(m.detail)}</div></div></div>`).join("");
    planPanel = panel("Plan progress", `<div class="split" aria-label="${c.done} done, ${c.partial} partly done, ${c.open} not built">
        <span style="width:${(c.done / total) * 100}%;background:var(--up)"></span><span style="width:${(c.partial / total) * 100}%;background:var(--warn)"></span><span style="width:${(c.open / total) * 100}%;background:var(--line)"></span></div>
      <div class="inline" style="margin:8px 0 4px">${chip(`${c.done} done`, "good")}${chip(`${c.partial} partly done`, "warn")}${chip(`${c.open} not built`, "plain")}</div>
      <div class="section-h" style="margin-top:12px">Partly done</div><div class="rows">${list("partial")}</div>
      <div class="section-h" style="margin-top:12px">Not built</div><div class="rows">${list("open")}</div>
      <details style="margin-top:8px"><summary>Done (${c.done})</summary><div class="rows">${list("done")}</div></details>`, `${total} items`);
  }
  return `<div class="grid">${signals}${hypPanel}</div><div class="grid">${readyPanel}${planPanel}</div>${divergencePanel(snap)}${orderShadowPanel(snap)}${allocationPanel(snap)}`;
}

/* Research vs paper vs the recorded quote (paper-divergence-v1): is the cost and fill model honest? */
function divergencePanel(snap) {
  const rows = latestStatus(snap)?.divergence;
  if (!rows?.length) return "";
  const labels = Object.fromEntries((latestStatus(snap)?.forward_tests || []).map((t) => [t.name, t.label]));
  const money = (v) => (N(v) === null ? "n/a" : rs(N(v)));
  const body = rows.map((r) => {
    const a = r.attribution || {};
    const gap = r.quote_gap_fills ? `${pct(N(r.quote_gap_mean), 2)} over ${r.quote_gap_fills} fills with a quote` : "no recorded quote beside a fill yet";
    return `<div class="row wrap"><div class="grow"><div class="title">${esc(r.name === "main" ? "Baseline (main account)" : labels[r.name] || r.name)}</div>
      <div class="detail">${r.fills} fills · signal close to open ${pct(N(r.signal_decay_mean), 2)} on average · open to real quote ${esc(gap)}</div>
      <div class="detail">${a.trades} closed trades: signal ${money(a.signal)}, overnight moves ${money(a.overnight)}, costs ${money(a.costs)}, booked ${money(a.gain)}</div>
      <div class="detail">turnover ${N(r.turnover) === null ? "n/a" : N(r.turnover).toFixed(1) + "x a year"} · cash ${pctPlain(N(r.cash_share))} of the account</div></div></div>`;
  }).join("");
  return panel("Research vs paper vs real quotes", `<div class="rows">${body}</div>
    <div class="big-note" style="margin-top:8px">Research and paper both fill at the next open. Positive figures are costs: how much worse the open was than the signal's close, and how much worse the recorded ask or bid was than the open. The research cost model charges no spread, so the quote gap is what it leaves out. Market impact is not modelled.</div>`);
}

/* Order-level shadow (order-shadow-v1, H64): what each way of working a real order would have paid. */
function orderShadowPanel(snap) {
  const s = latestStatus(snap)?.order_shadow;
  if (!s) return "";
  const names = { MARKETABLE: "Cross the spread at 09:16", PASSIVE_MID: "Limit at the mid, 30 minutes", TWAP_30: "Average over 09:16-09:45" };
  const rows = (s.styles || []).map((r) => `<tr><td class="text">${esc(names[r.style] || r.style)}</td><td class="num">${r.orders}</td>
    <td class="num">${pct(N(r.mean_cost), 3)}</td><td class="num">${r.style === "MARKETABLE" ? "-" : pct(N(r.mean_vs_marketable), 3)}</td></tr>`).join("");
  const verdict = s.chosen ? `Rule decided: ${esc(names[s.chosen] || s.chosen)}` : `${s.covered} of ${s.minimum_orders} orders needed before the rule decides`;
  return panel("How a real order would have filled", `<div class="big-note">${s.covered} of ${s.orders} paper orders had a quote recorded that morning. Resting limit filled ${s.passive_fill_rate == null ? "n/a" : pctPlain(N(s.passive_fill_rate))} of the time.</div>
    <div class="tablewrap" style="margin-top:8px"><table><thead><tr><th class="text">Style</th><th>Orders</th><th>Cost vs open</th><th>vs crossing</th></tr></thead><tbody>${rows}</tbody></table></div>
    <div class="big-note" style="margin-top:8px">${verdict}. Positive figures are costs. A touch of the limit counts as a fill, so the limit style is shown at its best.</div>`);
}

/* Fixed asset-class mixes tracked forward from 2026-12-31 (allocation-tracker-v1): information, no orders. */
function allocationPanel(snap) {
  const t = latestStatus(snap)?.allocations;
  if (!t) return "";
  const body = (t.mixes || []).map((m) => {
    if (m.status !== "tracking") return `<div class="row"><div class="grow"><div class="title">${esc(m.name)}</div><div class="detail">${esc(m.status)}</div></div></div>`;
    const sleeves = (m.sleeves || []).map((s) => `${esc(s.asset)} ${pctPlain(N(s.weight))} (target ${pctPlain(N(s.target), 0)})`).join(" · ");
    return `<div class="row"><div class="grow"><div class="title">${esc(m.name)}</div>
      <div class="detail">${pct(N(m.value) - 1, 2)} since ${esc(t.start)} over ${m.months} months · after tax if sold ${pct(N(m.after_tax_if_sold) - 1, 2)} · worst fall ${pctPlain(N(m.worst_fall))}</div>
      <div class="detail">${sleeves}</div></div></div>`;
  }).join("");
  return panel("Asset-class mixes (forward, information)", `<div class="rows">${body}</div>
    <div class="big-note" style="margin-top:8px">Each asset class is a separate sleeve with its own fund, lots and tax rule; the mix is rebalanced every March. Values are month-end NAVs and index closes, so a month's falls inside it are not seen. Nothing is traded.</div>`);
}

function viewSystem(snap) {
  const history = panel("Account history", `<div class="rows">${(snap.commits || []).map((c) => {
      const msg = c.commit?.message || "";
      const m = msg.match(/paper run (\S+) by (\S+)/);
      return `<div class="row"><div class="grow"><div class="title">${m ? `Session ${esc(day(m[1]))}` : esc(msg.split("\n")[0])}</div>
        <div class="detail">${esc(when(c.commit?.committer?.date))}</div></div><div class="right">${m ? chip(m[2], "plain") : ""}</div></div>`;
    }).join("") || `<div class="empty">No history.</div>`}</div>
    <div class="big-note" style="margin-top:6px">Whichever machine runs first records the session; the others see it's done and stop.</div>`);

  // a machine that has not reported for two weeks (GitHub, since its Actions stopped) is folded away, not shown as live
  const fresh = (m) => Date.now() - new Date(m.generated_at).getTime() < 14 * 86400e3;
  const reports = Object.values(snap.statuses || {}).filter((m) => m.runner);
  const stale = reports.filter((m) => !fresh(m));
  const machines = reports.filter(fresh)
    .sort((a, b) => String(a.runner).localeCompare(String(b.runner))).map((m) => {
    const rec = m.project?.recorder, data = m.project?.data || [];
    return panel(`Machine: ${m.runner}`, `<div class="big-note">Last report ${esc(when(m.generated_at))}</div>
      ${rec && rec.recorded_days > 0 ? `<div style="margin-top:10px"><div class="inline" style="justify-content:space-between"><b>Quote recorder</b><span class="num">${esc(rec.sealed_days)} of ${esc(rec.target_days)} days</span></div>${bar(rec.sealed_days / rec.target_days)}
        <div class="detail muted" style="margin-top:4px;font-size:12.5px">${rec.missing_trading_days.length ? `Missed: ${esc(rec.missing_trading_days.map(dayShort).join(", "))}` : "No missed trading days."} Last recorded ${esc(dayShort(rec.last))}.</div></div>` : ""}
      <div class="tablewrap" style="margin-top:10px"><table><thead><tr><th class="text">Data on this machine</th><th>Amount</th><th>Newest</th></tr></thead><tbody>
        ${data.map((d) => `<tr><td class="text">${esc(d.name)}</td><td class="num">${esc(inr0.format(d.count))} ${esc(d.unit)}</td><td class="num">${esc(d.last ? dayShort(d.last) : "–")}</td></tr>`).join("")}
      </tbody></table></div>`);
  }).join("") || panel("Machines", `<div class="empty">Each machine adds a report after its next daily run.</div>`);
  const staleNote = stale.length ? `<div class="big-note" style="margin:0 2px">Not shown: ${stale.map((m) => `${esc(m.runner)} (last report ${esc(when(m.generated_at))})`).join(", ")}.</div>` : "";

  const token = saved.get(KEYS.token) || "";
  const settings = panel("Settings", `<div class="rows">
      <div class="row"><div class="grow"><div class="title">Repository</div><div class="detail">${esc(snap.repo)}</div></div></div>
      <div class="row"><div class="grow"><div class="title">GitHub token</div><div class="detail num">${esc(token.slice(0, 11))}…${esc(token.slice(-4))} · stored on this device only</div></div>
        <div class="right inline"><button class="btn" type="button" data-act="change-token">Change</button><button class="btn" type="button" data-act="signout">Sign out</button></div></div>
      <div class="row"><div class="grow"><div class="title">App</div><div class="detail">${APP_VERSION} · paper money only, with no way to place real orders</div></div></div>
    </div>`);
  return `${devicesPanel(snap)}<div class="grid">${machines}</div>${staleNote}${history}${settings}`;
}

/* The ML account (H55) as the machines report it: newest report wins for dates; capability per machine. */
function mlInfo(snap) {
  const reports = Object.values(snap.statuses || {}).filter((s) => s.ml).sort(newestFirst);
  if (!reports.length) return null;
  const best = reports.find((r) => r.ml.next) || reports[0];
  const last = reports.map((r) => r.ml.last_session).filter(Boolean).sort().pop() || null;
  return { next: best.ml.next, lastDate: best.ml.last_date, lastSession: last, approximate: !!best.ml.approximate,
           capable: Object.fromEntries(reports.map((r) => [r.runner, r.ml])) };
}
const istDate = (offsetDays = 0) => new Date(Date.now() + 5.5 * 3600e3 + offsetDays * 86400e3).toISOString().slice(0, 10);

/* A banner on the Desk the evening before and on the day of an ML rebalance, until a machine has run it. */
function mlBanner(snap) {
  const m = mlInfo(snap);
  if (!m?.next) return "";
  const today = istDate(), tomorrow = istDate(1);
  const rough = m.approximate ? " (NSE's holiday calendar could not be read, so this date may be off by a holiday)" : "";
  if (m.next === today && !(m.lastSession && m.lastSession >= today))
    return `<div class="alert warn"><b>Today is an ML rebalance date (H55).</b> Keep the Mac on and awake at 19:30, or the Nord 2 on, charging and on Wi-Fi at 21:00. Either one runs it.${esc(rough)}</div>`;
  if (m.next === tomorrow)
    return `<div class="alert"><b>Tomorrow (${esc(dayShort(m.next))}) is an ML rebalance date.</b> Make sure the Mac or the Nord 2 will be on in the evening.${esc(rough)}</div>`;
  return "";
}

/* Who does what: the three devices and what each must be doing. */
function devicesPanel(snap) {
  const st = snap.statuses || {};
  const seen = (name) => st[name] ? `last report ${esc(when(st[name].generated_at))}` : "no report yet";
  const ml = mlInfo(snap);
  const mlCap = (name) => !ml?.capable?.[name] ? "" : ml.capable[name].capable ? chip("Runs the ML account", "good")
    : `<span class="sec">ML: ${esc(ml.capable[name].why)}</span>`;
  const row = (title, role, name) => `<div class="row wrap"><div class="grow"><div class="title">${title}</div><div class="detail">${role}</div>
      ${name ? `<div class="detail">${seen(name)}</div>` : ""}</div><div class="right">${name ? mlCap(name) : ""}</div></div>`;
  return panel("Who does what", `<div class="rows">
      ${row("Galaxy S24 (your phone)", "Reads this Desk and gets every ntfy alert. Approve the FYERS login from here each morning before 09:15.", null)}
      ${row("OnePlus Nord 2", "Records quotes 09:15-15:30 (keep it charging, on Wi-Fi, left alone; it repairs its own Wi-Fi). Runs the daily job at 21:00 and the ML account when the Mac did not; sends the ML rebalance reminders. AI model after 15:45.", "phone")}
      ${row("Mac", "Runs the daily job at 19:30 and the ML account first; checks the Nord 2's recorder at 09:20, 10:00, 12:00 and 14:00 and records in its place until it is back; backs up the evidence.", "mac")}
      ${row("GitHub", "Holds the shared data and this app. Its scheduled jobs are off since 22 Dec (free minutes used up); the Nord 2 and the Mac do them.", null)}
    </div>
    ${ml ? `<div class="section-h">ML account (H55)</div><div class="rows">
      <div class="row"><div class="grow"><div class="title">Next rebalance</div><div class="detail">Every 21 sessions; reminders the evening before, at 09:00 and at 18:30</div></div><div class="right num">${esc(ml.next ? day(ml.next) : "–")}</div></div>
      <div class="row"><div class="grow"><div class="title">Last session processed</div></div><div class="right num">${esc(ml.lastSession ? day(ml.lastSession) : "not opened yet")}</div></div>
    </div>` : ""}`);
}

/* Daily candles with the 50- and 200-day averages, volume, RSI(14) and the account's own fills marked. */
function candleChart(info, fills, ref) {
  const c = info?.candles || [];
  if (c.length < 2) return null;
  const W = 640, L = 50, R = 12, PT = 10, PH = 200, VH = 46, GAP = 8, RH = 64, B = 22;
  const H = PT + PH + GAP + VH + GAP + RH + B;
  const n = c.length, step = (W - L - R) / n, bw = Math.max(1, Math.min(7, step * 0.65));
  const xs = (i) => L + step * (i + 0.5);
  const vals = c.flatMap((k) => [k[2], k[3]]).concat((info.ma50 || []).filter(isNum), (info.ma200 || []).filter(isNum));
  if (ref) vals.push(ref.value);
  let lo = Math.min(...vals), hi = Math.max(...vals);
  const pad = (hi - lo) * 0.06 || 1; lo -= pad; hi += pad;
  const y = (v) => PT + (1 - (v - lo) / (hi - lo)) * PH;
  const vols = c.map((k) => k[5]).sort((a, b) => a - b);
  const vTop = PT + PH + GAP, vMax = vols[Math.floor(vols.length * 0.95)] || vols[vols.length - 1] || 1;   // one spike must not flatten the rest
  const vh = (v) => Math.min(VH, (v / vMax) * VH);
  const rTop = vTop + VH + GAP, ry = (v) => rTop + (1 - v / 100) * RH;
  const parts = [];
  for (let i = 0; i <= 4; i++) {
    const v = lo + ((hi - lo) * i) / 4;
    parts.push(`<line class="grid-line" x1="${L}" x2="${W - R}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}"/><text x="${L - 6}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end">${esc(inr0.format(v))}</text>`);
  }
  if (ref) parts.push(`<line class="ref-line" x1="${L}" x2="${W - R}" y1="${y(ref.value).toFixed(1)}" y2="${y(ref.value).toFixed(1)}"/><text x="${W - R}" y="${(y(ref.value) - 4).toFixed(1)}" text-anchor="end">${esc(ref.label)}</text>`);
  c.forEach((k, i) => {
    const up = k[4] >= k[1], cls = up ? "c-up" : "c-down", x = xs(i);
    const top = y(Math.max(k[1], k[4])), bot = y(Math.min(k[1], k[4]));
    parts.push(`<line class="${cls}" x1="${x.toFixed(1)}" x2="${x.toFixed(1)}" y1="${y(k[2]).toFixed(1)}" y2="${y(k[3]).toFixed(1)}"/>` +
      `<rect class="${cls}" x="${(x - bw / 2).toFixed(1)}" y="${top.toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(1, bot - top).toFixed(1)}"/>` +
      `<rect class="vol ${cls}" x="${(x - bw / 2).toFixed(1)}" y="${(vTop + VH - vh(k[5])).toFixed(1)}" width="${bw.toFixed(1)}" height="${vh(k[5]).toFixed(1)}"/>`);
  });
  const line = (arr, cls) => {
    const pts = (arr || []).map((v, i) => (isNum(v) ? `${xs(i).toFixed(1)},${y(v).toFixed(1)}` : null));
    const runs = []; let cur = [];
    pts.forEach((p) => { if (p) cur.push(p); else if (cur.length) { runs.push(cur); cur = []; } });
    if (cur.length) runs.push(cur);
    return runs.map((r) => `<polyline class="${cls}" points="${r.join(" ")}"/>`).join("");
  };
  parts.push(line(info.ma50, "ma50"), line(info.ma200, "ma200"));
  const index = Object.fromEntries(c.map((k, i) => [k[0], i]));
  for (const f of fills) {
    const i = index[f.day];
    if (i === undefined) continue;
    const x = xs(i), buy = f.side === "BUY";
    const yy = buy ? y(c[i][3]) + 4 : y(c[i][2]) - 4;
    const tri = buy ? `${x},${yy} ${x - 5},${yy + 8} ${x + 5},${yy + 8}` : `${x},${yy} ${x - 5},${yy - 8} ${x + 5},${yy - 8}`;
    parts.push(`<polygon class="${buy ? "m-buy" : "m-sell"}" points="${tri}"><title>${esc(f.side)} ${esc(dayShort(f.day))} at ${esc(inr2.format(f.price))}</title></polygon>`);
  }
  parts.push(`<rect class="rsi-band" x="${L}" y="${ry(70).toFixed(1)}" width="${W - L - R}" height="${(ry(30) - ry(70)).toFixed(1)}"/>`,
    `<text x="${L - 6}" y="${(ry(70) + 4).toFixed(1)}" text-anchor="end">70</text><text x="${L - 6}" y="${(ry(30) + 4).toFixed(1)}" text-anchor="end">30</text>`,
    `<text x="${L - 6}" y="${(vTop + 10).toFixed(1)}" text-anchor="end">Vol</text>`);
  const rsiPts = (info.rsi14 || []).map((v, i) => (isNum(v) ? `${xs(i).toFixed(1)},${ry(v).toFixed(1)}` : null)).filter(Boolean);
  if (rsiPts.length > 1) parts.push(`<polyline class="rsi" points="${rsiPts.join(" ")}"/>`);
  parts.push(`<text x="${L}" y="${H - 6}">${esc(dayShort(c[0][0]))}</text><text x="${W - R}" y="${H - 6}" text-anchor="end">${esc(dayShort(c[n - 1][0]))}</text>`);
  const lastRsi = [...(info.rsi14 || [])].reverse().find(isNum);
  return `<svg class="chart candles" viewBox="0 0 ${W} ${H}" role="img" aria-label="Daily candles with 50 and 200 day averages, volume and RSI">${parts.join("")}</svg>
    <div class="legend"><span><i class="lg-ma50"></i>50-day average</span><span><i class="lg-ma200"></i>200-day average</span>
      <span><i class="lg-rsi"></i>RSI(14)${isNum(lastRsi) ? ` ${lastRsi.toFixed(0)}` : ""}</span>${fills.length ? `<span>▲ bought ▼ sold</span>` : ""}</div>`;
}

const crore = (v) => (isNum(v) ? (v < 0 ? "−" : "") + "₹" + inr0.format(Math.abs(v) / 1e7) + " cr" : "–");

/* What the filings say, as known at the last close. Every figure is computed from NSE filings by their publish date. */
function companyCard(card) {
  if (!card) return `<div class="section-h">Company</div><div class="empty">No filings for this stock on the machine that reported last.</div>`;
  const ratio = (v, d = 1) => (isNum(v) ? v.toFixed(d) : "–");
  const stat = (label, value, cls = "") => `<div><div class="label">${esc(label)}</div><div class="num ${cls}">${value}</div></div>`;
  const qs = card.quarters || [];
  const maxRev = Math.max(1, ...qs.map((q) => Math.abs(q[1] || 0)));
  const bars = qs.length ? `<div class="qbars" role="img" aria-label="Revenue and net profit, last ${qs.length} quarters">${qs.map((q) => {
      const rev = q[1] || 0, np = q[2] || 0;
      return `<div class="q" title="${esc(dayShort(q[0]))}: revenue ${esc(crore(rev))}, profit ${esc(crore(np))}">
        <div class="qcol"><span class="rev" style="height:${(Math.abs(rev) / maxRev) * 100}%"></span><span class="${np >= 0 ? "np" : "np neg"}" style="height:${(Math.abs(np) / maxRev) * 100}%"></span></div>
        <div class="qlab">${esc(new Date(q[0] + "T00:00:00").toLocaleDateString("en-IN", { month: "short", year: "2-digit" }))}</div></div>`;
    }).join("")}</div>
    <div class="legend"><span><i class="lg-rev"></i>Revenue</span><span><i class="lg-np"></i>Net profit</span><span>latest ${esc(crore(qs[qs.length - 1][1]))} / ${esc(crore(qs[qs.length - 1][2]))}</span></div>` : "";
  return `<div class="section-h">Company <span class="aside">${card.consolidated ? "consolidated" : "standalone"}, quarter to ${esc(day(card.period_end))}</span></div>
    <div class="stats">${stat("P/E (TTM)", ratio(card.pe_ttm))}${stat("Price / book", ratio(card.price_to_book))}${stat("ROE (TTM)", pctPlain(card.roe_ttm), tone(card.roe_ttm))}
      ${stat("Debt / equity", ratio(card.debt_to_equity, 2))}${stat("Revenue growth", pct(card.revenue_growth_yoy, 1), tone(card.revenue_growth_yoy))}${stat("Net margin", pctPlain(card.net_margin), tone(card.net_margin))}
      ${stat("Profitable quarters", isNum(card.profitable_quarters_8) ? `${card.profitable_quarters_8} of 8` : "–")}${stat("Promoter holding", isNum(card.promoter_pct) ? card.promoter_pct.toFixed(1) + "%" : "–")}${stat("Promoter, 1 year", isNum(card.promoter_change_4q) ? sign(card.promoter_change_4q) + Math.abs(card.promoter_change_4q).toFixed(1) + " pts" : "–", tone(card.promoter_change_4q))}</div>
    ${bars}
    <div class="big-note">From the company's NSE filings, using only what was published by the last close (latest published ${esc(day(card.published))}). Revenue growth compares with the same quarter a year earlier. A dash means the filings don't support that figure; nothing is estimated.</div>`;
}

const rupeesShort = (v) => {
  if (!isNum(v)) return "–";
  const a = Math.abs(v);
  const text = a >= 1e7 ? `${(a / 1e7).toFixed(a >= 1e9 ? 0 : 1)} cr` : a >= 1e5 ? `${(a / 1e5).toFixed(1)} lakh` : inr0.format(a);
  return (v < 0 ? "−" : "") + "₹" + text;
};
const INSIDER_GROUP = { PROMOTER: "promoter", DIRECTOR: "director", KMP: "key manager" };

/* Open-market trades by the company's promoters, directors and key managers: information, not a signal (H48). */
function insiderCard(card) {
  if (!card) return "";
  const head = `<div class="section-h">Insider trades <span class="aside">last ${esc(card.days)} days</span></div>`;
  const note = `<div class="big-note">Open-market buying and selling by promoters, directors and key managers, as disclosed to NSE. Shown for information: whether it helps pick stocks is test H48.</div>`;
  if (!card.trades) return `${head}<div class="empty">None disclosed since ${esc(day(card.from))}.</div>${note}`;
  const net = card.bought - card.sold;
  const stat = (label, value, cls = "") => `<div><div class="label">${esc(label)}</div><div class="num ${cls}">${value}</div></div>`;
  const rows = (card.latest || []).map((t) => `<div class="row wrap"><div>${chip(t.side, t.side === "BUY" ? "good" : "bad")}</div>
      <div class="grow"><div class="title">${esc(t.person || "Not named")}</div><div class="detail">${esc(INSIDER_GROUP[t.group] || "insider")} · disclosed ${esc(dayShort(t.disclosed))}</div></div>
      <div class="right num">${rupeesShort(t.value)}</div></div>`).join("");
  return `${head}<div class="stats">${stat("Bought", rupeesShort(card.bought))}${stat("Sold", rupeesShort(card.sold))}${stat("Net", rupeesShort(net), tone(net))}</div>
    <div class="rows">${rows}</div>${card.trades > (card.latest || []).length ? `<div class="muted" style="font-size:12.5px">Latest ${(card.latest || []).length} of ${esc(card.trades)} trades.</div>` : ""}${note}`;
}

/* One stock: price chart, returns, the position, and the latest proposal with its decision. */
function stockSheet(snap, symbol) {
  const info = stockOf(snap, symbol);
  const holding = holdingRows(snap).find((r) => r.symbol === symbol);
  const props = proposals(snap).filter((p) => p.symbol === symbol)
    .sort((a, b) => b.signal_day.localeCompare(a.signal_day));
  const latest = props.find((p) => p.signal_day === snap.summary.signal_day);
  const ranked = (snap.summary.top_ranked || []).findIndex((t) => t.symbol === symbol);
  const closes = info?.closes || [];
  const ret = (n) => (n > 0 && closes.length > n ? closes[closes.length - 1][1] / closes[closes.length - 1 - n][1] - 1 : null);
  const hi = closes.length ? Math.max(...closes.map((c) => c[1])) : null;
  const lo = closes.length ? Math.min(...closes.map((c) => c[1])) : null;
  const last = info?.close ?? holding?.price ?? N(latest?.reference_price);
  const entryRef = holding?.entryPrice ? { value: holding.entryPrice, label: `bought ${inr2.format(holding.entryPrice)}` } : null;
  const fills = proposals(snap).filter((p) => p.symbol === symbol && p.status === "FILLED" && p.fill_day)
    .map((p) => ({ day: p.fill_day, side: p.side, price: N(p.fill_price) }));
  const candles = candleChart(info, fills, entryRef);
  const chart = candles ? candles : closes.length > 1
    ? lineChart([{ name: symbol, color: cssVar("--accent"), area: true, points: closes }],
        { height: 200, fmt: (v) => inr0.format(v), label: `${symbol} closing prices`, ref: entryRef })
    : holding
      ? `<div class="empty">The price chart appears after the next daily run publishes a machine report.</div>`
      : `<div class="empty">Charts are published for the main account's holdings; this stock is held by another paper account, or no longer held.</div>`;
  const stat = (label, value, cls = "") => `<div><div class="label">${esc(label)}</div><div class="num ${cls}">${value}</div></div>`;
  const x = holding ? exitStanding(snap, holding.rank) : null;
  // the buy that opened this position: the filled BUY whose fill day is the position's entry day
  const opener = holding ? proposals(snap).find((p) => p.symbol === symbol && p.side === "BUY" && p.status === "FILLED"
    && p.fill_day === holding.entry) : null;
  const position = holding ? `<div class="section-h">Your position</div><div class="rows">
      <div class="row"><div class="grow">Quantity × average cost</div><div class="right num">${esc(holding.qty)} × ${rs2(holding.avg)}</div></div>
      <div class="row"><div class="grow">Bought</div><div class="right num">${esc(day(holding.entry))}${holding.entryPrice ? ` at ${rs2(holding.entryPrice)}` : ""}</div></div>
      ${opener ? `<div class="row wrap"><div class="grow">Why it was bought</div><div class="right detail">${esc(opener.reason)} (signal ${esc(dayShort(opener.signal_day))})</div></div>` : ""}
      ${holding.held !== null ? `<div class="row"><div class="grow">Held</div><div class="right num">${esc(holding.held)} days</div></div>` : ""}
      <div class="row"><div class="grow">P&L</div><div class="right num ${tone(holding.gain)}">${rsSigned(holding.gain)} (${pct(holding.gainPct)})</div></div>
      <div class="row"><div class="grow">Today</div><div class="right num ${tone(holding.dayGain)}">${rsSigned(holding.dayGain)}</div></div>
      <div class="row"><div class="grow">Weight</div><div class="right num">${pctPlain(holding.weight)}</div></div>
      ${holding.peak ? `<div class="row"><div class="grow">Highest close since buying</div><div class="right num">${rs2(holding.peak)}</div></div>` : ""}
      <div class="row"><div class="grow">Exit rule</div><div class="right">${x ? chip(x.text, x.kind) : "–"}</div></div>
    </div>` : "";
  const order = latest ? `<div class="section-h">Latest signal, ${esc(dayShort(latest.signal_day))}</div><div class="rows">
      <div class="row wrap"><div>${chip(latest.side, latest.side === "BUY" ? "good" : "bad")}</div>
        <div class="grow"><div class="title">${N(latest.quantity) ? esc(latest.quantity) + " × " : ""}${rs2(N(latest.reference_price))} ${statusChip(latest.status)}</div>
          <div class="detail">${esc(latest.reason)}${latest.status_reason && latest.status_reason !== "within every limit" ? ` · ${esc(latest.status_reason)}` : ""}</div></div>
        ${decisionControls(snap, latest)}</div></div>
      ${ui.decisionMessage ? `<div class="alert warn">${esc(ui.decisionMessage)}</div>` : ""}` : "";
  const history = props.filter((p) => p !== latest).slice(0, 6);
  const past = history.length ? `<div class="section-h">Earlier orders</div><div class="rows">${history.map((p) =>
      `<div class="row"><div>${chip(p.side, p.side === "BUY" ? "good" : "bad")}</div><div class="grow"><div class="detail">${esc(day(p.signal_day))} · ${esc(p.reason)}</div></div><div class="right">${statusChip(p.status)}</div></div>`).join("")}</div>` : "";
  return `<div class="sheet-backdrop" data-act="close-stock">
    <div class="sheet" role="dialog" aria-modal="true" aria-labelledby="sheet-title">
      <div class="sheet-head"><div><div class="sheet-title" id="sheet-title">${esc(symbol)}</div>
          <div class="muted" style="font-size:12.5px">${esc(holding?.sector || "")}${holding?.sector && ranked >= 0 ? " · " : ""}${ranked >= 0 ? `momentum rank ${ranked + 1} today` : ""}</div></div>
        <div class="right"><div class="num sheet-price">${rs2(last)}</div><div class="num ${tone(info?.move)}" style="font-size:13px">${info?.prev ? `${sign(info.close - info.prev)}${inr2.format(Math.abs(info.close - info.prev))} (${pct(info.move)})` : ""}</div></div>
        <button class="icon-btn" type="button" data-act="close-stock" aria-label="Close">✕</button></div>
      ${chart}
      <div class="stats">${stat("1 month", pct(ret(21), 1), tone(ret(21)))}${stat("3 months", pct(ret(63), 1), tone(ret(63)))}${stat("6 months", pct(ret(closes.length - 1), 1), tone(ret(closes.length - 1)))}
        ${stat("6-month high", hi ? inr2.format(hi) : "–")}${stat("6-month low", lo ? inr2.format(lo) : "–")}${stat("From high", hi && last ? pct(last / hi - 1, 1) : "–", hi && last < hi ? "down" : "")}</div>
      <div class="big-note">NSE daily prices, adjusted for splits and bonuses from the corporate-action records; volume as traded.</div>
      ${order}${position}${companyCard(info?.company)}${insiderCard(info?.insider)}${past}
    </div></div>`;
}

async function saveDecision(proposalId, action) {
  const snap = ui.snap, signalDay = snap?.summary?.signal_day;
  const p = proposals(snap).find((x) => x.proposal_id === proposalId);
  if (!p || p.signal_day !== signalDay || !isOpen(p)) return;
  if (Date.now() >= decisionDeadline(signalDay).getTime()) { ui.decisionMessage = "Too late: decisions for this signal closed at 09:15 on the fill day."; render(); return; }
  const gh = new GitHub(saved.get(KEYS.repo) || DEFAULT_REPO, saved.get(KEYS.token));
  const path = `data/decisions/${signalDay}.json`;
  ui.saving = proposalId; ui.confirm = null; ui.decisionMessage = null; render();
  try {
    for (let attempt = 0; ; attempt++) {
      const current = await gh.fileWithSha(path);
      const doc = current ? JSON.parse(current.text) : { version: DECISIONS_VERSION, decisions: {} };
      if (action === "undo") delete doc.decisions[proposalId];
      else doc.decisions[proposalId] = { action, decided_at: nowIstIso() };
      try {
        await gh.putFile(path, JSON.stringify(doc, null, 1) + "\n", current?.sha,
          `desk: ${action} ${proposalId}`);
        snap.decisions = doc;
        saved.set(KEYS.snapshot, JSON.stringify(snap));
        break;
      } catch (err) {   // someone else changed the file in between: read it again once
        if (attempt === 0 && err instanceof GitHubError && (err.status === 409 || err.status === 422)) continue;
        throw err;
      }
    }
  } catch (err) {
    ui.decisionMessage = err instanceof GitHubError && (err.status === 403 || err.status === 404)
      ? "The token can't save decisions. On GitHub, edit the token and set Contents to Read and write."
      : explain(err, "Saving the decision");
  } finally {
    ui.saving = null; render();
  }
}

function viewSetup(message = "") {
  const repo = saved.get(KEYS.repo) || DEFAULT_REPO;
  return `<form class="setup panel" id="setup-form" autocomplete="off">
    <h2><span>Connect to GitHub</span></h2>
    <div class="big-note">The Desk reads the paper account and research results from your private repository and can start the daily run. Your token stays on this device and is sent only to GitHub.</div>
    <ol>
      <li>On GitHub open Settings, Developer settings, Fine-grained tokens, Generate new token.</li>
      <li>Repository access: only <b>ai-investment-trading-engine</b>.</li>
      <li>Permissions: <b>Contents: Read and write</b> (to approve or reject orders) and <b>Actions: Read and write</b> (for the Run button). Read-only works for viewing.</li>
      <li>Copy the token and paste it below.</li>
    </ol>
    <div class="field"><label for="repo">Repository</label><input id="repo" name="repo" value="${esc(repo)}" spellcheck="false" autocapitalize="off"></div>
    <div class="field"><label for="token">Token</label><input id="token" name="token" type="password" placeholder="github_pat_..." spellcheck="false" autocapitalize="off" required>
      <div class="hint">Your existing token (Contents: Read and write) works for viewing and decisions. Add Actions: Read and write to it to use the Run button.</div></div>
    ${message ? `<div class="alert bad">${esc(message)}</div>` : ""}
    <div><button class="btn primary" type="submit" id="connect-btn">Connect</button></div>
  </form>`;
}

/* ---------- shell ---------- */
/* ---------- desk-app-v16: Overview charts, Strategies, Risk ---------- */

/* Every paper account as one record: the main account from the summary, the others from their own summaries
   (data/paper/<name>/summary.json on the state branch) joined with the machines' forward-test readings. */
function accounts(snap) {
  const st = latestStatus(snap) || {};
  const tests = Object.fromEntries((st.forward_tests || []).map((t) => [t.name, t]));
  const one = (key, label, s, t) => {
    if (!s) return null;
    const curve = (s.equity_curve || []).map(([d, e]) => [d, Number(e)]);
    const v = t?.versus?.["NIFTY 500"];
    return { key, label, strategy_id: s.strategy_id, equity: N(s.equity), initial: N(s.initial_capital),
      ret: N(s.return_since_start), drawdown: N(s.drawdown), worst: t ? N(t.worst_fall) : null,
      excess: v ? N(v.excess_return) : null, indexRet: v ? N(v.index_return) : null,
      sessions: v?.sessions ?? curve.length, halted: !!s.halted, halt_reason: s.halt_reason || "",
      afterTax: t?.after_tax ? { ret: N(t.after_tax.strategy_return), index: N(t.after_tax.index_return),
                                 tax: N(t.after_tax.tax) } : null,
      holdings: (s.positions || []).length, cash: N(s.cash), curve, positions: s.positions || [],
      sectors: s.sector_exposure || {}, limits: s.risk_limits || null, signal_day: s.signal_day };
  };
  const card = st.scorecard;
  const main = one("main", "Baseline: momentum 12-1", snap.summary, card ? { worst_fall: -N(card.strategy_max_drawdown),
    after_tax: card.after_tax && card.after_tax.index_return !== "None" ? card.after_tax : null,
    versus: { "NIFTY 500": { excess_return: card.excess_return, index_return: card.index_return, sessions: card.sessions } } } : null);
  const others = Object.entries(snap.forward || {}).map(([k, s]) => one(k, tests[k]?.label || k.toUpperCase(), s, tests[k]));
  return [main, ...others].filter(Boolean);
}

function sparkline(curve, { width = 160, height = 40 } = {}) {
  if (curve.length < 2) return `<div class="spark-empty">building</div>`;
  const vals = curve.map((p) => p[1]), lo = Math.min(...vals), hi = Math.max(...vals), span = hi - lo || 1;
  const x = (i) => (i / (curve.length - 1)) * (width - 4) + 2, y = (v) => height - 3 - ((v - lo) / span) * (height - 6);
  const path = vals.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  const up = vals[vals.length - 1] >= vals[0];
  const base = y(vals[0]).toFixed(1);
  return `<svg class="spark ${up ? "up" : "down"}" viewBox="0 0 ${width} ${height}" aria-hidden="true">
    <line x1="2" x2="${width - 2}" y1="${base}" y2="${base}" class="spark-base"/>
    <path d="${path}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>
    <circle cx="${x(vals.length - 1).toFixed(1)}" cy="${y(vals[vals.length - 1]).toFixed(1)}" r="2.6" fill="currentColor"/></svg>`;
}

/* Daily change of the account in rupees, one bar a session, the last 30 sessions. */
function dailyPnlChart(curve) {
  const days = curve.slice(-31);
  if (days.length < 2) return `<div class="empty">Bars appear after the account's second session.</div>`;
  const moves = days.slice(1).map(([d, e], i) => [d, e - days[i][1]]);
  const W = 640, H = 180, L = 56, R = 10, T = 10, B = 24;
  const m = Math.max(...moves.map(([, v]) => Math.abs(v)), 1);
  const y = (v) => T + (1 - (v + m) / (2 * m)) * (H - T - B), zero = y(0);
  const bw = (W - L - R) / moves.length;
  const bars = moves.map(([d, v], i) => {
    const top = Math.min(y(v), zero), h = Math.max(Math.abs(y(v) - zero), 1);
    return `<rect class="${v >= 0 ? "b-up" : "b-down"}" x="${(L + i * bw + bw * 0.15).toFixed(1)}" y="${top.toFixed(1)}" width="${(bw * 0.7).toFixed(1)}" height="${h.toFixed(1)}"><title>${esc(dayShort(d))}: ${esc(rsSigned(v))}</title></rect>`;
  }).join("");
  const ticks = [m, 0, -m].map((v) => `<line class="grid-line" x1="${L}" x2="${W - R}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}"/><text x="${L - 6}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end">${esc(v ? rsSigned(v) : "0")}</text>`).join("");
  const xl = `<text x="${L}" y="${H - 6}">${esc(dayShort(moves[0][0]))}</text><text x="${W - R}" y="${H - 6}" text-anchor="end">${esc(dayShort(moves[moves.length - 1][0]))}</text>`;
  const ups = moves.filter(([, v]) => v > 0).length;
  return `<svg class="chart pnl" viewBox="0 0 ${W} ${H}" role="img" aria-label="Daily change in rupees, last ${moves.length} sessions">${ticks}${bars}${xl}</svg>
    <div class="big-note" style="margin-top:6px">${ups} of ${moves.length} sessions up · best ${esc(rsSigned(Math.max(...moves.map(([, v]) => v))))} · worst ${esc(rsSigned(Math.min(...moves.map(([, v]) => v))))}</div>`;
}

/* Share of the account per sector, against the account's own sector cap; an unknown sector is shown, never hidden. */
function allocationPanel(s) {
  const entries = Object.entries(s.sector_exposure || {}).map(([k, v]) => [k, N(v)]).filter(([, v]) => v > 0);
  if (!entries.length) return panel("Allocation", `<div class="empty">No holdings yet.</div>`);
  const cap = N(s.risk_limits?.max_sector_weight);
  const known = entries.filter(([k]) => k !== "unknown").sort((a, b) => b[1] - a[1]);
  const unknown = entries.find(([k]) => k === "unknown");
  const cash = N(s.cash) / N(s.equity);
  const row = ([name, v], cls = "") => `<div class="alloc-row"><div class="alloc-name">${esc(name)}</div>
      <div class="alloc-bar ${cls}"><span style="width:${Math.min(100, v * 100 / Math.max(cap || 0.25, known[0]?.[1] || 0, unknown?.[1] || 0, cash || 0))}%"></span>${cap ? `<i style="left:${Math.min(100, cap * 100 / Math.max(cap, known[0]?.[1] || 0, unknown?.[1] || 0, cash || 0))}%" title="sector cap"></i>` : ""}</div>
      <div class="alloc-val num">${pctPlain(v)}</div></div>`;
  const unknownCapped = s.risk_limits?.cap_unknown_sector === true;   // paper-risk-v6: one group under the cap
  const over = [...known, ...(unknownCapped && unknown ? [["Sector not known", unknown[1]]] : [])].filter(([, v]) => cap && v > cap);
  return panel("Allocation by sector", `<div class="alloc">${known.map((e) => row(e, cap && e[1] > cap ? "over" : "")).join("")}
      ${unknown ? row(["Sector not known", unknown[1]], unknownCapped && cap && unknown[1] > cap ? "over" : "unknown") : ""}${isNum(cash) ? row(["Cash", cash], "cash") : ""}</div>
    <div class="big-note" style="margin-top:8px">${cap ? `The line is the sector cap, ${pctPlain(cap, 0)} of the account; it applies to new buys. ` : ""}${unknown ? (unknownCapped ? `${pctPlain(unknown[1], 0)} is in stocks whose sector the engine does not know; they count together as one sector under the same cap.` : `${pctPlain(unknown[1], 0)} is in stocks whose sector the engine does not know, so the cap could not judge them.`) : ""}</div>
    ${over.length ? `<div class="alert warn" style="margin-top:8px"><div><b>Over the cap: ${esc(over.map(([k, v]) => `${k} ${pctPlain(v)}`).join(", "))}.</b> Most likely stocks bought before their sector was known, or grown since. No new buys go into it until it is back under ${pctPlain(cap, 0)}; nothing is sold to force it down (decided 26 Dec 2026).</div></div>` : ""}`,
    `${known.length} sectors`);
}

/* The Overview's one-line view of every account; the Strategies tab has the detail. */
function strategyStrip(snap) {
  const list = accounts(snap);
  if (list.length < 2) return "";
  return panel("Strategies", `<div class="strip">${list.map((a) => `<button class="strip-card" type="button" data-act="tab" data-key="strategies">
      <div class="strip-head"><span class="strip-name">${esc(a.key === "main" ? "Main" : a.key.toUpperCase())}</span>${a.halted ? chip("Halted", "bad") : ""}</div>
      ${sparkline(a.curve, { width: 120, height: 32 })}
      <div class="strip-foot num"><span class="${tone(a.ret)}">${pct(a.ret, 1)}</span><span class="muted">vs index <span class="${tone(a.excess)}">${pct(a.excess, 1)}</span></span></div>
      ${a.afterTax ? `<div class="strip-tax num">after tax <span class="${tone(a.afterTax.ret)}">${pct(a.afterTax.ret, 1)}</span></div>` : ""}
    </button>`).join("")}</div>`, `${list.length} paper accounts`);
}

function viewStrategies(snap) {
  const list = accounts(snap), st = latestStatus(snap) || {};
  if (!list.length) return panel("Strategies", `<div class="empty">No account data yet.</div>`);
  const closes = snap.closes || {};
  const cards = list.map((a) => {
    const lim = a.limits || {};
    const status = a.halted ? chip("Halted", "bad") : chip("Paper", "warn");
    const reading = a.sessions >= 250 ? chip("Verdict due", "good") : chip(`${a.sessions} of 250 sessions`, "plain");
    const top = a.positions.slice().sort((x, y) => N(y.value) - N(x.value)).slice(0, 5);
    // rebased account and index lines for the detail chart
    const common = a.curve.filter(([d]) => closes[d]);
    const base = common[0];
    const series = base ? [
      { name: "Account", color: cssVar("--accent"), area: true, points: common.map(([d, e]) => [d, (e / base[1]) * 100]) },
      { name: "NIFTY 500", color: cssVar("--brand"), points: common.map(([d]) => [d, (closes[d] / closes[base[0]]) * 100]) }] : [];
    return `<article class="scard${a.halted ? " halted" : ""}">
      <header class="scard-head"><div><div class="scard-name">${esc(a.label)}</div><div class="detail">${esc(a.strategy_id)}</div></div>${status}</header>
      <div class="scard-body">
        <div class="scard-nums">
          <div><div class="label">Value</div><div class="num big">${rs(a.equity)}</div></div>
          <div><div class="label">Since start</div><div class="num big ${tone(a.ret)}">${pct(a.ret)}</div></div>
          <div><div class="label">vs NIFTY 500</div><div class="num big ${tone(a.excess)}">${pct(a.excess)}</div></div>
          <div><div class="label">Worst fall</div><div class="num big">${a.worst !== null ? pctPlain(Math.abs(a.worst)) : "–"}</div></div>
        </div>
        <div class="scard-tax">${a.afterTax
          ? `<span class="label">After tax, if sold today</span><span class="num ${tone(a.afterTax.ret)}">${pct(a.afterTax.ret)}</span><span class="muted">NIFTY 500 after tax <span class="num ${tone(a.afterTax.index)}">${pct(a.afterTax.index)}</span> · lead <span class="num ${tone(a.afterTax.ret - a.afterTax.index)}">${pct(a.afterTax.ret - a.afterTax.index)}</span> · tax <span class="num">${rs(a.afterTax.tax)}</span></span>`
          : `<span class="muted">After-tax reading appears after the next evening run.</span>`}</div>
        ${sparkline(a.curve, { width: 300, height: 56 })}
      </div>
      <div class="scard-meta">${reading}<span class="muted">${a.holdings} holdings · cash ${pctPlain(a.cash / a.equity, 0)} ${a.limits ? ` · ${lim.drawdown_halt ? `halts at a ${pctPlain(N(lim.drawdown_halt), 0)} fall` : "no drawdown halt"}` : ""}</span></div>
      <details class="scard-more"><summary>Chart and holdings</summary>
        ${series.length ? lineChart(series, { height: 180, fmt: (v) => pct((v - 100) / 100, 1) }) : ""}
        <div class="rows">${top.map((p) => `<div class="row"><div class="grow"><div class="title">${symBtn(p.symbol)}</div><div class="detail">${esc(p.sector || "sector not known")} · since ${esc(dayShort(p.entry_day))}</div></div>
          <div class="right num">${rs(N(p.value))}<div class="detail ${tone(N(p.gain))}">${rsSigned(N(p.gain))}</div></div></div>`).join("") || `<div class="empty">No holdings.</div>`}</div>
        ${a.positions.length > 5 ? `<div class="big-note">Largest 5 of ${a.positions.length}.</div>` : ""}
      </details>
    </article>`;
  }).join("");
  const ml = st.ml;
  const mlCard = ml && !(snap.forward || {}).h50 ? `<article class="scard pending"><header class="scard-head"><div><div class="scard-name">Machine-learning ranking (H55)</div>
      <div class="detail">gradient-boosted ranking, rebalanced every 21 sessions</div></div>${chip("Opens soon", "plain")}</header>
      <div class="big-note">First trading date ${esc(day(ml.next))}${ml.approximate ? " (approximate: NSE's holiday calendar could not be read)" : ""}. ${ml.capable ? "A machine with full history is ready." : esc(ml.why)}</div></article>` : "";
  return `<div class="big-note" style="margin:0 2px 12px">Every account is paper money, each running one registered strategy. A strategy is judged only after 250 sessions, against the NIFTY 500 and the equal-weight index; earlier leads are mostly noise.</div>
    <div class="scards">${cards}${mlCard}</div>${allocatorRows(st.allocator) ? panel("Allocator (information)", allocatorRows(st.allocator)) : ""}`;
}

/* How much of a limit is used: green under 70%, amber under 100%, red at or over. A count limit such as positions
   is full in normal running, so `fullIsNormal` keeps it green up to the limit and red only past it. */
function meter(label, used, limit, show, note = "", fullIsNormal = false) {
  if (!isNum(used) || !isNum(limit) || limit <= 0) return "";
  const share = used / limit;
  const state = fullIsNormal ? (share > 1 ? "bad" : "good") : share >= 1 ? "bad" : share >= 0.7 ? "warn" : "good";
  return `<div class="meter ${state}"><div class="meter-top"><span>${esc(label)}</span><span class="num">${show(used)} <span class="muted">of ${show(limit)}</span></span></div>
    <div class="meter-bar"><span style="width:${Math.min(100, share * 100)}%"></span></div>${note ? `<div class="detail">${note}</div>` : ""}</div>`;
}

function viewRisk(snap) {
  const st = latestStatus(snap) || {}, list = accounts(snap);
  const usage = list.map((a) => {
    const lim = a.limits || {}, weights = a.positions.map((p) => N(p.value) / a.equity);
    const sectors = Object.entries(a.sectors).filter(([k]) => k !== "unknown").map(([, v]) => N(v));
    const unknown = N(a.sectors.unknown) || 0;
    if (a.limits?.cap_unknown_sector === true && unknown) sectors.push(unknown);   // counted as one sector (paper-risk-v6)
    if (!a.limits) return `<div class="risk-acct"><div class="risk-acct-head"><b>${esc(a.label)}</b>${a.halted ? chip("Halted", "bad") : ""}</div>
      <div class="detail">This account's limits appear after its next evening run. Fall from peak now: ${pctPlain(a.drawdown || 0)} · ${a.holdings} holdings.</div></div>`;
    return `<div class="risk-acct"><div class="risk-acct-head"><b>${esc(a.label)}</b>${a.halted ? chip("Halted", "bad") : ""}</div>
      ${lim.drawdown_halt ? meter("Fall from peak", a.drawdown || 0, N(lim.drawdown_halt), (v) => pctPlain(v), "New buys stop at the limit until you resume.") : `<div class="detail">No drawdown halt on this account (a forward test runs through its falls).</div>`}
      ${meter("Positions", a.holdings, N(lim.max_positions), (v) => String(Math.round(v)), "", true)}
      ${meter("Largest holding", Math.max(0, ...weights), N(lim.max_weight), (v) => pctPlain(v), "The cap applies when buying; a winner can grow past it.")}
      ${meter("Largest sector", Math.max(0, ...sectors), N(lim.max_sector_weight), (v) => pctPlain(v), [Math.max(0, ...sectors) > N(lim.max_sector_weight) ? "Over the cap: no new buys in that sector until it is back under; nothing is sold to force it." : "", unknown ? (lim.cap_unknown_sector === true ? `${pctPlain(unknown, 0)} of the account is in stocks with no known sector, counted together as one sector.` : `${pctPlain(unknown, 0)} of the account is in stocks with no known sector, outside this check.`) : ""].filter(Boolean).join(" "))}
      </div>`;
  }).join("");
  const r = st.risk;
  const varRows = r ? ["95", "99"].filter((k) => r.var?.[k]).map((k) => `<div class="row"><div class="grow"><div class="title">${k}% one-day loss limit (VaR)</div>
      <div class="detail">On ${k === "95" ? "1 day in 20" : "1 day in 100"} the account lost more than this; the average loss beyond it was ${rs(r.var[k].cvar_rupees)}.</div></div>
      <div class="right num down">${rs(r.var[k].var_rupees)}<div class="detail">${pctPlain(r.var[k].var)}</div></div></div>`).join("") : "";
  const stress = r ? (r.stress || []).map((x) => `<div class="row"><div class="grow"><div class="title">${esc(x.name)}</div>
      <div class="detail">Today's holdings through ${esc(day(x.start))} to ${esc(day(x.end))}; NIFTY 500 ${pct(x.index, 1)}${x.substituted > 0.2 ? ` · ${pctPlain(x.substituted, 0)} of the holdings had no prices then and moved with the index` : ""}</div></div>
      <div class="right num down">${pct(x.portfolio, 1)}<div class="detail">${rs(x.rupees)}</div></div></div>`).join("") : "";
  const drill = st.live_drill, ready = st.readiness;
  const safety = `<div class="rows">
    <div class="row"><div class="grow"><div class="title">Live trading</div><div class="detail">Orders to a broker are switched off in code; every account is paper.</div></div><div class="right">${chip("Off", "plain")}</div></div>
    <div class="row"><div class="grow"><div class="title">Failure drill</div><div class="detail">${drill ? `${esc(drill.scenarios)} broker-failure scenarios, run ${esc(dayShort(drill.ran_on))}` : "not run yet"}</div></div><div class="right">${drill ? chip(drill.passed ? "Passed" : "Failed", drill.passed ? "good" : "bad") : chip("–", "plain")}</div></div>
    <div class="row"><div class="grow"><div class="title">Live readiness</div><div class="detail">${ready ? `${ready.checks.filter((c) => c.passed).length} of ${ready.checks.length} checks pass` : "–"}</div></div><div class="right">${ready ? chip(ready.verdict === "LIVE_BLOCKED" ? "Blocked" : ready.verdict, ready.verdict === "LIVE_BLOCKED" ? "warn" : "good") : ""}</div></div>
    <div class="row"><div class="grow"><div class="title">Surveillance lists</div><div class="detail">Stocks on NSE's ASM/GSM lists are never bought; a holding moved to GSM is sold.</div></div><div class="right num">${Object.entries(snap.summary.surveillance?.counts || {}).map(([k, v]) => `${esc(k.replace("_", " "))} ${esc(v)}`).join("<br>") || "–"}</div></div>
  </div>`;
  return `${combinedPanel(snap)}<div class="grid">${panel("Limits in use", usage || `<div class="empty">No account data yet.</div>`, "per account")}
      <div>${panel("Safety controls", safety)}${r ? panel("If the market moves against you", `<div class="rows">${varRows}${stress}</div>
        <div class="big-note" style="margin-top:8px">From the main account's holdings on ${esc(day(r.as_of))} over the last ${esc(r.sessions)} sessions. Past falls, not forecasts.</div>`) : ""}</div></div>`;
}

/* ---------- desk-app-v20: tax, coming up, all accounts together, the week ---------- */

function taxPanel(snap) {
  const t = (latestStatus(snap) || {}).tax;
  if (!t || t.error) return panel("Tax", `<div class="empty">${t?.error ? esc(t.error) : "Appears after the next evening run."}</div>`);
  const soon = t.holdings.filter((h) => h.term === "SHORT" && h.days_to_long_term <= 60 && N(h.gain) > 0);
  const rows = t.holdings.map((h) => `<tr><td class="text">${symBtn(h.symbol)}</td>
      <td class="text">${h.term === "LONG" ? chip("Long term", "good") : `${chip("Short term", "plain")} <span class="muted">${h.days_to_long_term} days</span>`}</td>
      <td class="num ${tone(N(h.gain))}">${rsSigned(N(h.gain))}</td><td class="num">${rs(N(h.tax_if_sold_today))}</td>
      <td class="num">${N(h.saving_if_held_to_long_term) > 0 ? rs(N(h.saving_if_held_to_long_term)) : "–"}</td></tr>`).join("");
  return panel(`Tax, ${t.financial_year}`, `<div class="tax-sum">
      <div><div class="label">Short-term gains</div><div class="num big ${tone(N(t.short_term_gain))}">${rsSigned(N(t.short_term_gain))}</div></div>
      <div><div class="label">Long-term gains</div><div class="num big ${tone(N(t.long_term_gain))}">${rsSigned(N(t.long_term_gain))}</div></div>
      <div><div class="label">Tax on them, as filed</div><div class="num big">${rs(N(t.estimated_tax))}</div></div>
      <div><div class="label">Losses carried in</div><div class="num big">${rs(N(t.losses_carried_in))}</div></div></div>
    ${soon.length ? `<div class="alert info" style="margin-top:10px"><b>Turning long term within 60 days:</b> ${soon.map((h) => `${esc(h.symbol)} (${esc(dayShort(h.long_term_from))}, saves ${rs(N(h.saving_if_held_to_long_term))} if held)`).join(", ")}.</div>` : ""}
    <details class="tax-more"><summary>Each holding: tax if sold today</summary>
      <div class="tablewrap"><table><thead><tr><th class="text">Stock</th><th class="text">Held</th><th>Gain</th><th>Tax if sold today</th><th>Saved by waiting</th></tr></thead><tbody>${rows}</tbody></table></div>
    </details>
    <div class="big-note" style="margin-top:8px">${t.sales} sale${t.sales === 1 ? "" : "s"} this year. Short term ${pctPlain(N(t.rates.short), 1)}, long term ${pctPlain(N(t.rates.long), 1)} above ${rs(N(t.exemption))} a year, plus ${pctPlain(N(t.rates.cess), 0)} cess; STT is not deductible. Per holding the tax is before set-off and the exemption, so it is an upper figure. Paper account, not tax advice.</div>`);
}

function eventsPanel(snap) {
  const ev = (latestStatus(snap) || {}).events;
  if (!Array.isArray(ev)) return "";
  const names = (accts) => accts.map((a) => (a === "main" ? "Main" : a.toUpperCase())).join(", ");
  return panel("Coming up for your holdings", ev.length ? `<div class="rows">${ev.slice(0, 8).map((e) => `<div class="row">
      <div class="when num">${esc(dayShort(e.day))}</div><div class="grow"><div class="title">${symBtn(e.symbol)} <span class="muted">${esc(e.purpose)}</span></div>
      <div class="detail">${esc(e.company)} · held by ${esc(names(e.accounts))}</div></div></div>`).join("")}</div>
      ${ev.length > 8 ? `<div class="big-note">and ${ev.length - 8} more.</div>` : ""}`
    : `<div class="empty">No board meeting scheduled in the next 45 days for any holding.</div>`, "next 45 days");
}

function combinedPanel(snap) {
  const c = (latestStatus(snap) || {}).combined;
  if (!c || c.error) return "";
  const stockRows = c.stocks.map((x) => `<div class="alloc-row"><div class="alloc-name">${esc(x.symbol)}</div>
      <div class="alloc-bar${x.accounts.length >= 3 ? " shared" : ""}"><span style="width:${Math.min(100, N(x.share) * 100 / Math.max(N(c.stocks[0].share), 0.0001))}%"></span></div>
      <div class="alloc-val num">${pctPlain(N(x.share))} <span class="muted">×${x.accounts.length}</span></div></div>`).join("");
  const sectorRows = c.sectors.slice(0, 6).map((x) => `<div class="alloc-row"><div class="alloc-name">${esc(x.sector === "unknown" ? "Sector not known" : x.sector)}</div>
      <div class="alloc-bar${x.sector === "unknown" ? " unknown" : ""}"><span style="width:${Math.min(100, N(x.share) * 100 / Math.max(N(c.sectors[0].share), 0.0001))}%"></span></div>
      <div class="alloc-val num">${pctPlain(N(x.share))}</div></div>`).join("");
  return panel("All accounts together", `<div class="grid">
      <div><div class="section-h">Largest stocks <span class="aside">×accounts</span></div><div class="alloc">${stockRows}</div></div>
      <div><div class="section-h">Sectors</div><div class="alloc">${sectorRows}</div></div></div>
    <div class="big-note" style="margin-top:8px">${esc(c.accounts)} paper accounts, ${rs(N(c.total))} together. ${c.shared} stocks are held by three or more accounts: if several strategies ever run real money, their positions add up, and one limit across them will be needed.</div>`);
}

function weekRows(w) {
  const label = (n) => (n === "main" ? "Main" : n.toUpperCase());
  return w.accounts.map((a) => {
    const r = N(a.return), i = N(a.index_return);
    return `<tr><td class="text">${esc(label(a.name))}</td><td class="num ${tone(r)}">${pct(r)}</td>
      <td class="num ${tone(i === null ? null : r - i)}">${i === null ? "–" : pct(r - i)}</td>
      <td class="num">${esc(a.buys)} / ${esc(a.sells)}</td><td class="num">${rs(N(a.costs))}</td>
      <td class="num ${tone(N(a.realised))}">${N(a.realised) ? rsSigned(N(a.realised)) : "–"}</td></tr>`;
  }).join("");
}
const WEEK_HEAD = `<thead><tr><th class="text">Account</th><th>Week</th><th>vs NIFTY 500</th><th>Buys / sells</th><th>Costs</th><th>Realised</th></tr></thead>`;

function weekPanel(snap) {
  const w = (latestStatus(snap) || {}).weekly;
  if (!w || w.error) return "";
  return panel(`This week, ${dayShort(w.from)} to ${dayShort(w.to)}`, `<div class="tablewrap"><table>${WEEK_HEAD}<tbody>${weekRows(w)}</tbody></table></div>
    <div class="inline" style="justify-content:space-between;margin-top:8px"><span class="big-note">Before tax; the last ${esc(w.sessions)} sessions.</span>
      <button type="button" class="btn small" data-act="report">Weekly report</button></div>`);
}

/* ---------- desk-app-v21: the hand-traded FYERS account (scripts/real_account.py) ---------- */

function realOf(snap) {
  const r = (latestStatus(snap) || {}).real;
  return r && !r.error ? r : null;
}

function realOrderRow(o) {
  return `<div class="row wrap"><div>${chip(o.side, o.side === "BUY" ? "good" : "bad")}</div>
    <div class="grow"><div class="title">${symBtn(o.symbol)}</div><div class="detail">${esc(o.reason)}</div></div>
    <div class="right num">${esc(o.quantity)} × limit ${rs2(N(o.limit))}<div class="detail">about ${rs(N(o.quantity) * N(o.limit))} · close ${rs2(N(o.last_close))}</div></div></div>`;
}

/* On Overview, only when there is something to place. */
function realStrip(snap) {
  const r = realOf(snap), orders = r?.plan?.orders || [];
  if (!orders.length) return "";
  return `<div class="alert info real-strip"><div><b>Place in FYERS next session:</b> ${orders.map((o) => `${esc(o.side)} ${esc(o.quantity)} ${esc(o.symbol)} at ${rs2(N(o.limit))}`).join(", ")}.</div>
    <button type="button" class="btn small" data-act="tab" data-key="orders">Details</button></div>`;
}

const REAL_SOURCE = { core: "no strategy: the core mix (60% NIFTY 500 index fund, 20% gold, 20% government bonds)", main: "the main paper account (the baseline)", h29a: "Swing pullback (H30)", h31a: "Confluence (H32)",
  h50: "Machine-learning ranking (H55)", h57: "Small-cap momentum (H66)" };

function realSource(plan) {
  if (!plan) return "";
  const src = plan.source || "main", notes = plan.notes || [];
  return `<div class="big-note">Follows <b>${esc(REAL_SOURCE[src] || src)}</b>. Reviewed at each month's last session: after 60 sessions, the supported account furthest ahead of the NIFTY 500, its equal-weight version and a momentum index fund you could buy instead is followed; a change needs a 2-point lead over the current one. Until one qualifies, it follows the main account. Your stop: a followed strategy that trails the NIFTY 500 by 10 points over its last 250 sessions is dropped for good, and the money goes to the core mix (60% NIFTY 500 index fund, 20% gold, 20% government bonds).</div>
    ${notes.length ? `<div class="alert info">${notes.map(esc).join("<br>")}</div>` : ""}`;
}

function realPanel(snap) {
  const r = realOf(snap);
  if (!r) return "";
  const plan = r.plan, book = r.book, sync = r.sync;
  const orders = plan?.orders || [], skipped = plan?.skipped || [];
  const toPlace = plan ? `<div class="section-h">To place after the ${esc(dayShort(plan.for_session_after))} signal <span class="aside">limit orders, delivery (CNC)</span></div>
    ${orders.length ? `<div class="rows">${orders.map(realOrderRow).join("")}</div>`
      : `<div class="empty">Nothing to place next session.</div>`}
    ${skipped.length ? `<details class="tax-more"><summary>${skipped.length} strategy buy${skipped.length === 1 ? "" : "s"} not followed</summary><div class="rows">
      ${skipped.map((x) => `<div class="row"><div class="grow"><div class="title">${symBtn(x.symbol)}</div><div class="detail">${esc(x.why)}</div></div></div>`).join("")}</div></details>` : ""}` : "";
  const notes = sync?.notes || [];
  const holdings = book?.holdings || [];
  const books = book ? `<div class="section-h" style="margin-top:14px">Books, matched to FYERS <span class="aside">${book.last_sync ? `synced ${esc(new Date(book.last_sync).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }))}` : "not synced yet"}</span></div>
    ${notes.length ? `<div class="alert warn"><b>FYERS and the books differ:</b> ${notes.map(esc).join("; ")}. Nothing was adopted; check the FYERS app.</div>` : ""}
    <div class="tax-sum">
      <div><div class="label">Cash</div><div class="num big">${rs2(N(book.cash))}</div></div>
      <div><div class="label">Holdings, at cost</div><div class="num big">${rs2(holdings.reduce((a, h) => a + N(h.cost), 0))}</div></div>
      <div><div class="label">Charges paid</div><div class="num big">${rs2(N(book.charges))}</div></div>
      <div><div class="label">Realised</div><div class="num big ${tone(N(book.realised))}">${N(book.realised) ? rsSigned(N(book.realised)) : "–"}</div></div></div>
    ${holdings.length ? `<div class="tablewrap" style="margin-top:8px"><table><thead><tr><th class="text">Stock</th><th>Qty</th><th>Cost</th><th class="text">Since</th></tr></thead><tbody>
      ${holdings.map((h) => `<tr><td class="text">${symBtn(h.symbol)}</td><td class="num">${esc(h.quantity)}</td><td class="num">${rs2(N(h.cost))}</td><td class="text">${esc(dayShort(h.since))}</td></tr>`).join("")}</tbody></table></div>` : ""}` : "";
  return panel("Your FYERS account", `${realSource(plan)}${toPlace}${books}
    <div class="big-note" style="margin-top:10px">Execution test with ${rs(N(plan?.capital ?? book?.capital))}: it checks placing orders, real fills, charges and the books. It holds 1 to 4 stocks, not the strategy's 20, so its returns say nothing about the strategy. The engine never sends an order; you place them in the FYERS app. Charges are by rule until contract notes are read.</div>`, "execution test");
}

/* A printable page for the week (print it, or Save as PDF from the browser's print dialog). */
function reportSheet(snap) {
  const st = latestStatus(snap) || {}, w = st.weekly, s = snap.summary, card = st.scorecard;
  if (!w || w.error) return "";
  const at = card?.after_tax && card.after_tax.index_return !== "None" ? card.after_tax : null;
  const fills = proposals(snap).filter((p) => p.status === "FILLED" && p.fill_day > w.from && p.fill_day <= w.to);
  const t = st.tax;
  return `<div class="sheet-backdrop report-backdrop" data-act="close-report"><div class="sheet report" role="dialog" aria-modal="true" aria-label="Weekly report">
    <div class="sheet-head"><div><div class="sheet-title">Weekly report, ${esc(day(w.from))} to ${esc(day(w.to))}</div>
      <div class="detail muted">AIFE paper accounts · paper money, no real orders · generated ${esc(new Date().toLocaleString("en-IN"))}</div></div>
      <div class="inline no-print"><button type="button" class="btn small primary" data-act="print">Print or save as PDF</button>
      <button type="button" class="btn small" data-act="close-report" aria-label="Close">✕</button></div></div>
    <h3>Main account (the baseline)</h3>
    <div class="tax-sum">
      <div><div class="label">Value</div><div class="num big">${rs(N(s.equity))}</div></div>
      <div><div class="label">Since start, before tax</div><div class="num big ${tone(N(s.return_since_start))}">${pct(N(s.return_since_start))}</div></div>
      <div><div class="label">After tax, if sold</div><div class="num big ${tone(at ? N(at.strategy_return) : null)}">${at ? pct(N(at.strategy_return)) : "–"}</div></div>
      <div><div class="label">NIFTY 500 after tax</div><div class="num big ${tone(at ? N(at.index_return) : null)}">${at ? pct(N(at.index_return)) : "–"}</div></div></div>
    <h3>Every account this week</h3><table>${WEEK_HEAD}<tbody>${weekRows(w)}</tbody></table>
    <h3>Trades this week (main account)</h3>
    ${fills.length ? `<table><thead><tr><th class="text">Day</th><th class="text">Side</th><th class="text">Stock</th><th>Qty</th><th>Price</th><th>Costs</th></tr></thead><tbody>
      ${fills.map((p) => `<tr><td class="text">${esc(dayShort(p.fill_day))}</td><td class="text">${esc(p.side)}</td><td class="text">${esc(p.symbol)}</td>
        <td class="num">${esc(p.quantity)}</td><td class="num">${rs2(N(p.fill_price))}</td><td class="num">${rs2(N(p.fill_costs))}</td></tr>`).join("")}</tbody></table>`
      : `<p class="muted">No trades.</p>`}
    ${t && !t.error ? `<h3>Tax, ${esc(t.financial_year)}</h3><p>Short-term gains ${esc(rsSigned(N(t.short_term_gain)))}, long-term ${esc(rsSigned(N(t.long_term_gain)))}, tax on them as filed ${esc(rs(N(t.estimated_tax)))}.</p>` : ""}
    <p class="big-note">Returns before tax unless marked. A strategy is judged only after 250 sessions; a week is noise.</p>
  </div></div>`;
}

const ICONS = {
  desk: '<path d="M3 3h8v8H3zM13 3h8v5h-8zM13 10h8v11h-8zM3 13h8v8H3z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>',
  strategies: '<path d="M3 17l5-5 4 3 8-8M15 7h5v5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
  risk: '<path d="M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6z M12 8v5M12 16.5h.01" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
  book: '<path d="M3 7h18v13H3zM8 7V4h8v3M3 12h18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>',
  orders: '<path d="M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
  research: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
  system: '<circle cx="12" cy="12" r="3.2" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1 7 17M17 7l2.1-2.1" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
};
const TABS = [["desk", "Overview"], ["strategies", "Strategies"], ["book", "Book"], ["orders", "Orders"], ["risk", "Risk"], ["research", "Research"], ["system", "System"]];
const VIEWS = { desk: viewDesk, strategies: viewStrategies, book: viewBook, orders: viewOrders, risk: viewRisk, research: viewResearch, system: viewSystem };
const $ = (id) => document.getElementById(id);

function render() {
  const connected = !!saved.get(KEYS.token);
  $("tabs").innerHTML = connected ? TABS.map(([k, label]) =>
    `<button class="tab" type="button" data-act="tab" data-key="${k}" ${ui.tab === k ? 'aria-current="page"' : ""}><svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[k]}</svg><span>${label}</span></button>`).join("") : "";
  $("refresh").hidden = !connected;
  const snap = ui.snap;
  $("rail-foot").textContent = snap ? `Data from ${new Date(snap.loadedAt).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" })}` : "";
  $("refresh").classList.toggle("spin", ui.loading);
  if (!connected) {
    $("view-title").textContent = "AIFE Desk";
    $("meta").textContent = "";
    $("banner").innerHTML = fyersBanner();
    $("view").innerHTML = viewSetup(ui.error || "");
    return;
  }
  $("view-title").textContent = TABS.find(([k]) => k === ui.tab)?.[1] || "Desk";
  $("meta").textContent = snap ? `Session ${dayShort(snap.summary.signal_day)} · updated ${ago(snap.loadedAt)}` : "";
  $("banner").innerHTML = fyersBanner() + (ui.error ? `<div class="alert ${snap ? "warn" : "bad"}">${esc(ui.error)}${snap ? ` Showing data from ${esc(new Date(snap.loadedAt).toLocaleString("en-IN"))}.` : ""}</div>` : "");
  $("view").innerHTML = snap ? VIEWS[ui.tab](snap) : `<div class="panel"><div class="empty">${ui.loading ? "Loading the account from GitHub…" : "Nothing loaded yet."}</div></div>`;
  const hadSheet = !!$("sheet").innerHTML;
  $("sheet").innerHTML = snap && ui.stock ? stockSheet(snap, ui.stock) : snap && ui.report ? reportSheet(snap) : "";
  document.body.classList.toggle("sheet-open", !!(snap && (ui.stock || ui.report)));
  if (!hadSheet && ui.stock) $("sheet").querySelector(".sheet [data-act=close-stock]")?.focus();
}
function openStock(symbol) { ui.stock = symbol; ui.confirm = null; ui.decisionMessage = null; render(); }
function closeStock() { ui.stock = null; ui.confirm = null; render(); }

async function refresh() {
  const token = saved.get(KEYS.token);
  if (!token || ui.loading) return;
  ui.loading = true; render();
  try {
    const snap = await loadSnapshot(new GitHub(saved.get(KEYS.repo) || DEFAULT_REPO, token));
    ui.snap = snap; ui.error = null;
    saved.set(KEYS.snapshot, JSON.stringify(snap));
  } catch (err) {
    ui.error = explain(err, "Loading the account");
  } finally {
    ui.loading = false; render();
  }
}

async function connect(form) {
  const repo = form.repo.value.trim().replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "");
  const token = form.token.value.trim();
  const btn = $("connect-btn");
  btn.disabled = true; btn.textContent = "Checking…";
  try {
    await new GitHub(repo, token).check();
    saved.set(KEYS.repo, repo); saved.set(KEYS.token, token); saved.del(KEYS.snapshot);
    ui.error = null; ui.snap = null; ui.tab = "desk";
    render(); await refresh();
  } catch (err) {
    ui.error = explain(err, "Connecting"); render();
  }
}

/* FYERS sends the browser here after a login with ?s=ok&auth_code=...; pass the code to the Mac. */
function fyersBanner() {
  return ui.fyers ? `<div class="alert ${ui.fyers.kind}"><div>${esc(ui.fyers.text)}</div></div>` : "";
}
async function handFyersLogin() {
  const query = new URLSearchParams(location.search);
  const code = query.get("auth_code");
  if (!code && !query.has("s")) return;
  history.replaceState(null, "", location.pathname);   // keep the code out of history and bookmarks
  if (!code || (query.has("s") && query.get("s") !== "ok")) {
    ui.fyers = { kind: "bad", text: `FYERS did not approve the login${query.get("message") ? ` (${query.get("message")})` : ""}. Tap the notification to try again.` };
    render(); return;
  }
  const token = saved.get(KEYS.token);
  if (!token) {
    ui.fyers = { kind: "bad", text: "FYERS approved the login, but this device isn't connected to GitHub, so it can't reach the Mac. Connect below, then log in again." };
    render(); return;
  }
  ui.fyers = { kind: "info", text: "Sending the FYERS login to the Mac…" }; render();
  const gh = new GitHub(saved.get(KEYS.repo) || DEFAULT_REPO, token);
  const doc = { version: FYERS_HANDOFF.version, auth_code: code, received_at: nowIstIso() };
  try {
    const current = await gh.fileWithSha(FYERS_HANDOFF.path);
    await gh.putFile(FYERS_HANDOFF.path, JSON.stringify(doc) + "\n", current?.sha, "desk: FYERS login approved");
    ui.fyers = { kind: "info", text: "Login sent. If the Mac's quote recorder is waiting, it finishes the login within a minute and starts recording. The Mac accepts it for 10 minutes." };
  } catch (err) {
    ui.fyers = { kind: "bad", text: err instanceof GitHubError && (err.status === 403 || err.status === 404)
      ? "The token can't save the login. On GitHub, edit the token and set Contents to Read and write, then log in again."
      : explain(err, "Sending the login") };
  }
  render();
}

document.addEventListener("click", (e) => {
  const t = e.target.closest("[data-act]");
  if (!t) return;
  const act = t.dataset.act, key = t.dataset.key;
  if (act === "close-stock") { if (e.target === t || t.tagName === "BUTTON") closeStock(); return; }
  if (act === "stock") { openStock(key); return; }
  if (act === "report") { ui.report = true; ui.stock = null; render(); return; }
  if (act === "close-report") { if (e.target === t || t.tagName === "BUTTON") { ui.report = false; render(); } return; }
  if (act === "print") { window.print(); return; }
  if (act === "decide") {
    const action = t.dataset.action;
    if (action === "ask-reject") { ui.confirm = key; render(); }
    else if (action === "cancel") { ui.confirm = null; render(); }
    else saveDecision(key, action);
    return;
  }
  if (act === "tab") { ui.tab = key; ui.stock = null; ui.decisionMessage = null; saved.set(KEYS.tab, key); render(); window.scrollTo(0, 0); }
  else if (act === "sort") { ui.sort = { key, dir: ui.sort.key === key ? -ui.sort.dir : (key === "symbol" ? 1 : -1) }; render(); }
  else if (act === "filter") { ui.orderFilter = key; render(); }
  else if (act === "hyp-filter") { ui.hypFilter = key || null; ui.hypAll = false; render(); }
  else if (act === "hyp-all") { ui.hypAll = true; render(); }
  else if (act === "change-token" || act === "signout") {
    saved.del(KEYS.token); saved.del(KEYS.snapshot);
    ui.snap = null; ui.error = null; render();
  }
});
document.addEventListener("submit", (e) => {
  if (e.target.id === "setup-form") { e.preventDefault(); connect(e.target); }
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && ui.report) { ui.report = false; render(); }
  else if (e.key === "Escape" && ui.stock) closeStock();
  else if ((e.key === "Enter" || e.key === " ") && e.target.matches?.(".hold[data-act=stock]")) { e.preventDefault(); openStock(e.target.dataset.key); }
});
$("refresh").addEventListener("click", refresh);
// while the app is open, keep the data fresh: an old copy made a running recorder look silent (2026-12-24)
setInterval(() => {
  if (document.visibilityState === "visible" && saved.get(KEYS.token) && !ui.loading
      && (!ui.snap || Date.now() - ui.snap.loadedAt > STALE_AFTER_MS)) refresh();
}, 60 * 1000);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && (!ui.snap || Date.now() - ui.snap.loadedAt > STALE_AFTER_MS)) refresh();
});
window.matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", render);

(function start() {
  try { ui.snap = JSON.parse(saved.get(KEYS.snapshot) || "null"); } catch { ui.snap = null; }
  if (!VIEWS[ui.tab]) ui.tab = "desk";
  render();
  handFyersLogin();
  refresh();
  if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1")) {
    navigator.serviceWorker.register("sw.js").catch(() => { /* the app works without offline caching */ });
  }
})();
