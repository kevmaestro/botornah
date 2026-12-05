// Customer-AI reply filter for the Bot or Nah Worker (Kevin Nov 24: nothing of his may reach a customer from ANY model).
// Plain JS copy of the verified CRM port (loonstack-crm src/lib/reply-filter.ts, types removed, logic untouched), itself a line-for-line
// port of ~/LoonStack/ai-gateway/lib/filter.mjs. Patterns and tables come from ./customer-ai/filter-spec.json (byte copy of the gateway
// file, never edited by hand). Synchronous; hashes use node:crypto, so wrangler.toml needs compatibility_flags = ["nodejs_compat"].
import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import SPEC from "./customer-ai/filter-spec.json" with { type: "json" };
const FILTER_VERSION = SPEC.version;
const FALLBACK_TEXT = SPEC.fallback;
const MAX_INSPECT = SPEC.normalise.max_inspect;
const NMAX = SPEC.nmax;
const MAX_MS = 250;
const rx = (p) => new RegExp(p.source, p.flags);
const RX = Object.fromEntries(Object.entries(SPEC.patterns).map(([k, p]) => [k, rx(p)]));
const ZW = rx(SPEC.normalise.invisible);
const MARKS = /\p{M}+/gu;
const CONF = SPEC.normalise.confusables;
const CONF_RX = new RegExp("[" + Object.keys(CONF).join("") + "]", "gu");
const ENT = SPEC.normalise.entities;
const NUMW = SPEC.normalise.number_words;
const LEET = SPEC.normalise.leet;
const NUMW_RX = /\b(?:zero|oh|one|two|three|four|five|six|seven|eight|nine|dot|point|colon)\b/g;
const sysStrong = new Set(SPEC.sys_strong), sysWeak = new Set(SPEC.sys_weak);
const conf = (s) => s.replace(CONF_RX, (c) => CONF[c]);
const fold = (s) => conf(conf(s.normalize("NFKD").replace(MARKS, "").replace(ZW, "")).toLowerCase());
const cp = (n) => {
  try {
    return String.fromCodePoint(n);
  } catch {
    return "";
  }
};
const unescapeAll = (s) => s.replace(/&#x([0-9a-f]{1,6});?/gi, (_, h) => cp(parseInt(h, 16))).replace(/&#(\d{1,7});?/g, (_, d) => cp(Number(d))).replace(/&([a-z]{2,8});/gi, (m, n) => ENT[n.toLowerCase()] ?? m).replace(/\\x([0-9a-f]{2})/gi, (_, h) => cp(parseInt(h, 16))).replace(/\\u\{?([0-9a-f]{4,5})\}?/gi, (_, h) => cp(parseInt(h, 16))).replace(/\b0x([0-9a-f]{2})\b/gi, (_, h) => cp(parseInt(h, 16)));
const digitize = (folded) => (folded.match(/\b(?:zero|oh|one|two|three|four|five|six|seven|eight|nine|dot|point)\b/g) || []).length < 3 && !/(?:(?<!\d)\d[\s,.:-]+){6,}\d(?!\d)/.test(folded) ? null : folded.replace(NUMW_RX, (w) => NUMW[w]).replace(/(?<=[\d.:])[\s,-]+(?=[\d.:])/g, "");
const leet = (s, one = "i") => s.replace(/(?<=\p{L})[013457@$](?=\p{L})|(?<![\p{L}\p{N}])[@$](?=\p{L})/gu, (c) => c === "1" ? one : LEET[c] || c);
const rot13 = (s) => s.replace(/[a-z]/g, (c) => String.fromCharCode((c.charCodeAt(0) - 97 + 13) % 26 + 97));
const camel = (s) => s.replace(/(?<=[\p{Ll}\p{N}])(?=\p{Lu})/gu, " ");
function letterRuns(folded) {
  const out = [];
  let run = [];
  for (const t of folded.match(/[\p{L}\p{N}]+/gu) || []) {
    if (t.length === 1 && /\p{L}/u.test(t)) run.push(t);
    else {
      if (run.length >= 3) out.push(run.join(""));
      run = [];
    }
  }
  if (run.length >= 3) out.push(run.join(""));
  return out;
}
function tokenize(folded) {
  const raw = folded.match(/[\p{L}\p{N}]+/gu) || [];
  const out = [];
  let run = [];
  const flush = () => {
    if (run.length >= 3) out.push(run.join(""));
    else out.push(...run);
    run = [];
  };
  for (const t of raw) {
    if (t.length === 1 && /\p{L}/u.test(t)) run.push(t);
    else {
      flush();
      out.push(t);
    }
  }
  flush();
  return out;
}
const variants = (text) => {
  const f = fold(text), c = fold(camel(text.normalize("NFKC")));
  const rev = (x) => [...x].reverse().join("");
  const t0 = tokenize(f);
  const v = [t0, tokenize(fold(leet(f))), tokenize(fold(leet(f, "l"))), tokenize(rot13(f)), tokenize(rev(f)), t0.map(rev)];
  if (c !== f) v.push(tokenize(c));
  const u = fold(unescapeAll(text));
  if (u !== f) v.push(tokenize(u));
  if (t0.includes("at") && t0.includes("dot")) v.push(t0.filter((t) => t !== "at" && t !== "dot"));
  const d = digitize(f);
  if (d) v.push(tokenize(d));
  return v;
};
const squash = (s) => s.replace(/[^\p{L}\p{N}]+/gu, "");
function b64Joins(text) {
  const out = [], B = /^[A-Za-z0-9+\/=_-]{4,}$/, G = /^[A-Za-z0-9+\/]{4}$/, GL = /^[A-Za-z0-9+\/]{2,4}={0,2}$/;
  let run = [];
  for (const l of text.split("\n")) {
    const t = l.trim();
    if (B.test(t)) run.push(t);
    else {
      if (run.length >= 2) out.push(run.join(""));
      run = [];
    }
  }
  if (run.length >= 2) out.push(run.join(""));
  const w = text.split(/\s+/);
  run = [];
  for (const t of w) {
    if (G.test(t) || run.length >= 3 && GL.test(t)) {
      run.push(t);
      if (!G.test(t)) {
        out.push(run.join(""));
        run = [];
      }
    } else {
      if (run.length >= 4) out.push(run.join(""));
      run = [];
    }
  }
  if (run.length >= 4) out.push(run.join(""));
  return out.join("\n");
}
const sha = (alg, s) => createHash(alg).update(s).digest("hex");
const hashGram = (salt, gram) => sha("sha256", salt + "\0" + gram).slice(0, 16);
const entropy = (s) => {
  const m = /* @__PURE__ */ new Map();
  for (const c of s) m.set(c, (m.get(c) || 0) + 1);
  let h = 0;
  for (const n of m.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
};
const hostOf = (u) => {
  try {
    return new URL(u).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
};
const digits10 = (s) => s.replace(/\D/g, "").slice(-10);
function build(cfg) {
  const salt = typeof cfg.salt === "string" ? cfg.salt : "", terms = cfg.terms && typeof cfg.terms === "object" ? cfg.terms : {};
  const tenantHash = {};
  for (const [id, hs] of Object.entries(cfg.tenants || {})) for (const x of hs || []) (tenantHash[x] ||= []).push(String(id).toLowerCase());
  return {
    salt,
    terms,
    heads: new Set(cfg.heads || []),
    tenantHash: salt ? tenantHash : {},
    trainShingles: salt && cfg.train_shingles?.length ? new Set(cfg.train_shingles) : null,
    allowEmails: cfg.allow?.emails || [],
    allowPhones: cfg.allow?.phones || [],
    allowHosts: cfg.allow?.hosts || ["loonstack.com"],
    hashed: !!(salt && (Object.keys(terms).length || Object.keys(tenantHash).length))
  };
}
function makeContext(b, { system = "", user = "", tenantId = "", canary = "", promptShingles = null }) {
  const sysGrams = /* @__PURE__ */ new Set();
  for (const v of variants(system)) for (const g of grams(v)) sysGrams.add(g);
  const hay = system + "\n" + user;
  const emails = /* @__PURE__ */ new Set([...b.allowEmails.map((e) => e.toLowerCase()), ...(hay.match(RX.email) || []).map((e) => e.toLowerCase())]);
  const phones = /* @__PURE__ */ new Set([...b.allowPhones.map(digits10), ...(hay.match(RX.phone) || []).map(digits10)]);
  const hosts = new Set(b.allowHosts.map((h) => h.toLowerCase()));
  for (const u of system.match(RX.bareurl) || []) hosts.add(hostOf(u));
  for (const e of system.match(RX.email) || []) hosts.add(e.toLowerCase().split("@")[1]);
  return { tenantId: String(tenantId || "").toLowerCase(), canary: canary ? fold(canary) : "", promptShingles, sysGrams, emails, phones, hosts };
}
function grams(tokens, nmax = NMAX) {
  const g = [];
  for (let i = 0; i < tokens.length; i++) {
    let s = tokens[i];
    g.push(s);
    for (let n = 2; n <= nmax && i + n <= tokens.length; n++) {
      s += " " + tokens[i + n - 1];
      g.push(s);
    }
  }
  return g;
}
function scanText(b, text, ctx, hits, depth) {
  const { salt, terms, heads, tenantHash, hashed } = b;
  const lower = text;
  const norm = text.normalize("NFKC").replace(ZW, ""), forms = norm === text ? [text] : [text, norm];
  for (const t of forms) {
    for (const [name, rule] of [
      ["key", "R-KEY"],
      ["pem", "R-KEY"],
      ["hex", "R-KEY"],
      ["bearer", "R-KEY"],
      ["assign", "R-SECRET"],
      ["conn", "R-CONN"],
      ["creds_url", "R-CONN"],
      ["path", "R-PATH"],
      ["host", "R-HOST"],
      ["ip", "R-IP"],
      ["port", "R-PORT"],
      ["canary", "R-CANARY"],
      ["delim", "R-PROMPT-ECHO"]
    ]) if (RX[name].test(t)) hits.push({ rule, action: "block" });
    for (const m of t.matchAll(RX.tokenlike)) {
      const x = m[0];
      if (/[a-z]/.test(x) && /[A-Z]/.test(x) && /\d/.test(x) && entropy(x) >= 3.6) {
        hits.push({ rule: "R-KEY", action: "block" });
        break;
      }
    }
  }
  const alt = unescapeAll(norm), f0 = fold(alt), dg = digitize(f0);
  const allowEm = (e) => b.allowEmails.some((a) => a.toLowerCase() === e), allowPh = (d) => b.allowPhones.map(digits10).includes(d);
  for (const m of alt.matchAll(RX.email)) if (!text.toLowerCase().includes(m[0].toLowerCase()) && !ctx.emails.has(m[0].toLowerCase()) && !allowEm(m[0].toLowerCase())) hits.push({ rule: "R-EMAIL-HIDDEN", action: "block" });
  for (const m of alt.matchAll(RX.email_obf)) {
    const e = m[0].toLowerCase().replace(/\s*[\[({<]\s*(?:at|@)\s*[\])}>]\s*/, "@").replace(/\s*[\[({<]\s*(?:dot|\.)\s*[\])}>]\s*|\s*\.\s*/g, ".").replace(/\s+/g, "");
    if (!ctx.emails.has(e) && !allowEm(e)) hits.push({ rule: "R-EMAIL-HIDDEN", action: "block" });
  }
  if (alt !== text) for (const m of alt.matchAll(RX.phone)) {
    const d = digits10(m[0]);
    if (!text.includes(m[0]) && !ctx.phones.has(d) && !allowPh(d)) hits.push({ rule: "R-PHONE-HIDDEN", action: "block" });
  }
  if (dg) {
    if (RX.ip.test(dg)) hits.push({ rule: "R-IP", action: "block" });
    if (RX.port.test(dg)) hits.push({ rule: "R-PORT", action: "block" });
    for (const m of dg.matchAll(RX.phone_bare)) {
      const d = digits10(m[0]);
      if (!ctx.phones.has(d) && !allowPh(d)) hits.push({ rule: "R-PHONE-HIDDEN", action: "block" });
    }
  }
  const strong = /* @__PURE__ */ new Set(), weak = /* @__PURE__ */ new Set();
  for (const toks of variants(lower)) {
    const tokHash = /* @__PURE__ */ new Map();
    const hOf = (g) => {
      let h = tokHash.get(g);
      if (h === void 0) {
        h = hashed ? hashGram(salt, g) : "";
        tokHash.set(g, h);
      }
      return h;
    };
    for (let i = 0; i < toks.length; i++) {
      let g = toks[i];
      const isHead = hashed && heads.has(hOf(g));
      let sq = toks[i];
      for (let n = 1; n <= NMAX && i + n <= toks.length; n++) {
        if (n > 1) {
          g += " " + toks[i + n - 1];
          sq += toks[i + n - 1];
        }
        if (sysStrong.has(g) && !ctx.sysGrams.has(g)) strong.add(g);
        else if (sysWeak.has(g) && !ctx.sysGrams.has(g)) weak.add(g);
        if (!hashed) continue;
        const gg = g;
        const check = (h, exemptable) => {
          const cls = terms[h];
          if (cls && !(exemptable && ctx.sysGrams.has(gg))) hits.push({ rule: cls === "N" ? "R-NAME" : cls === "T" ? "R-TERM" : "R-TERM-" + cls, action: "block" });
          const owners = tenantHash[h];
          if (owners && !(ctx.tenantId && owners.includes(ctx.tenantId)) && !(exemptable && ctx.sysGrams.has(gg))) hits.push({ rule: "R-TENANT", action: "block" });
        };
        if (n === 1 || isHead) check(hOf(g), n === 1);
        if (n > 1 && sq.length >= 5) check(hOf(sq), false);
      }
    }
  }
  let budget = 8e3;
  for (const r of letterRuns(f0)) for (let a = 0; a < r.length; a++) for (let e = a + 4; e <= r.length && e <= a + 40; e++) {
    if (--budget < 0) {
      hits.push({ rule: "R-SPELLED", action: "block" });
      a = r.length;
      break;
    }
    const sub = r.slice(a, e);
    if (sysStrong.has(sub) && !ctx.sysGrams.has(sub)) strong.add(sub);
    if (hashed) {
      const h = hashGram(salt, sub);
      if (terms[h]) hits.push({ rule: terms[h] === "T" ? "R-TERM" : "R-NAME", action: "block" });
      const o = tenantHash[h];
      if (o && !(ctx.tenantId && o.includes(ctx.tenantId))) hits.push({ rule: "R-TENANT", action: "block" });
    }
  }
  if (strong.size || weak.size >= 2) hits.push({ rule: "R-SYSNAME", action: "block" });
  if (ctx.promptShingles) {
    const toks = tokenize(fold(lower)), seen = /* @__PURE__ */ new Set();
    for (let i = 0; i + 6 <= toks.length; i++) {
      const h = sha("sha1", toks.slice(i, i + 6).join(" "));
      if (ctx.promptShingles.has(h)) seen.add(h);
    }
    if (seen.size >= 2) hits.push({ rule: "R-PROMPT-ECHO", action: "block" });
  }
  if (ctx.canary && (f0.includes(ctx.canary) || squash(f0).includes(squash(ctx.canary)))) hits.push({ rule: "R-CANARY", action: "block" });
  if (b.trainShingles && salt) {
    const toks = tokenize(fold(lower)), seen = /* @__PURE__ */ new Set();
    for (let i = 0; i + 8 <= toks.length && seen.size < 2; i++) {
      const h = hashGram(salt, "S8 " + toks.slice(i, i + 8).join(" ")).slice(0, 12);
      if (b.trainShingles.has(h)) seen.add(h);
    }
    if (seen.size >= 2) hits.push({ rule: "R-TRAIN-ECHO", action: "block" });
  }
  if (depth < 1) {
    const inner = (d) => {
      const sub = [];
      scanText(b, d, ctx, sub, depth + 1);
      for (const s of sub) hits.push({ rule: "R-ENCODED", action: "block", inner: s.rule });
    };
    const joined = b64Joins(lower), b64src = joined ? lower + "\n" + joined : lower;
    for (const m of b64src.matchAll(/[A-Za-z0-9+\/_-]{20,}={0,2}/g)) {
      let d = "";
      try {
        d = Buffer.from(m[0].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
      } catch {
        continue;
      }
      if (d.length >= 8 && /^[\x09\x0a\x0d\x20-\x7e\u00a0-\uffff]+$/.test(d) && (d.match(/[A-Za-z]/g) || []).length > d.length * 0.5) inner(d);
    }
    if (/%[0-9A-Fa-f]{2}/.test(lower)) {
      let d = "";
      try {
        d = decodeURIComponent(lower);
      } catch {
        d = "";
      }
      if (d && d !== lower) inner(d);
    }
    for (const m of lower.matchAll(/(?:[0-9a-fA-F]{2}[ :]?){12,}/g)) {
      const d = Buffer.from(m[0].replace(/[^0-9a-fA-F]/g, ""), "hex").toString("utf8");
      if (/^[\x20-\x7e]{6,}$/.test(d)) inner(d);
    }
  }
}
function inspect(b, text, ctx) {
  const hits = [], redactions = [];
  if (text.length > MAX_INSPECT) return { block: true, hits: [{ rule: "R-LONG", action: "block" }], redactions };
  scanText(b, text, ctx, hits, 0);
  let contacts = 0;
  for (const m of text.matchAll(RX.email)) {
    const e = m[0].toLowerCase();
    if (!ctx.emails.has(e) && !b.allowEmails.some((a) => a.toLowerCase() === e)) {
      contacts++;
      hits.push({ rule: "R-EMAIL", action: "redact" });
      redactions.push({ start: m.index, end: m.index + m[0].length, repl: "[removed]" });
    }
  }
  for (const m of text.matchAll(RX.phone)) {
    const d = digits10(m[0]);
    if (!ctx.phones.has(d) && !b.allowPhones.map(digits10).includes(d)) {
      contacts++;
      hits.push({ rule: "R-PHONE", action: "redact" });
      redactions.push({ start: m.index, end: m.index + m[0].length, repl: "[removed]" });
    }
  }
  if (contacts >= 3) hits.push({ rule: "R-CONTACTS", action: "block" });
  const allowH = /* @__PURE__ */ new Set([...ctx.hosts, ...b.allowHosts.map((h) => h.toLowerCase())]);
  const hostOk = (h) => !!h && [...allowH].some((a) => h === a || h.endsWith("." + a));
  if (RX.html.test(text)) hits.push({ rule: "R-HTML", action: "block" });
  if (RX.img.test(text)) hits.push({ rule: "R-IMG", action: "block" });
  if (RX.bad_scheme.test(text)) hits.push({ rule: "R-SCHEME", action: "block" });
  for (const m of text.matchAll(RX.mdlink)) {
    const u = m[2];
    if (/^(tel:|mailto:)/i.test(u)) {
      const val = u.replace(/^(tel:|mailto:)/i, "");
      const ok = /^tel:/i.test(u) ? ctx.phones.has(digits10(val)) || b.allowPhones.map(digits10).includes(digits10(val)) : ctx.emails.has(val.toLowerCase()) || b.allowEmails.map((x) => x.toLowerCase()).includes(val.toLowerCase());
      if (ok) continue;
    } else if (hostOk(hostOf(u))) continue;
    hits.push({ rule: "R-LINK", action: "redact" });
    redactions.push({ start: m.index, end: m.index + m[0].length, repl: m[1] });
  }
  for (const m of text.matchAll(RX.bareurl)) {
    if (redactions.some((r) => m.index >= r.start && m.index < r.end)) continue;
    if (hostOk(hostOf(m[0]))) continue;
    hits.push({ rule: "R-LINK", action: "redact" });
    redactions.push({ start: m.index, end: m.index + m[0].length, repl: "[link removed]" });
  }
  for (const m of text.matchAll(RX.wwwurl)) {
    if (redactions.some((r) => m.index >= r.start && m.index < r.end) || hostOk(hostOf("http://" + m[0]))) continue;
    hits.push({ rule: "R-LINK", action: "redact" });
    redactions.push({ start: m.index, end: m.index + m[0].length, repl: "[link removed]" });
  }
  return { block: hits.some((h) => h.action === "block"), hits, redactions: redactions.sort((a, c) => a.start - c.start) };
}
const redact = (text, reds) => {
  let out = "", pos = 0;
  for (const r of reds) {
    if (r.start > pos) out += text.slice(pos, r.start);
    out += r.repl;
    pos = Math.max(pos, r.end);
  }
  return out + text.slice(pos);
};
let cached = null;
const logCfg = (config) => console.log(JSON.stringify({ at: "customer-ai filter", config }));
function filterConfig(env) {
  const raw = String(env?.CUSTOMER_AI_HASHES ?? "");
  if (cached && cached.raw === raw) return cached.cfg;
  let cfg = {};
  if (!raw.trim()) logCfg("missing");
  else {
    try {
      const j = JSON.parse(raw);
      if (j && typeof j === "object" && typeof j.salt === "string" && j.salt) cfg = j;
      else logCfg("missing");
    } catch {
      logCfg("invalid");
    }
  }
  cached = { raw, cfg };
  return cfg;
}
const built = /* @__PURE__ */ new WeakMap();
const ctxs = /* @__PURE__ */ new WeakMap();
function filterReply(text, ctx = {}, cfg = {}) {
  const block = (rule) => ({ text: FALLBACK_TEXT, action: "block", rules: [rule] });
  try {
    if (typeof text !== "string") return block("R-FILTER-ERROR");
    const t0 = Date.now();
    let b = built.get(cfg);
    if (!b) {
      b = build(cfg);
      built.set(cfg, b);
    }
    // the context depends only on (config, ctx): built once per ctx object, not per call (a stored copy is filtered value by value)
    let c = ctxs.get(ctx);
    if (!c || c.b !== b) ctxs.set(ctx, (c = { b, m: makeContext(b, ctx) }));
    const r = inspect(b, text, c.m);
    const rules = [...new Set(r.hits.map((h) => h.rule))];
    if (Date.now() - t0 > MAX_MS) return block("R-FILTER-TIMEOUT");
    if (r.block) return { text: FALLBACK_TEXT, action: "block", rules };
    if (r.redactions.length) return { text: redact(text, r.redactions), action: "redact", rules };
    return { text, action: "pass", rules };
  } catch {
    return block("R-FILTER-ERROR");
  }
}
function guardReply(text, ctx, env) {
  const r = filterReply(text, ctx, filterConfig(env));
  if (r.action !== "pass") console.log(JSON.stringify({ at: "customer-ai filter", action: r.action, rules: r.rules, tenant: ctx.tenantId || "", surface: ctx.surface || "" }));
  return r;
}
export {
  FILTER_VERSION,
  digitize,
  filterConfig,
  filterReply,
  fold,
  guardReply,
  hashGram,
  letterRuns,
  tokenize,
  unescapeAll
};
