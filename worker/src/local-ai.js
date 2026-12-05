// Bot or Nah's own AI server: outbound-only relay.
//
// The Worker never calls out to the AI server. Jobs go into a D1 table
// (ai_jobs, on the existing DB1 binding). A small worker on the AI server
// long-polls POST /__ai/next over HTTPS with a shared secret, runs the job,
// and posts the answer to POST /__ai/done. The caller waits a short time for
// that answer and falls back to Workers AI if none arrives, so the site keeps
// working when the server is off.
//
// Off switches, fastest first:
//   1. stop the poller on the server   -> the next call goes straight to Workers AI
//   2. `wrangler secret delete AI_RELAY_KEY` -> relay disabled, routes return 404
//   3. `wrangler rollback <previous version id>`
//
// Safety layer (Kevin Nov 24: nothing of his may reach a customer from ANY model): relay answers pass through the AI gateway, which
// filters them. The Worker's own tiers (Workers AI, Anthropic) do not, so for /reverse and the Build Kit cloudRun() wraps the
// messages in the platform rules (surface botornah_tool) and runs the reply filter before the answer is stored or returned.

import { filterConfig, filterReply, unescapeAll } from "./reply-filter.js";
import { applyCustomerInstructions, promptShingles } from "./customer-instructions.js";

const DEFAULTS = {
  // How long a job may sit unclaimed before we give up and use Workers AI.
  ackMs: { fg: 2500, bg: 20000 },
  // Total wait for an answer once the server has claimed the job.
  totalMs: { reverse: 60000, kit: 240000, test: 120000, other: 90000 },
  // Poller counts as online if it polled within this window.
  aliveMs: 45000,
  // Long-poll hold for /__ai/next.
  holdMs: 25000,
};

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS ai_jobs (id TEXT PRIMARY KEY, kind TEXT NOT NULL, model TEXT NOT NULL, prio INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL, body TEXT NOT NULL, result TEXT, error TEXT, created INTEGER NOT NULL, taken INTEGER, finished INTEGER)",
  "CREATE INDEX IF NOT EXISTS ai_jobs_pick ON ai_jobs (status, prio, created)",
  "CREATE TABLE IF NOT EXISTS ai_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL, t INTEGER NOT NULL)",
];

let schemaReady = false;
async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch(SCHEMA.map((s) => db.prepare(s)));
  schemaReady = true;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowMs = () => Date.now();
const jid = () => "aj_" + [...crypto.getRandomValues(new Uint8Array(10))].map((b) => b.toString(16).padStart(2, "0")).join("");

function enabled(env, kind) {
  if (!env.AI_RELAY_KEY || !env.DB1 || env.LOCAL_AI !== "1") return false;
  const kinds = String(env.LOCAL_AI_KINDS || "reverse,kit").split(",").map((s) => s.trim());
  return kinds.includes(kind) || kinds.includes("*");
}

function num(v, d) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : d;
}

// Constant-time compare of the shared secret.
async function keyOk(req, env) {
  const got = req.headers.get("x-relay-key") || "";
  const want = env.AI_RELAY_KEY || "";
  if (!want || got.length !== want.length) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(got)),
    crypto.subtle.digest("SHA-256", enc.encode(want)),
  ]);
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

async function lastSeen(db) {
  const r = await db.prepare("SELECT t FROM ai_meta WHERE k = 'poller'").first().catch(() => null);
  return r ? Number(r.t) : 0;
}

// Shape the server's answer like a Workers AI chat result so every caller's
// existing parsing (response / choices[0].message.content) keeps working.
function asWorkersAiResult(text, usage) {
  return {
    response: text,
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: usage || {},
    __via: "local",
  };
}

// Drop-in for aiRun(env, model, body, lim). `o` = { kind, bg }.
export async function aiRoute(env, model, body, lim, o, viaWorkersAI) {
  const kind = (o && o.kind) || "other";
  const bg = !!(o && o.bg);
  if (!enabled(env, kind)) return cloudRun(env, model, body, lim, kind, viaWorkersAI);
  const db = env.DB1;
  const t0 = nowMs();
  let why = "";
  try {
    await ensureSchema(db);
    const seen = await lastSeen(db);
    if (t0 - seen > num(env.LOCAL_AI_ALIVE_MS, DEFAULTS.aliveMs)) {
      why = "offline";
    } else {
      const id = jid();
      const ackMs = bg ? num(env.LOCAL_AI_ACK_BG_MS, DEFAULTS.ackMs.bg) : num(env.LOCAL_AI_ACK_MS, DEFAULTS.ackMs.fg);
      const totalMs = num(env["LOCAL_AI_TOTAL_MS_" + kind.toUpperCase()], DEFAULTS.totalMs[kind] || DEFAULTS.totalMs.other);
      await db
        .prepare("INSERT INTO ai_jobs (id, kind, model, prio, status, body, created) VALUES (?, ?, ?, ?, 'new', ?, ?)")
        .bind(id, kind, model, bg ? 1 : 0, JSON.stringify(body), t0)
        .run();
      let claimed = false, lastBeatCheck = 0;
      for (;;) {
        const el = nowMs() - t0;
        await sleep(el < 3000 ? 150 : el < 20000 ? 400 : 800);
        const row = await db.prepare("SELECT status, result, error FROM ai_jobs WHERE id = ?").bind(id).first();
        const st = row && row.status;
        if (st === "done") {
          let out = null;
          try { out = JSON.parse(row.result); } catch {}
          const text = out && typeof out.text === "string" ? out.text : "";
          if (!text.trim()) { why = "empty"; break; }
          console.log("ai local", JSON.stringify({ kind, model, bg, ms: nowMs() - t0, out: text.length }));
          return asWorkersAiResult(text, out.usage);
        }
        if (st === "error") { why = "server error: " + String(row.error || "").slice(0, 120); break; }
        if (st === "taken") claimed = true;
        if (!claimed && nowMs() - t0 > ackMs) {
          // Only cancel if still unclaimed; if the server grabbed it this instant, keep waiting.
          const del = await db.prepare("DELETE FROM ai_jobs WHERE id = ? AND status = 'new'").bind(id).run();
          if (del.meta && del.meta.changes) { why = "not claimed in " + ackMs + "ms"; break; }
          claimed = true;
        }
        // Server went quiet mid-job (crash, sleep, network): stop waiting early.
        if (claimed && el > 15000 && nowMs() - lastBeatCheck > 5000 && ((lastBeatCheck = nowMs()), nowMs() - (await lastSeen(db)) > num(env.LOCAL_AI_SILENT_MS, 30000))) {
          await db.prepare("UPDATE ai_jobs SET status = 'abandoned', finished = ? WHERE id = ? AND status = 'taken'").bind(nowMs(), id).run();
          why = "server went silent";
          break;
        }
        if (claimed && nowMs() - t0 > ackMs + totalMs) {
          await db.prepare("UPDATE ai_jobs SET status = 'abandoned', finished = ? WHERE id = ? AND status = 'taken'").bind(nowMs(), id).run();
          why = "timeout " + (nowMs() - t0) + "ms";
          break;
        }
      }
    }
  } catch (e) {
    why = "relay failed: " + String(e).slice(0, 160);
  }
  console.log("ai fallback", JSON.stringify({ kind, model, bg, why, waited: nowMs() - t0 }));
  return cloudRun(env, model, body, lim, kind, viaWorkersAI);
}

// Routes used only by the poller on Bot or Nah's own AI server.
// Anything without the right key gets a plain 404, same as a missing page.
export async function relayRoute(req, env, path) {
  const nf = () => new Response("Not found", { status: 404 });
  if (!env.AI_RELAY_KEY || !env.DB1 || req.method !== "POST") return nf();
  if (!(await keyOk(req, env))) return nf();
  const db = env.DB1;
  await ensureSchema(db);
  const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  let input = {};
  try { input = await req.json(); } catch {}

  if (path === "/__ai/next") {
    const hold = Math.min(num(input.hold_ms, DEFAULTS.holdMs), 28000);
    const until = nowMs() + hold;
    const beat = () =>
      db.prepare("INSERT INTO ai_meta (k, v, t) VALUES ('poller', ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, t = excluded.t")
        .bind(String(input.name || "server").slice(0, 40), nowMs()).run();
    await beat();
    while (nowMs() < until) {
      const job = await db
        .prepare("UPDATE ai_jobs SET status = 'taken', taken = ? WHERE id = (SELECT id FROM ai_jobs WHERE status = 'new' ORDER BY prio, created LIMIT 1) AND status = 'new' RETURNING id, kind, model, body")
        .bind(nowMs())
        .first();
      if (job) {
        let body = {};
        try { body = JSON.parse(job.body); } catch {}
        return json({ job: { id: job.id, kind: job.kind, model: job.model, body } });
      }
      await sleep(250);
    }
    return json({ job: null });
  }

  if (path === "/__ai/beat") {
    await db.prepare("INSERT INTO ai_meta (k, v, t) VALUES ('poller', ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, t = excluded.t").bind(String(input.name || "server").slice(0, 40), nowMs()).run();
    return json({ ok: true });
  }

  if (path === "/__ai/done") {
    const id = String(input.id || "");
    if (!/^aj_[a-f0-9]{20}$/.test(id)) return json({ ok: false }, 400);
    const r = input.error
      ? await db.prepare("UPDATE ai_jobs SET status = 'error', error = ?, finished = ? WHERE id = ? AND status = 'taken'").bind(String(input.error).slice(0, 500), nowMs(), id).run()
      : await db
          .prepare("UPDATE ai_jobs SET status = 'done', result = ?, finished = ? WHERE id = ? AND status = 'taken'")
          .bind(JSON.stringify({ text: String(input.text || ""), usage: input.usage || {} }), nowMs(), id)
          .run();
    return json({ ok: !!(r.meta && r.meta.changes) });
  }

  if (path === "/__ai/status") {
    const seen = await lastSeen(db);
    const day = nowMs() - 86400000;
    const rows = (await db.prepare("SELECT kind, status, COUNT(*) n, AVG(finished - created) avg_ms FROM ai_jobs WHERE created > ? GROUP BY kind, status").bind(day).all()).results || [];
    return json({ online: nowMs() - seen < DEFAULTS.aliveMs, last_poll_ms_ago: seen ? nowMs() - seen : null, kinds: env.LOCAL_AI_KINDS || "reverse,kit", enabled: env.LOCAL_AI === "1", last24h: rows });
  }

  return nf();
}

// Housekeeping from the cron: keep the job table small.
export async function relaySweep(env) {
  if (!env.AI_RELAY_KEY || !env.DB1) return "off";
  await ensureSchema(env.DB1);
  const r = await env.DB1.prepare("DELETE FROM ai_jobs WHERE created < ?").bind(nowMs() - 2 * 86400000).run();
  return "swept " + ((r.meta && r.meta.changes) || 0);
}

// ---------------------------------------------------------------------------------------------------------------
// Budgets shared with every LoonStack Worker (Kevin, Oct 25 2026). AI order for Bot or Nah:
//   1. own AI server (relay above)   2. Workers AI, hard stop at WAI_DAILY_LIMIT neurons per UTC day for the whole
//   account   3. Kevin's Anthropic key (ANTHROPIC_API_KEY secret), kinds in ANTHROPIC_KINDS only, inside the
//   $80/month cap shared by all LoonStack Workers. Counters: D1 "loonstack-ai-usage" (binding AI_USAGE), table ai_usage.
//   No AI_USAGE binding = no Workers AI and no Anthropic (fail closed).
const BUDGET = {
  WAI_DAILY_LIMIT: 9000, ANTHROPIC_MODEL: "claude-haiku-5-5", ANTHROPIC_MONTHLY_CAP_USD: 80,
  ANTHROPIC_SCOPE_DAILY_USD: 1, ANTHROPIC_DAILY_PER_SCOPE: 200, ANTHROPIC_KINDS: "reverse,kit",
};
const ANTHROPIC_USD = { "claude-haiku-5-5": [0.10, 0.50] };
const bnum = (v, d) => { const n = Number(v); return v !== undefined && v !== "" && Number.isFinite(n) ? n : d; };
const uDay = (t) => "d:" + new Date(t || nowMs()).toISOString().slice(0, 10);
const uMonth = (t) => "m:" + new Date(t || nowMs()).toISOString().slice(0, 7);

export function usageStore(env) {
  const db = env && env.AI_USAGE;
  if (!db) return null;
  return {
    async reserve(period, key, amount, limit) {
      return !!(await db.prepare(
        "INSERT INTO ai_usage (period, key, n, updated) SELECT ?1, ?2, ?3, ?5 WHERE ?3 <= ?4 " +
        "ON CONFLICT(period, key) DO UPDATE SET n = n + excluded.n, updated = excluded.updated WHERE ai_usage.n + excluded.n <= ?4 RETURNING n"
      ).bind(period, key, amount, limit, nowMs()).first());
    },
    async add(period, key, amount) {
      await db.prepare("INSERT INTO ai_usage (period, key, n, updated) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(period, key) DO UPDATE SET n = n + excluded.n, updated = excluded.updated")
        .bind(period, key, amount, nowMs()).run();
    },
    async get(period, key) {
      const r = await db.prepare("SELECT n FROM ai_usage WHERE period = ?1 AND key = ?2").bind(period, key).first();
      return r ? Number(r.n) : 0;
    },
  };
}

// Neurons used today by the whole account (all LoonStack Workers). Unknown = treat as full.
export async function waiUsed(env) {
  const u = usageStore(env);
  if (!u) return Infinity;
  try { return await u.get(uDay(), "wai"); } catch { return Infinity; }
}

function capError(msg) { const e = new Error("AI_CAP: " + msg + "; work carried to the next UTC day"); e.aiCap = true; return e; }

// Workers AI with the shared hard stop: the call's worst case is reserved before it runs, then trued up.
export async function waiRun(env, model, body, lim, cost) {
  const u = usageStore(env);
  if (!u) throw capError("no usage store");
  const limit = Math.min(lim, bnum(env.WAI_DAILY_LIMIT, BUDGET.WAI_DAILY_LIMIT));
  const inT = Math.ceil(JSON.stringify(body.messages || body.prompt || "").length / 3);
  const est = Math.ceil(cost(model, inT, body.max_tokens || 2048));
  const d = uDay();
  if (!(await u.reserve(d, "wai", est, limit))) throw capError("daily Workers AI budget reached (limit " + limit + " neurons)");
  let act = est;
  try {
    const r = await env.AI.run(model, body);
    const us = r && (r.usage || (r.result && r.result.usage));
    if (us && (us.prompt_tokens || us.completion_tokens)) act = Math.ceil(cost(model, us.prompt_tokens || inT, us.completion_tokens || 0));
    return r;
  } catch (e) {
    act = Math.ceil(cost(model, inT, 0));
    throw e;
  } finally {
    if (act !== est) {
      await u.add(d, "wai", act - est).catch(() => {});
    }
    await u.add(d, "wai:botornah", act).catch(() => {});
  }
}

// Kevin's Anthropic key, last resort. Returns a Workers AI shaped result, or null.
export async function anthropicRun(env, kind, body, fetchFn) {
  const u = usageStore(env);
  const kinds = String(env.ANTHROPIC_KINDS || BUDGET.ANTHROPIC_KINDS).split(",").map((s) => s.trim());
  if (!env.ANTHROPIC_API_KEY || !u || !(kinds.includes(kind) || kinds.includes("*"))) return null;
  const f = fetchFn || fetch;
  const model = env.ANTHROPIC_MODEL || BUDGET.ANTHROPIC_MODEL;
  const rate = ANTHROPIC_USD[model] || [1, 5];
  const msgs = Array.isArray(body.messages) ? body.messages : [{ role: "user", content: String(body.prompt || "") }];
  const maxTokens = Math.min(Number(body.max_tokens) || 2048, 16000);
  const est = (Math.ceil(JSON.stringify(msgs).length / 3) * rate[0] + maxTokens * rate[1]) / 1e6;
  const d = uDay(), m = uMonth(), scope = "botornah";
  if (!(await u.reserve(d, "anthropic_calls:" + scope, 1, bnum(env.ANTHROPIC_DAILY_PER_SCOPE, BUDGET.ANTHROPIC_DAILY_PER_SCOPE)))) return null;
  if (!(await u.reserve(d, "anthropic_usd:" + scope, est, bnum(env.ANTHROPIC_SCOPE_DAILY_USD, BUDGET.ANTHROPIC_SCOPE_DAILY_USD)))) return null;
  if (!(await u.reserve(m, "anthropic_usd", est, bnum(env.ANTHROPIC_MONTHLY_CAP_USD, BUDGET.ANTHROPIC_MONTHLY_CAP_USD)))) {
    await u.add(d, "anthropic_usd:" + scope, -est).catch(() => {});
    return null;
  }
  let cost = 0;
  try {
    const sys = msgs.filter((x) => x.role === "system" || x.role === "developer").map((x) => String(x.content)).join("\n\n");
    const turns = msgs.filter((x) => x.role === "user" || x.role === "assistant").map((x) => ({ role: x.role, content: typeof x.content === "string" ? x.content : JSON.stringify(x.content) }));
    const r = await f("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2026-10-21", "content-type": "application/json" },
      body: JSON.stringify({ model, max_tokens: maxTokens, system: sys, messages: turns, thinking: { type: "disabled" }, output_config: { effort: "low" } }),
      signal: AbortSignal.timeout(120000),
    });
    if (!r.ok) { console.log("ai anthropic", JSON.stringify({ kind, status: r.status })); return null; }
    const j = await r.json();
    const us = j.usage || {};
    cost = (((us.input_tokens || 0) + (us.cache_read_input_tokens || 0) + (us.cache_creation_input_tokens || 0)) * rate[0] + (us.output_tokens || 0) * rate[1]) / 1e6;
    const text = (j.content || []).filter((x) => x.type === "text").map((x) => x.text).join("").trim();
    if (!text) return null;
    console.log("ai anthropic", JSON.stringify({ kind, model, usd: Math.round(cost * 1e5) / 1e5 }));
    return { ...asWorkersAiResult(text, { prompt_tokens: us.input_tokens || 0, completion_tokens: us.output_tokens || 0 }), __via: "anthropic" };
  } catch {
    return null;
  } finally {
    await u.add(m, "anthropic_usd", cost - est).catch(() => {});
    await u.add(d, "anthropic_usd:" + scope, cost - est).catch(() => {});
    if (cost) await u.add(m, "anthropic_usd:" + scope, cost).catch(() => {});
  }
}

// The text a Workers AI / Anthropic / relay result carries, in the shapes the callers read.
function resultText(r) {
  if (typeof r === "string") return r;
  const out = r?.response ?? r?.result?.response ?? r?.choices?.[0]?.message?.content ?? r?.result?.choices?.[0]?.message?.content;
  return typeof out === "string" ? out : out == null ? "" : JSON.stringify(out);
}

// Kinds whose cloud output is wrapped and filtered (the /reverse scan and the Build Kit, both shown to customers).
const GUARDED_KINDS = ["reverse", "kit"];
const SURFACE = "botornah_tool";
const guarded = new WeakMap();
// The filter secret's config plus this site's own host and address: botornah.com (and the loonstack.com default) and hello@botornah.com are the site's own.
function guardConfig(env) {
  const base = filterConfig(env);
  let g = guarded.get(base);
  if (!g) {
    const hosts = [...new Set([...(base.allow?.hosts || ["loonstack.com"]), "botornah.com"])];
    const emails = [...new Set([...(base.allow?.emails || []), "hello@botornah.com"])];
    g = { ...base, allow: { ...base.allow, hosts, emails } };
    guarded.set(base, g);
  }
  return g;
}

// Tool output (build kits, site scans) is code. Scan results are cached and public, so the full filter still decides: the only
// thing tool mode changes is that a few exact, harmless dev forms are neutralized in a COPY before filtering (loopback hosts on
// ordinary ports, .env files, wrangler.toml, one-label *.workers.dev / *.pages.dev hosts, code tag syntax). If that copy passes,
// the original is kept; otherwise the normal result applies (redaction, or the fallback sentence). Any other rule, including
// rules a later filter spec adds, fails closed. Internal ports, private or Tailscale IPs, system paths and internal hosts are
// never neutralized, so they still block.
import SPEC from "./customer-ai/filter-spec.json" with { type: "json" };
// the filter spec's own internal-port list, minus 8787 (wrangler dev's default, which kits name); a test keeps the two in step
export const INTERNAL_PORTS = new Set((SPEC.patterns.port.source.match(/\(\?:((?:\d+\|)+\d+)\)\\b$/) || ["", ""])[1].split("|").filter((p) => p && p !== "8787"));
const INVISIBLE = new RegExp(SPEC.normalise.invisible.source, SPEC.normalise.invisible.flags);
// R-PHONE-HIDDEN (like R-IP / R-PORT from joined digits) fires on the whole reply when number words anywhere join a design spacing
// scale ("4, 8, 12, 16"); the neutralized copy re-runs the full filter on every stored value alone, so a phone hidden in one still blocks
const DEV_RULES = new Set(["R-HOST", "R-PORT", "R-PATH", "R-HTML", "R-LINK", "R-IP", "R-SECRET", "R-PHONE-HIDDEN"]); // the copy still checks every non-loopback IP
const PUBLIC_VENDORS = "Public AI tools a build kit may name: Anthropic, Claude, OpenAI, ChatGPT, GPT 4, GPT4, Gemini, Mistral, DeepSeek.";
// a loopback host keeps the strict rule when an internal port follows within the 12 characters the spec's port rule allows
const nearInternalPort = (after) => [...(after.match(/\d{2,5}/g) || [])].some((p) => INTERNAL_PORTS.has(p));
// an internal port anywhere in the value as a standalone number keeps every loopback name strict (goldfish round 18)
const anyInternalPort = (t) => [...t.matchAll(/(?<![\w.])(\d{4,5})\b/g)].some((m) => INTERNAL_PORTS.has(m[1]));
// A dev name is neutralized only when the characters on both sides come from a short ASCII list. Anything else (letters or
// digits in any script, marks, entities, %, \, look-alike dots such as U+3002 / U+FF61) keeps the strict rule, so an unknown
// separator can never glue a dev name to an outside host.
const PRE = String.raw`(?<=^|[\s"'\x60(\[=/])`;
const POST = String.raw`(?=$|[\s/:?#<>]|[.,;:!?)\]}"'\x60]+(?:$|\s))`; // punctuation ends a name only when a run of it reaches whitespace or the end
const OWN = /loonstack|kevin|abouhadir|botornah|mac-?mini|hermes|qwen/i;
const unleet = (s) => s.replace(/[013457@$]/g, (c) => SPEC.normalise.leet[c] || c);
// Every link must resolve, with the same URL parser browsers use, to a loopback host, with no login part (sentence punctuation
// after a link is not part of it). Checked as written and with tabs and line breaks removed (browsers strip them from URLs).
const LOOP = new Set(["localhost", "127.0.0.1", "0.0.0.0"]);
export function devLinksOnly(t) {
  const glued = t.replace(/[\t\r\n]/g, "");
  for (const s of [t, glued]) {
    for (const raw of s.match(/[a-z][a-z0-9+.-]{0,63}:\/\/[^\s<>"'\x60)\]]*/gi) || []) {
      const m = raw.replace(/[.,;:!?]+$/, "");
      let u;
      try { u = new URL(m); } catch { if (s === glued && s !== t) continue; return false; }   // glued text a browser cannot parse is no link
      if (u.username || u.password || /@/.test(m) || !LOOP.has(u.hostname.toLowerCase())) return false;
    }
  }
  return true;
}
const LINK_TAGS = "img|image|a|form";
const SECRET_NAMES = "password|passwd|pwd|secret|api[_ -]?key|apikey|access[_ -]?token|auth[_ -]?token|client[_ -]?secret|private[_ -]?key";
const PLACEHOLDER = "string|text|number|boolean|varchar(?:\\(\\d{1,4}\\))?|hash(?:ed)?|<?your[-_ ](?:[a-z]+[-_ ]){0,2}(?:key|token|secret|password|value|here)>?|changeme|placeholder|x{3,}";
// a placeholder ends only at whitespace, the end, or a run of sentence punctuation that reaches them ("password: string/real" keeps R-SECRET)
const PH_END = String.raw`(?=$|\s|[.,;)\]}"'\x60]+(?:$|\s))`;
const LAYOUT_TAGS = "div|section|span|p|h[1-6]|ul|ol|li|header|footer|main|nav|article|aside|button|label|input|textarea|select|option|table|thead|tbody|tr|td|th|strong|em|b|i|small|code|pre|br|hr";
// Tool mode never relaxes text that can load or send something: URL-carrying attributes, event handlers (a JSX {name} is fine),
// tags that load, run or post, CSS url()/@import, script schemes, and links with no scheme:// (//host, https:/host, https:\host).
const UNSAFE_CODE = [
  /\b(?:src|srcset|href|xlink:href|action|formaction|data|poster|background|content|ping|manifest|codebase|cite|style)\s*=/i,
  /\bon[a-z]{3,20}\s*=(?!\s*\{\s*[A-Za-z_$][\w$.]*\s*\}(?=[\s\/>]|$))/i,
  /<\s*\/?\s*(?:script|base|meta|form|i?frame|object|embed|link|style|svg|math|img|image|a|video|audio|source|track|template|portal|applet)\b/i,
  /url\s*\(|@import|\b(?:javascript|vbscript|data)\s*:/i,
  /(?:^|[^:\w\/\\])[\/\\]{2}(?:[^\s\/\\"'<>@]*@)?[a-z0-9-]+(?:\.[a-z0-9-]+)+/i,
  /\b(?:https?|ftps?|wss?):(?![\/\\])[a-z0-9-]+\.[a-z]/i,
  /image-set\s*\(/i,
  /\b[a-z][a-z0-9+.-]{0,63}:(?:\/(?!\/)|\\)/i,
];
// also read with JS string escapes undone ("\\x2f\\x2fhost", "/\\\\host" in code), since kits are code
const unJs = (t) => t.replace(/\\x([0-9a-f]{2})|\\u\{?([0-9a-f]{4,5})\}?|\\(.)/gi, (m, x, u, c) => (x || u ? String.fromCodePoint(parseInt(x || u, 16)) : { n: "\n", t: "\t", r: "\r" }[c] ?? c));
// and with numeric HTML entities decoded (&#x2F;&#x2F;host becomes //host inside an attribute)
const unEnt = (t) => t.replace(/&#(x[0-9a-f]{1,6}|\d{1,7});?/gi, (m, n) => { const c = n[0] === "x" || n[0] === "X" ? parseInt(n.slice(1), 16) : Number(n); return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : m; }).replace(/&(sol|bsol|period|colon|commat);/gi, (m, n) => ({ sol: "/", bsol: "\\", period: ".", colon: ":", commat: "@" })[n.toLowerCase()]);
// a same-site path ("/x", not "//" or "/\\") or a JSX {name} in src/href/action/url() cannot load an outside host, so it is dropped
// before the checks; the tag itself (<img, <Image, <a, <form, and their closing tags) then counts only through the attributes left
// "/x", "#pricing", "logo.svg", "./a/b": no scheme and no "//", so a browser resolves it on this site
const REL = String.raw`(?:\/(?![\/\\])|#|\.{0,2}\/?(?=[\w#]))[\w\-./#]*`;
const sameSite = (t) => t
  .replace(new RegExp(String.raw`\b(?:src|href|action)\s*=\s*(?:(["'])${REL}\1|\{\s*[A-Za-z_$][\w$.]*\s*\})`, "gi"), " ")
  .replace(new RegExp(String.raw`url\(\s*(["']?)${REL}\1\s*\)`, "gi"), " ")
  .replace(/<\s*\/?\s*(?=(?:img|image|a|form)\b)/gi, " ");
// Outside-loading links the strict filter cannot see (pen test r18): read as written, with tabs and line breaks removed (URL parsers
// drop them), U+3002 / U+FF0E / U+FF61 read as a dot, and JS escapes and numeric or named HTML entities decoded; each schemeless
// (//host, \\host, https:host) candidate, and each scheme:// link that only appears once decoded, is resolved with the URL parser
// browsers use, so a decimal or hex IP or %2e cannot hide the host. A dotted host (or an IP) that is not ours or loopback loads from outside.
const SAME = "https://same.invalid/";
// a schemeless candidate starts where a URL can start (not after a letter, digit or path character: src//index.ts is a path)
const CAND = /(?:\b[a-z][a-z0-9+.-]{0,63}:|(?<![\p{L}\p{N}_\/\\:.%-]))[\/\\]{2}[\p{L}\p{N}\[%][^\s"'\x60<>(){}]{0,299}|\b(?:https?|wss?|ftps?):(?![\/\\])[^\s"'\x60<>(){}]{1,300}/giu;
const outbound = (t) => {
  const forms = new Set([t, t.replace(/[\t\r\n]/g, "")].map((x) => x.replace(/[\u3002\uFF0E\uFF61]/g, ".")).flatMap((x) => [x, unJs(x), unEnt(x), unEnt(unJs(x)), unescapeAll(x)]).flatMap((x) => [x, x.replace(/[\t\r\n]/g, "")]));
  for (const s of forms) {
    if ([UNSAFE_CODE[4], UNSAFE_CODE[5], UNSAFE_CODE[7]].some((rx) => rx.test(s))) return true;
    for (const [c] of s.matchAll(CAND)) {
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(c) && t.includes(c)) continue;   // written out as is: the strict link rule redacts it
      let u;
      try { u = new URL(c, SAME); } catch { continue; }
      const h = u.hostname.toLowerCase();
      if (h !== "same.invalid" && !LOOP.has(h) && /[.\[]/.test(h) && !/(?:^|\.)(?:botornah|loonstack)\.com$/.test(h)) return true;
    }
  }
  return false;
};
export const unsafeCode = (t) => [t, unJs(t), unEnt(t), unEnt(unJs(t))].some((s) => UNSAFE_CODE.some((rx) => rx.test(sameSite(s))));
// What the callers store: they read the text from the first { to the last } with JSON.parse, else with rvLooseJson (worker.js:
// inside strings a raw CR is dropped and raw newlines/tabs become escapes, trailing commas go). This returns the string values
// (keys too) plus the text around the object, so the filter reads the decoded strings (escapes such as - or \/ and a CR
// splitting a token cannot hide a key or a link). Nothing parses: the text with its JSON escapes decoded and CRs dropped.
// value lengths the callers cut at (worker.js kitFor, rvSane); control characters other than tab and newline are dropped
// because a browser drops a NUL from page text, so a NUL inside a token must not hide it from the filter
const CUT_STUB = /\b(?:on[a-z]{3,20}|src|href|action)\s*=\s*(?:["']\/?(?![\/\\])[\w\-./]*|\{\s*[A-Za-z_$][\w$.]*)?$|url\(\s*["']?\/?(?![\/\\])[\w\-./]*$/i;
// the length each stored field is cut to (worker.js rvSane: what/verdict_reason/style 300, kind 20, prompt 4000; kitFor: phase t 120,
// p 3000, design_md 8000); other fields are stored whole, so they get no cut copy (a cut ".env.lo" of an uncut field is no file)
const CUT_AT = { what: 300, verdict_reason: 300, style: 300, kind: 20, prompt: 4000, t: 120, p: 3000, design_md: 8000 };
// fields the callers store as String(value): an array there is String()'d whole (name and entity are kept uncut)
const AS_STRING = new Set([...Object.keys(CUT_AT), "name", "entity"]);
// fields the kit page and .txt show with their line breaks (<pre>); every other value is shown as flowing text, where a run of whitespace is one space
const PRE_FIELDS = new Set(["p", "design_md", "prompt"]);
// the item limits the callers keep on lists (rvSane drops empty features/pages before keeping 10; kitFor keeps 12 sections, 16 fields, 20 checklist items)
const LIST_CAP = { features: [10, true], pages: [10, true], sections: [12], fields: [16], checklist: [20] };
// units of the stored copy are joined with this record separator (clean() strips it from every value, so no value contains it);
// filterChunks filters each unit on its own, so number words or digits in one value never combine with another's
const UNIT = "\n\x1E\n";
const clean = (t) => t.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "");
function looseJson(t) {
  let o = "", q = false, e = false;
  for (const c of t) {
    if (q) {
      if (e) { o += c; e = false; continue; }
      if (c === "\\") { o += c; e = true; continue; }
      if (c === '"') { q = false; o += c; continue; }
      if (c === "\n") { o += "\\n"; continue; }
      if (c === "\r") continue;
      if (c === "\t") { o += "\\t"; continue; }
      o += c;
    } else { if (c === '"') q = true; o += c; }
  }
  return JSON.parse(o.replace(/,\s*([}\]])/g, "$1"));
}
export function storedText(t) {
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a >= 0 && b > a) {
    let v;
    try { v = JSON.parse(t.slice(a, b + 1)); } catch { try { v = looseJson(t.slice(a, b + 1)); } catch { v = undefined; } }
    if (v !== undefined) {
      const vals = [];
      // exactly String(a) (empty and null items kept as "", so a cut lands where the caller's does), iterative and linear
      // (String() of a deeply nested array is quadratic in V8, and recursion overflows)
      const asStr = (a) => {
        let o = "";
        const st = [[a, 0]];
        while (st.length) {
          const f = st[st.length - 1];
          if (f[1] >= f[0].length) { st.pop(); continue; }
          if (f[1] > 0) o += ",";
          const e = f[0][f[1]++];
          if (Array.isArray(e)) st.push([e, 0]); else if (e != null) o += typeof e === "object" ? "[object Object]" : String(e);
        }
        return o;
      };
      const one = (e) => (Array.isArray(e) ? asStr(e) : e && typeof e === "object" ? "[object Object]" : String(e));   // String(item), as .map(String) stores it
      const S = (y) => (y == null || y === "" ? "" : one(y));   // a field the callers store as String(value || "")
      const L = (y) => (Array.isArray(y) ? y.map(one).join(", ") : "");   // a list the pages print joined with ", "
      // the same line as the callers keep it (cut to their item limit), so words the limit splits off cannot hide what the kept items spell
      const Lc = (y, key) => { const c = LIST_CAP[key]; if (!c || !Array.isArray(y)) return ""; const a = y.map(one); return (c[1] ? a.filter(Boolean) : a).slice(0, c[0]).join(", "); };
      // a value as the page shows it: flowing text shows any whitespace run (2+ spaces, tabs, line breaks) as one space; <pre> keeps
      // line breaks but shows tabs, form feeds and space runs on the same line
      const shown = (y, pre) => {
        if (pre) { if (/[^\S\n\r ]|  /.test(y)) vals.push(y.replace(/[^\S\n\r]+/g, " ")); }
        else if (/\s\s|[^\S ]/.test(y)) vals.push(y.replace(/\s+/g, " "));
      };
      const walk = (x, key, inArr) => {   // inArr: x sits inside an array (String() of the field's own array already covers it)
        if (typeof x === "number" || typeof x === "boolean") x = String(x);
        // kitFor/rvSane String() any array where a string belongs (what, name, entity, t, p ...), then cut it
        if (Array.isArray(x) && !inArr && AS_STRING.has(key)) walk(asStr(x), key, true);
        if (typeof x === "string") {
          vals.push(x);
          // the pages show values in <p>/<li>/<h3>, where a browser shows any run of whitespace as one space: "415\n555\n0199" reads as a
          // phone there, so the value (and each cut below) is also checked as shown; the prompt is shown whole only in <pre>, and on the
          // result page as its first 24 words joined with " " (the lock tease), so that preview is checked exactly
          if (key === "prompt") vals.push(x.slice(0, CUT_AT.prompt).split(/\s+/).slice(0, 24).join(" "));
          shown(x, PRE_FIELDS.has(key));
          // the callers cut values at these lengths, and a cut can make a new match (10.0.0.1234 -> 10.0.0.123, botornah.com ->
          // botornah.co), so every cut the callers can store is checked as it will be stored
          for (const L of CUT_AT[key] ? [CUT_AT[key]] : []) {
            if (x.length <= L) continue;
            let c = x.slice(0, L);
            // a loopback link cut in its host ("http://localh") was checked whole; its stub can name no outside host
            // the last token by lastIndexOf, not /\S+$/ (quadratic on long values)
            const tok = /\S/.test(x[L]) ? c.slice(Math.max(c.lastIndexOf(" "), c.lastIndexOf("\n"), c.lastIndexOf("\t")) + 1) : "", h = tok.match(/^[a-z]+:\/\/([a-z0-9.]*)$/i);
            if (h && [...LOOP].some((n) => n.startsWith(h[1].toLowerCase()))) c = c.slice(0, -tok.length);
            // an attribute the cut left without its end (onClick=, src={lo, href="/pri) was checked whole; the cut copy keeps its text but not
            // the = and quote, so the filter still reads anything the cut made (src="/10.0.0.123 -> src /10.0.0.123)
            c = c.replace(CUT_STUB, (m) => m.replace(/^(\S*?)\s*[=(]\s*["'{]?/, "$1 "));
            vals.push(c);
            shown(c, PRE_FIELDS.has(key));
          }
        } else if (x && typeof x === "object") {
          // the pages print arrays joined with ", " (features, fields, sections), so an array is also checked as that line
          if (Array.isArray(x) && x.length > 1 && !inArr) vals.push(L(x), Lc(x, key));   // the printed line of a field's own list (L() flattens deeper ones)
          // kitText prints "- entity: fields" and "- name: sections" on one line, in that order, and a phase's t right above its p (each as stored: String() and cut), so those are checked joined as well
          if (!Array.isArray(x)) {
            // each pair on its own (an extra entity/fields key on a page must not replace its name/sections line)
            for (const [nk, fk] of [["name", "sections"], ["entity", "fields"]]) {
              const n = S(x[nk]), f = L(x[fk]);
              if (n && f) vals.push(n + ": " + f, n + ": " + Lc(x[fk], fk));
            }
            const T = S(x.t), P = S(x.p);
            if (T && P) vals.push(T + "\n" + P, T.slice(0, 120) + "\n" + P.slice(0, 3000));
          }
          // an array inside a list field is stored as String(item) ("a,b"); checked once at the first level (String() flattens deeper ones)
          if (Array.isArray(x) && !inArr) for (const y of x) if (Array.isArray(y)) vals.push(asStr(y));
          for (const [k, y] of Object.entries(x)) { if (!Array.isArray(x)) vals.push(k); walk(y, Array.isArray(x) ? key : k, Array.isArray(x)); }
        }
      };
      walk(v);
      // every string literal as written, decoded: a duplicate key's earlier value never reaches the parsed object
      for (const m of t.slice(a, b + 1).matchAll(/"(?:[^"\\\n]|\\.)*"/g)) { try { vals.push(JSON.parse(m[0])); } catch { /* the parsed values above already cover it */ } }
      return [t.slice(0, a), ...vals, t.slice(b + 1)].map(clean).join(UNIT);
    }
  }
  const E = { b: "\b", f: "\f", n: "\n", r: "", t: "\t" };
  return clean(t.replace(/\r/g, "").replace(/\\(?:u([0-9a-fA-F]{4})|(["\\\/bfnrt]))/g, (m, h, c) => (h ? String.fromCharCode(parseInt(h, 16)) : E[c] ?? c)));
}
export function neutralizeDev(t) {
  return t
    .replace(new RegExp(`${PRE}(?:localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0)${POST}`, "gi"), (m, off, all) => (anyInternalPort(all) || nearInternalPort(all.slice(off + m.length, off + m.length + 18)) ? m : " devhost "))
    .replace(/(?<=devhost )\s*:(\d{2,5})\b/g, (m, p) => (INTERNAL_PORTS.has(p) ? m : " "))
    // one-label *.pages.dev hosts only (invoicer.pages.dev); every *.workers.dev host names an account and keeps the strict rule
    .replace(new RegExp(`${PRE}([a-z0-9-]+)\\.pages\\.dev${POST}`, "gi"), (m, name) => (/^xn--/i.test(name) || OWN.test(unleet(name).replace(/-/g, "")) ? m : name + " devsite "))
    // process.env.X / import.meta.env.X read environment values in code; they are no file
    .replace(/\b(process|import\.meta)\.env(?=\.[A-Za-z_$]|\[["'\x60]|\.?(?:[\s,;:)\]}"'\x60]|$))/g, "$1 environment")   // also where a cut ends it
    .replace(new RegExp(`${PRE}\\.env(?:\\.(?:local|development|production|staging|test|example))?(?:\\.local)?${POST}`, "gi"), " envfile ")
    .replace(new RegExp(`${PRE}wrangler\\.toml${POST}`, "gi"), " wranglerfile ")
    // a CSS scale ("4, 8, 12, 16, 24, 32 px") is no hidden phone: its commas become ";" so the filter does not join the numbers
    // one greedy pass per list, unit checked after it (a lookahead for the unit made long unit-less lists quadratic)
    .replace(/(?<![\d.])\d{1,3}(?:[ \t]*,[ \t]*\d{1,3})+(?![\d.])(?=([ \t]*(?:px|rem|em|pt|ms|%)(?!\w))?)/gi, (m, unit) => { const n = m.split(",").map(Number); return unit && n.length >= 3 && n.every((v, i) => !i || v >= n[i - 1]) ? m.replace(/[ \t]*,[ \t]*/g, " ; ") : m; })   // a scale never goes down
    // a field typed or filled with a placeholder ("password: string", "API_KEY=your-key-here") names a secret but holds none
    .replace(new RegExp(`\\b(${SECRET_NAMES})\\s*(?:=|:)\\s*["'\x60]?(?:${PLACEHOLDER})${PH_END}`, "gi"), "$1 field")
    // only the < of a short list of layout tags, plus img/a/form whose URL attributes unsafeCode has already limited to same-site paths
    .replace(new RegExp(`(?<!<)<(?=\\/?(?:${LAYOUT_TAGS}|${LINK_TAGS})(?:\\s|\\/?>))`, "gi"), " ")
    // a React component (<Card onClick={selectPlan}>): PascalCase, case-sensitive; unsafeCode still blocks <Link, <Script, <Iframe and URL attributes (<Form only through its action)
    .replace(/(?<!<)<(?=\/?[A-Z][A-Za-z0-9]*(?:\.[A-Z][A-Za-z0-9]*)?(?:\s|\/?>))/g, " ");
}

// Filter a cloud result with the context of the wrapped request. Pass = the same object back; otherwise a Workers AI shaped result.
function guardResult(env, r, w, kind) {
  try { return guardInner(env, r, w, kind); } catch (e) {
    // anything unexpected (for example very deep nesting) fails closed with the filter's own log line
    console.log(JSON.stringify({ at: "customer-ai filter", action: "block", rules: ["R-ERROR"], tenant: "botornah", surface: SURFACE, kind, error: String(e).slice(0, 120) }));
    const out = asWorkersAiResult(SPEC.fallback, r && r.usage);
    if (r && r.__via) out.__via = r.__via; else delete out.__via;
    return out;
  }
}
// The stored copy repeats each value (cuts, field joins), so it can be several times the raw size: check it in line-aligned
// chunks under the filter's size limit. A single line over the limit still blocks (R-LONG); the raw text is checked whole.
const MAX_INSPECT = SPEC.normalise.max_inspect;
function filterChunks(t, ctx, cfg) {
  if (t.length <= MAX_INSPECT && !t.includes("\x1E")) return filterReply(t, ctx, cfg);
  const chunks = [];
  for (const unit of t.split("\x1E")) {
    let c = "";
    for (const line of unit.split("\n")) {
      if (c && c.length + 1 + line.length > MAX_INSPECT) { chunks.push(c); c = line; } else c = c ? c + "\n" + line : line;
    }
    if (c.trim()) chunks.push(c);
  }
  if (!chunks.length) return filterReply("", ctx, cfg);
  const rs = [...new Set(chunks)].map((x) => filterReply(x, ctx, cfg));   // identical units give identical verdicts
  return { action: rs.some((x) => x.action === "block") ? "block" : rs.some((x) => x.action === "redact") ? "redact" : "pass", rules: [...new Set(rs.flatMap((x) => x.rules))], text: t };
}
function guardInner(env, r, w, kind) {
  const text = resultText(r);
  if (!text) return r;
  const ctx = { system: w.system + "\n" + PUBLIC_VENDORS, user: w.user, tenantId: "botornah", canary: w.canary, promptShingles: promptShingles(w.surface), surface: SURFACE };
  const cfg = guardConfig(env);
  // both the raw model text and what the callers store (decoded JSON strings) must pass
  const stored = text.length > MAX_INSPECT ? text : storedText(text);   // an over-long reply blocks on its own (R-LONG)
  const forms = stored === text ? [text] : [text, stored];
  const fs = forms.map((t, i) => (i ? filterChunks : filterReply)(t, ctx, cfg));   // the raw text is never split
  // a link with no scheme:// (//host, https:host, \\host, entity or JS-escaped) passes the strict filter, so every reply is checked for
  // one first: a redaction elsewhere in the reply must not keep it (goldfish round 17)
  if ([stored, stored.normalize("NFKC").replace(INVISIBLE, "")].some(outbound)) fs[0] = { action: "block", rules: ["R-LOAD"], text: SPEC.fallback };
  else if (fs.every((f) => f.action === "pass")) return r;
  // Tool mode keeps the original only when, in every form, every rule that fired is a dev-content rule, the port rule found no port
  // but 8787 (wrangler dev) and every link is loopback; and the stored text (unsafeCode reads it there: raw JSON escapes such as
  // ":\n" are not code) loads or sends nothing and, with the dev names neutralized, passes the full filter as written and in the
  // NFKC/no-invisible form the filter also reads.
  const devOnly = (t, f) => f.action === "pass" || (f.rules.every((x) => DEV_RULES.has(x)) && !(f.rules.includes("R-PORT") && (t === text ? filterReply : filterChunks)(t.replace(/8787/g, "8080"), ctx, cfg).rules.includes("R-PORT")));
  const folded = stored.normalize("NFKC").replace(INVISIBLE, "");
  if (forms.every((t, i) => devOnly(t, fs[i]) && devLinksOnly(t)) && [stored, folded].every((t) => !unsafeCode(t) && devLinksOnly(t) && filterChunks(neutralizeDev(t), ctx, cfg).action === "pass")) return r;
  // the raw verdict applies only when what the callers would store from it passes too (a redaction must not leave an escaped
  // leak behind); otherwise the fallback sentence
  const f0 = fs[0].action !== "pass" ? fs[0] : null;
  const f = f0 && (f0.action === "block" || filterChunks(storedText(f0.text), ctx, cfg).action === "pass") ? f0 : { action: "block", rules: [...new Set(fs.flatMap((x) => x.rules || []))], text: SPEC.fallback };
  console.log(JSON.stringify({ at: "customer-ai filter", action: f.action, rules: f.rules, tenant: "botornah", surface: SURFACE, kind }));
  const out = asWorkersAiResult(f.text, r && r.usage);
  if (r && r.__via) out.__via = r.__via; else delete out.__via;
  return out;
}

// Workers AI, then Anthropic when Workers AI is capped or failing. Guarded kinds get the platform rules around their messages and a filtered answer.
export async function cloudRun(env, model, body, lim, kind, viaWorkersAI, fetchFn) {
  const w = GUARDED_KINDS.includes(kind) && Array.isArray(body && body.messages) ? applyCustomerInstructions(body.messages, SURFACE) : null;
  if (!w && GUARDED_KINDS.includes(kind)) throw new Error("customer-ai filter: a guarded kind needs a messages array");   // never unfiltered
  const b = w ? { ...body, messages: w.messages } : body;
  let r;
  try {
    r = await viaWorkersAI(env, model, b, lim);
  } catch (e) {
    r = await anthropicRun(env, kind, b, fetchFn).catch(() => null);
    if (!r) throw e;
  }
  return w ? guardResult(env, r, w, kind) : r;
}

// From the cron: one email to Kevin when this month's Anthropic spend (all LoonStack Workers) reaches 80% and 100%.
export async function budgetAlerts(env, send) {
  const u = usageStore(env);
  if (!u) return "off";
  const cap = bnum(env.ANTHROPIC_MONTHLY_CAP_USD, BUDGET.ANTHROPIC_MONTHLY_CAP_USD);
  const m = uMonth(), spent = await u.get(m, "anthropic_usd");
  const out = [];
  for (const [p, at] of [[80, cap * 0.8], [100, cap * 0.995]]) {
    if (cap > 0 && spent >= at && (await u.reserve(m, "alert" + p, 1, 1))) {
      const ok = await send({
        to: env.BUDGET_ALERT_TO || "kevin@loonstack.com",
        subject: `LoonStack AI: Anthropic spend at ${p}% of $${cap} (${m.slice(2)})`,
        text: `Anthropic spend this month (CRM AI, site chatbots and Bot or Nah together): $${spent.toFixed(2)} of the $${cap} cap.\n` +
          (p === 100 ? "The cap is reached: AI that needs Claude is paused until the 1st (UTC). Chatbots now show the phone and contact form.\n" : "At 100% Claude stops until the 1st (UTC).\n") +
          "Local model and the Workers AI free tier keep working. See: npx wrangler d1 execute loonstack-ai-usage --remote --command \"SELECT * FROM ai_usage WHERE period = '" + m + "'\"",
      });
      if (!ok) await u.add(m, "alert" + p, -1).catch(() => {}); // try again next run
      out.push(p + (ok ? " sent" : " failed"));
    }
  }
  return { spent: Math.round(spent * 100) / 100, cap, alerts: out };
}
