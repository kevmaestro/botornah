/* Bot or Nah AI order and budgets (worker/src/local-ai.js): own AI server, then Workers AI under the shared daily
   hard stop, then Kevin's Anthropic key inside the $80 monthly cap. The usage store is the real D1 SQL on
   node:sqlite. Run: npm test */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { aiRoute, waiRun, anthropicRun, budgetAlerts, waiUsed } from '../worker/src/local-ai.js';

function d1() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE ai_usage (period TEXT NOT NULL, key TEXT NOT NULL, n REAL NOT NULL DEFAULT 0, updated INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (period, key))');
  return {
    raw: db,
    prepare: (sql) => ({ bind: (...a) => ({ first: async () => db.prepare(sql).get(...a) ?? null, run: async () => db.prepare(sql).run(...a) }) }),
  };
}
const today = 'd:' + new Date().toISOString().slice(0, 10);
const month = 'm:' + new Date().toISOString().slice(0, 7);
const val = (db, p, k) => db.raw.prepare('SELECT n FROM ai_usage WHERE period = ? AND key = ?').get(p, k)?.n ?? 0;
const cost = (m, i, o) => (i * 26668 + o * 204805) / 1e6;
const body = { messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hello' }], max_tokens: 100 };
const fakeAi = (fail) => ({ runs: 0, async run() { this.runs++; if (fail) throw new Error('3036 daily free allocation'); return { response: 'WAI', usage: { prompt_tokens: 10, completion_tokens: 10 } }; } });
const claude = async (url, init) => {
  assert.equal(url, 'https://api.anthropic.com/v1/messages');
  const b = JSON.parse(init.body);
  assert.equal(b.model, 'claude-haiku-5-5');
  assert.ok(b.system.includes('sys'));   // reverse and kit arrive wrapped in the platform rules (test/local-ai-filter.test.mjs), direct calls arrive as written
  assert.ok(!('temperature' in b));
  return Response.json({ content: [{ type: 'text', text: 'ANSWER' }], usage: { input_tokens: 1_000_000, output_tokens: 0 } });
};

test('Workers AI hard stop: refused before the call once the shared count would pass the limit', async () => {
  const db = d1(), AI = fakeAi();
  const env = { AI, AI_USAGE: db, WAI_DAILY_LIMIT: '9000' };
  db.raw.prepare('INSERT INTO ai_usage VALUES (?, ?, ?, 0)').run(today, 'wai', 8990); // the chatbot used most of it
  await assert.rejects(waiRun(env, '@cf/meta/llama-3.3-70b-instruct-fp8-fast', body, 9900, cost), (e) => e.aiCap === true);
  assert.equal(AI.runs, 0);
  assert.equal(val(db, today, 'wai'), 8990);
  assert.equal(await waiUsed(env), 8990);
});

test('Workers AI reservation is trued up to real usage; no store means no Workers AI', async () => {
  const db = d1(), AI = fakeAi();
  const r = await waiRun({ AI, AI_USAGE: db }, 'm', body, 9000, cost);
  assert.equal(r.response, 'WAI');
  assert.equal(val(db, today, 'wai'), Math.ceil(cost('m', 10, 10)));
  await assert.rejects(waiRun({ AI }, 'm', body, 9000, cost), (e) => e.aiCap === true);
});

test('fallthrough: local off -> Workers AI -> Anthropic (allowed kinds only)', async () => {
  const db = d1();
  const viaCf = (env, m, b, lim) => waiRun(env, m, b, lim, cost);
  const env = { AI: fakeAi(true), AI_USAGE: db, ANTHROPIC_API_KEY: 'sk-test' };
  const orig = globalThis.fetch;
  globalThis.fetch = claude;
  try {
    const r = await aiRoute(env, 'm', body, 9000, { kind: 'reverse' }, viaCf);
    assert.equal(r.__via, 'anthropic');
    assert.equal(r.response, 'ANSWER');   // the reply filter blocks a reply that names the model vendor, so the mock must not
    assert.ok(Math.abs(val(db, month, 'anthropic_usd') - 0.10) < 1e-9);
    // Tool tests never go to Anthropic: the Workers AI error comes back.
    await assert.rejects(aiRoute(env, 'm', body, 9000, { kind: 'test', bg: 1 }, viaCf), /3036/);
    // Workers AI healthy: Anthropic not used.
    const ok = await aiRoute({ ...env, AI: fakeAi() }, 'm', body, 9000, { kind: 'reverse' }, viaCf);
    assert.equal(ok.response, 'WAI');
  } finally { globalThis.fetch = orig; }
});

test('Anthropic: $80 monthly cap shared by all Workers, and Bot or Nah daily budget', async () => {
  const db = d1();
  const env = { AI_USAGE: db, ANTHROPIC_API_KEY: 'sk-test' };
  db.raw.prepare('INSERT INTO ai_usage VALUES (?, ?, ?, 0)').run(month, 'anthropic_usd', 79.99999);
  assert.equal(await anthropicRun(env, 'reverse', body, claude), null, 'cap reached');
  db.raw.prepare('UPDATE ai_usage SET n = 10 WHERE key = ?').run('anthropic_usd');
  const e2 = { ...env, ANTHROPIC_SCOPE_DAILY_USD: '0.15' };
  assert.equal((await anthropicRun(e2, 'kit', body, claude)).__via, 'anthropic');   // $0.10 today
  assert.equal((await anthropicRun(e2, 'kit', body, claude)).__via, 'anthropic');   // fits before, $0.20 after
  assert.equal(await anthropicRun(e2, 'kit', body, claude), null, 'Bot or Nah daily budget used');
  assert.equal(await anthropicRun({ ...env, ANTHROPIC_API_KEY: '' }, 'kit', body, claude), null);
});

test('budget alerts: one email at 80% and one at 100%', async () => {
  const db = d1(), sent = [];
  const env = { AI_USAGE: db };
  const send = async (m) => { sent.push(m); return true; };
  db.raw.prepare('INSERT INTO ai_usage VALUES (?, ?, ?, 0)').run(month, 'anthropic_usd', 50);
  await budgetAlerts(env, send);
  assert.equal(sent.length, 0);
  db.raw.prepare('UPDATE ai_usage SET n = 65 WHERE key = ?').run('anthropic_usd');
  await budgetAlerts(env, send); await budgetAlerts(env, send);
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /80% of \$80/);
  assert.equal(sent[0].to, 'kevin@loonstack.com');
  db.raw.prepare('UPDATE ai_usage SET n = 79.99 WHERE key = ?').run('anthropic_usd');
  await budgetAlerts(env, send); await budgetAlerts(env, send);
  assert.equal(sent.length, 2);
  assert.match(sent[1].subject, /100%/);
});
