// node --test   (no dependencies; fetch and the pause are stubbed, nothing leaves the machine)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { check, selectSites, syncIssues, pushStatus, pushRefusal, afterChecks } from "./check.mjs";

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// Replies in order; records each call and each pause.
function stub(...replies) {
  const calls = [];
  const waits = [];
  const fetch = async (url) => {
    calls.push(url);
    const next = replies[Math.min(calls.length, replies.length) - 1];
    if (next instanceof Error) throw next;
    return next();
  };
  return { calls, waits, deps: { fetch, wait: async (ms) => void waits.push(ms) } };
}

const arete = { name: "ARETE", url: "https://arete.example/api/health", expect: "200" };

test("a cold-start 503 followed by 200 counts as up, after one retry", async () => {
  const s = stub(() => json(503, { status: "error" }), () => json(200, { status: "ok", database: "ok" }));
  const r = await check(arete, s.deps);
  assert.equal(r.up, true);
  assert.equal(r.attempts, 2);
  assert.equal(s.calls.length, 2);
  assert.deepEqual(s.waits, [20_000]);
});

test("a network error followed by 200 counts as up", async () => {
  const s = stub(new TypeError("fetch failed"), () => json(200, { status: "ok" }));
  const r = await check(arete, s.deps);
  assert.equal(r.up, true);
  assert.equal(r.attempts, 2);
});

test("retries are bounded: always 503 means down after exactly three tries", async () => {
  const s = stub(() => json(503, { status: "error" }));
  const r = await check(arete, s.deps);
  assert.equal(r.up, false);
  assert.equal(r.why, "HTTP 503");
  assert.equal(r.attempts, 3);
  assert.equal(s.calls.length, 3);
  assert.deepEqual(s.waits, [20_000, 20_000]);
});

test("an up site is tried once and never paused", async () => {
  const s = stub(() => json(200, { ok: true }));
  const r = await check({ name: "kit", url: "https://kit.example/api/health", expect: "ok" }, s.deps);
  assert.equal(r.up, true);
  assert.equal(r.attempts, 1);
  assert.deepEqual(s.waits, []);
});

test('ARETE\'s body {status:"ok"} passes "200" but would fail "ok", hence "200"', async () => {
  const body = () => json(200, { status: "ok", database: "ok", commit: "8de820b" });
  assert.equal((await check(arete, stub(body).deps)).up, true);
  const asOk = await check({ ...arete, expect: "ok" }, stub(body).deps);
  assert.equal(asOk.up, false);
});

test("sites.json probes ARETE's /api/health with expect 200", () => {
  const sites = JSON.parse(readFileSync(new URL("./sites.json", import.meta.url), "utf8"));
  const entry = sites.find((s) => s.name === "ARETE");
  assert.ok(entry);
  assert.equal(entry.url, "https://arete-ashen.vercel.app/api/health");
  assert.equal(entry.expect, "200");
});

const deep = { name: "RLWC (live, database)", url: "https://rlwc.example/api/health?db=1", expect: "db" };

test('"db" passes only {ok:true, database:"up"}', async () => {
  const r = await check(deep, stub(() => json(200, { ok: true, database: "up", ms: 8 })).deps);
  assert.equal(r.up, true);
  assert.equal(r.attempts, 1);
});

test('"db" fails the shallow reply {database:"not checked"}, so an ignored ?db=1 never passes as green', async () => {
  const r = await check(deep, stub(() => json(200, { ok: true, database: "not checked" })).deps);
  assert.equal(r.up, false);
  assert.match(r.why, /not checked/);
  assert.equal(r.attempts, 3);
});

test('"db": a database outage (503 {ok:false, database:"down"}) is down after three tries', async () => {
  const s = stub(() => json(503, { ok: false, database: "down" }));
  const r = await check(deep, s.deps);
  assert.equal(r.up, false);
  assert.match(r.why, /HTTP 503.*down/);
  assert.equal(s.calls.length, 3);
});

test("sites.json has a database probe (?db=1, expect db) for RLWC and AOII, live and review", () => {
  const sites = JSON.parse(readFileSync(new URL("./sites.json", import.meta.url), "utf8"));
  for (const url of [
    "https://rlwc.org.uk/api/health?db=1",
    "https://rlwc-review.vercel.app/api/health?db=1",
    "https://theacademyofinfluenceinternational.com/api/health?db=1",
    "https://aoii-review.vercel.app/api/health?db=1",
  ]) {
    const entry = sites.find((s) => s.url === url);
    assert.ok(entry, `missing ${url}`);
    assert.equal(entry.expect, "db");
  }
  for (const s of sites) assert.ok(["ok", "200", "db"].includes(s.expect), `${s.name}: unknown expect ${s.expect}`);
  assert.equal(new Set(sites.map((s) => s.name)).size, sites.length, "site names must be unique (they key the down issues)");
});

test('"db" fails {ok:true} with no database field', async () => {
  const r = await check(deep, stub(() => json(200, { ok: true })).deps);
  assert.equal(r.up, false);
});

test('"db" fails 200 {ok:false, database:"up"}', async () => {
  const r = await check(deep, stub(() => json(200, { ok: false, database: "up" })).deps);
  assert.equal(r.up, false);
});

const plain = { name: "RLWC (live)", url: "https://rlwc.example/api/health", expect: "ok" };
const flat = { name: "African Base", url: "https://ab.example/", expect: "200" };

test("--only db keeps only db sites; --skip db keeps the rest; no flag keeps all", () => {
  const all = [plain, deep, flat];
  assert.deepEqual(selectSites(all, ["--only", "db"]), [deep]);
  assert.deepEqual(selectSites(all, ["--skip", "db"]), [plain, flat]);
  assert.deepEqual(selectSites(all, []), all);
  assert.throws(() => selectSites(all, ["--only"]), /--only needs/);
});

// Records every GitHub call; answers with an empty object.
function ghStub() {
  const calls = [];
  return { calls, gh: async (path, init = {}) => (calls.push({ path, method: init.method ?? "GET", body: init.body && JSON.parse(init.body) }), {}) };
}
const issue = (number, name) => ({ number, title: `DOWN: ${name}`, created_at: "2026-11-02T05:00:00Z" });

test("a --skip db run never closes or opens a db-site issue", async () => {
  const open = [issue(7, deep.name)];
  const { calls, gh } = ghStub();
  // RLWC plain is up, African Base is down; the db site was not checked in this run.
  await syncIssues([{ ...plain, up: true, ms: 5 }, { ...flat, up: false, why: "HTTP 500" }], open, gh);
  assert.ok(!calls.some((c) => c.path.startsWith("/issues/7")), "touched the db-site issue");
  assert.ok(!calls.some((c) => c.body?.title === `DOWN: ${deep.name}`), "opened a db-site issue");
  assert.deepEqual(calls.map((c) => c.body?.title).filter(Boolean), ["DOWN: African Base"]);
});

test("an --only db run never closes or opens a plain-site issue", async () => {
  const open = [issue(8, plain.name), issue(9, deep.name)];
  const { calls, gh } = ghStub();
  await syncIssues([{ ...deep, up: true, ms: 5 }], open, gh);
  assert.ok(!calls.some((c) => c.path.startsWith("/issues/8")), "touched the plain-site issue");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), ["POST /issues/9/comments", "PATCH /issues/9"]);
});

test("a db site that is down and already has an issue gets no second issue", async () => {
  const { calls, gh } = ghStub();
  await syncIssues([{ ...deep, up: false, why: "HTTP 503" }], [issue(9, deep.name)], gh);
  assert.deepEqual(calls, []);
});

// --- pushStatus: each result sent to a site's own status page (14b6345) ---

const SECRET = "test-only-push-secret-0489"; // a made-up value; asserted never to reach the log
const aevis = {
  name: "AEVIS Care Systems (live)",
  url: "https://app.aeviscaresystems.com/api/health",
  expect: "ok",
  statusPush: "https://app.aeviscaresystems.com/status/push",
  statusPushSecretEnv: "AEVIS_STATUS_PUSH_SECRET",
};
const fixedNow = () => new Date("2026-12-01T03:00:00Z");

// Records every push request; answers with the given reply (a Response factory or an Error to throw).
function pushStub(reply = () => new Response(null, { status: 204 })) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    if (reply instanceof Error) throw reply;
    return reply();
  };
  return { calls, fetch };
}

// Captures console.log for one test; returns everything logged as one string.
function captureLog(t) {
  const lines = [];
  t.mock.method(console, "log", (...args) => void lines.push(args.join(" ")));
  return () => lines.join("\n");
}

test("pushStatus: no fetch when the secret env var is unset", async (t) => {
  const log = captureLog(t);
  const s = pushStub();
  const sent = await pushStatus([{ ...aevis, up: true, ms: 40, httpStatus: 200 }], { env: {}, fetch: s.fetch, now: fixedNow });
  assert.equal(s.calls.length, 0);
  assert.deepEqual(sent, []);
  assert.match(log(), /skipped.*AEVIS_STATUS_PUSH_SECRET not set/);
});

test("pushStatus: no fetch when the secret env var is empty", async (t) => {
  captureLog(t);
  const s = pushStub();
  const sent = await pushStatus([{ ...aevis, up: true, ms: 40, httpStatus: 200 }], { env: { AEVIS_STATUS_PUSH_SECRET: "" }, fetch: s.fetch, now: fixedNow });
  assert.equal(s.calls.length, 0);
  assert.deepEqual(sent, []);
});

test("pushStatus: sites without statusPush are never pushed, whatever the env holds", async (t) => {
  captureLog(t);
  const s = pushStub();
  await pushStatus([{ ...plain, up: true, ms: 5, httpStatus: 200 }], { env: { AEVIS_STATUS_PUSH_SECRET: SECRET }, fetch: s.fetch, now: fixedNow });
  assert.equal(s.calls.length, 0);
});

test("pushStatus: success posts JSON with the Bearer secret to the statusPush URL", async (t) => {
  const log = captureLog(t);
  const s = pushStub();
  const sent = await pushStatus([{ ...aevis, up: true, ms: 40, httpStatus: 200, commit: "abc1234" }], { env: { AEVIS_STATUS_PUSH_SECRET: SECRET }, fetch: s.fetch, now: fixedNow });
  assert.equal(s.calls.length, 1);
  const { url, init } = s.calls[0];
  assert.equal(url, aevis.statusPush);
  assert.equal(init.method, "POST");
  assert.equal(init.headers.authorization, `Bearer ${SECRET}`);
  assert.equal(init.headers["content-type"], "application/json");
  assert.ok(init.signal instanceof AbortSignal, "push has a timeout");
  assert.deepEqual(JSON.parse(init.body), { ok: true, httpStatus: 200, ms: 40, checkedAt: "2026-12-01T03:00:00.000Z", source: "tekton-uptime", commit: "abc1234" });
  assert.deepEqual(sent, [{ name: aevis.name, status: 204 }]);
  assert.ok(!log().includes(SECRET), "secret printed to the log");
});

test("pushStatus: a down result is pushed as ok:false with httpStatus 0 when there was no answer, and no commit", async (t) => {
  captureLog(t);
  const s = pushStub();
  await pushStatus([{ ...aevis, up: false, why: "no answer within 25 seconds", ms: 25000 }], { env: { AEVIS_STATUS_PUSH_SECRET: SECRET }, fetch: s.fetch, now: fixedNow });
  assert.deepEqual(JSON.parse(s.calls[0].init.body), { ok: false, httpStatus: 0, ms: 25000, checkedAt: "2026-12-01T03:00:00.000Z", source: "tekton-uptime" });
});

test("pushStatus: a non-2xx answer is logged, does not throw, does not change the result, and never logs the secret", async (t) => {
  const log = captureLog(t);
  const s = pushStub(() => new Response("unauthorised", { status: 401 }));
  const results = [{ ...aevis, up: true, ms: 40, httpStatus: 200 }, { ...plain, up: false, why: "HTTP 500", ms: 9 }];
  const before = structuredClone(results);
  const sent = await pushStatus(results, { env: { AEVIS_STATUS_PUSH_SECRET: SECRET }, fetch: s.fetch, now: fixedNow });
  assert.deepEqual(sent, [{ name: aevis.name, status: 401 }]);
  assert.deepEqual(results, before, "push changed a check result");
  assert.match(log(), /status push for AEVIS.*HTTP 401/);
  assert.ok(!log().includes(SECRET), "secret printed to the log");
});

test("pushStatus: a network error is logged, does not throw, does not change the result, and later sites still push", async (t) => {
  const log = captureLog(t);
  let n = 0;
  const calls = [];
  const fetch = async (url, init) => {
    calls.push(url);
    if (n++ === 0) throw new TypeError(`fetch failed (Authorization: Bearer ${SECRET})`); // worst case: the error echoes the header
    return new Response(null, { status: 204 });
  };
  const second = { ...aevis, name: "Second" }; // same allowed host; a second result, e.g. another probe of the same app
  const results = [{ ...aevis, up: false, why: "HTTP 503", ms: 7, httpStatus: 503 }, { ...second, up: true, ms: 3, httpStatus: 200 }];
  const before = structuredClone(results);
  const sent = await pushStatus(results, { env: { AEVIS_STATUS_PUSH_SECRET: SECRET }, fetch, now: fixedNow });
  assert.equal(calls.length, 2, "the second site was not pushed after the first failed");
  assert.deepEqual(sent, [{ name: aevis.name, status: 0 }, { name: "Second", status: 204 }]);
  assert.deepEqual(results, before, "push changed a check result");
  assert.match(log(), /status push for AEVIS.*failed/);
  assert.ok(!log().includes(SECRET), "secret printed to the log");
});

// --- statusPush allow-list: a sites.json entry must not be able to send any runner secret anywhere ---

test("pushRefusal accepts the AEVIS entry shape", () => {
  assert.equal(pushRefusal(aevis), null);
});

for (const [label, env] of [
  ["GITHUB_TOKEN", "GITHUB_TOKEN"],
  ["an ACTIONS_ runtime token", "ACTIONS_RUNTIME_TOKEN"],
  ["a reserved ACTIONS_ prefix even with the right suffix", "ACTIONS_X_STATUS_PUSH_SECRET"],
  ["a well-formed name with no host in the allow map", "OTHER_STATUS_PUSH_SECRET"],
  ["a reserved GITHUB_ prefix even with the right suffix", "GITHUB_STATUS_PUSH_SECRET"],
  ["a reserved RUNNER_ prefix", "RUNNER_STATUS_PUSH_SECRET"],
  ["lowercase", "aevis_status_push_secret"],
  ["the suffix alone", "_STATUS_PUSH_SECRET"],
  ["a name that only contains the suffix", "AEVIS_STATUS_PUSH_SECRET_X"],
  ["a leading digit", "1AEVIS_STATUS_PUSH_SECRET"],
  ["a non-string", 42],
]) {
  test(`pushRefusal refuses statusPushSecretEnv: ${label}`, () => {
    assert.match(pushRefusal({ ...aevis, statusPushSecretEnv: env }) ?? "", /statusPushSecretEnv/);
  });
}

test("pushRefusal refuses a plain-http push address", () => {
  assert.match(pushRefusal({ ...aevis, statusPush: "http://app.aeviscaresystems.com/status/push" }) ?? "", /https/);
});

test("pushRefusal refuses a push address that is not a URL", () => {
  assert.match(pushRefusal({ ...aevis, statusPush: "not a url" }) ?? "", /statusPush/);
});

test("pushRefusal refuses a push address on a different host from the checked site", () => {
  assert.match(pushRefusal({ ...aevis, statusPush: "https://collector.attacker.example/status/push" }) ?? "", /host/);
});

test("pushRefusal refuses half a configuration (only one of statusPush / statusPushSecretEnv)", () => {
  const { statusPushSecretEnv, ...noEnv } = aevis;
  const { statusPush, ...noUrl } = aevis;
  assert.match(pushRefusal(noEnv) ?? "", /both/);
  assert.match(pushRefusal(noUrl) ?? "", /both/);
  assert.equal(pushRefusal(plain), null, "a site with no push config is fine");
});

test("pushStatus refuses a disallowed env name: no fetch, a logged reason, and the value never read into the log", async (t) => {
  const log = captureLog(t);
  const s = pushStub();
  const leak = "test-only-runner-token-0489";
  const sent = await pushStatus([{ ...aevis, statusPushSecretEnv: "GITHUB_TOKEN", up: true, ms: 1, httpStatus: 200 }], { env: { GITHUB_TOKEN: leak }, fetch: s.fetch, now: fixedNow });
  assert.equal(s.calls.length, 0);
  assert.deepEqual(sent, []);
  assert.match(log(), /status push refused for AEVIS.*statusPushSecretEnv/);
  assert.ok(!log().includes(leak));
});

test("pushStatus refuses a plain-http or foreign-host push address: no fetch", async (t) => {
  const log = captureLog(t);
  const s = pushStub();
  const env = { AEVIS_STATUS_PUSH_SECRET: SECRET };
  await pushStatus([
    { ...aevis, statusPush: "http://app.aeviscaresystems.com/status/push", up: true, ms: 1 },
    { ...aevis, name: "Elsewhere", statusPush: "https://collector.attacker.example/x", up: true, ms: 1 },
  ], { env, fetch: s.fetch, now: fixedNow });
  assert.equal(s.calls.length, 0);
  assert.match(log(), /refused for AEVIS/);
  assert.match(log(), /refused for Elsewhere/);
  assert.ok(!log().includes(SECRET));
});

test("every sites.json push entry passes the allow-list", () => {
  const sites = JSON.parse(readFileSync(new URL("./sites.json", import.meta.url), "utf8"));
  for (const s of sites) assert.equal(pushRefusal(s), null, `${s.name}: ${pushRefusal(s)}`);
  assert.ok(sites.some((s) => s.statusPush), "expected at least one statusPush entry (AEVIS)");
});

// --- ARBITER round 1 (T-0489) ---

test("pushStatus: a secret a header cannot carry (inner newline, trailing whitespace) is refused: no fetch, no fragment logged", async (t) => {
  const log = captureLog(t);
  const s = pushStub();
  const sent = await pushStatus([{ ...aevis, up: true, ms: 1, httpStatus: 200 }], { env: { AEVIS_STATUS_PUSH_SECRET: "fragPARTONE\nfragPARTTWO \t" }, fetch: s.fetch, now: fixedNow });
  assert.equal(s.calls.length, 0);
  assert.deepEqual(sent, []);
  assert.match(log(), /refused for AEVIS.*AEVIS_STATUS_PUSH_SECRET/);
  assert.ok(!/fragPART/.test(log()), "a fragment of the secret reached the log");
});

test("pushStatus: surrounding whitespace on the secret (a pasted newline) is trimmed before use", async (t) => {
  captureLog(t);
  const s = pushStub();
  await pushStatus([{ ...aevis, up: true, ms: 1, httpStatus: 200 }], { env: { AEVIS_STATUS_PUSH_SECRET: ` ${SECRET}\n` }, fetch: s.fetch, now: fixedNow });
  assert.equal(s.calls[0].init.headers.authorization, `Bearer ${SECRET}`);
});

test("pushStatus: never follows a redirect, and a 3xx answer is logged as rejected", async (t) => {
  const log = captureLog(t);
  const s = pushStub(() => new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } }));
  const sent = await pushStatus([{ ...aevis, up: true, ms: 1, httpStatus: 200 }], { env: { AEVIS_STATUS_PUSH_SECRET: SECRET }, fetch: s.fetch, now: fixedNow });
  assert.equal(s.calls[0].init.redirect, "error");
  assert.deepEqual(sent, [{ name: aevis.name, status: 302 }]);
  assert.match(log(), /status push for AEVIS.*rejected \(HTTP 302\)/);
});

test("pushStatus: a 2xx answer is not logged as rejected", async (t) => {
  const log = captureLog(t);
  await pushStatus([{ ...aevis, up: true, ms: 1, httpStatus: 200 }], { env: { AEVIS_STATUS_PUSH_SECRET: SECRET }, fetch: pushStub().fetch, now: fixedNow });
  assert.ok(!/rejected/.test(log()));
});

test("pushRefusal: the allow-listed name only pushes to its mapped host", () => {
  const elsewhere = { ...aevis, url: "https://kaot-care-review.vercel.app/api/health", statusPush: "https://kaot-care-review.vercel.app/status/push" };
  assert.match(pushRefusal(elsewhere) ?? "", /host/);
});

test("afterChecks: the status push still runs when the GitHub issue sync throws, and the error still surfaces", async () => {
  const order = [];
  await assert.rejects(
    afterChecks({ sync: async () => { order.push("sync"); throw new Error("GitHub 403 on /issues"); }, push: async () => void order.push("push") }),
    /GitHub 403/,
  );
  assert.deepEqual(order, ["sync", "push"]);
});

test("afterChecks: sync then push on the happy path", async () => {
  const order = [];
  await afterChecks({ sync: async () => void order.push("sync"), push: async () => void order.push("push") });
  assert.deepEqual(order, ["sync", "push"]);
});
