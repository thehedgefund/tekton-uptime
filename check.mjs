// TEKTON uptime monitor (BUILD-PLAYBOOK §4.6): checks every live site in
// sites.json, and keeps one GitHub issue per site that is down. GitHub emails
// the repo owner when an issue opens, so an outage reaches TEKTON; the issue
// closes itself, with a note of how long it lasted, when the site is back.
//
// A site counts as down only after three failed tries 20 seconds apart, so a
// single slow answer (or a database waking from cold start) never raises an
// alarm. "ok" sites must answer 200 with {"ok": true} (the kit's /api/health);
// "db" sites must answer 200 with {"ok": true, "database": "up"} (the kit's
// /api/health?db=1, which round-trips the database; plain /api/health never
// touches it); "200" sites must answer 200.
//
// A site with "knownDown": "<short reason>" (an outage already tracked elsewhere) is still probed and printed as KNOWN DOWN, but never opens an issue. Once
// it answers again it reads UP and any old issue closes as normal.
//
//   node check.mjs              (prints results; with GITHUB_TOKEN and GITHUB_REPOSITORY, opens and closes issues)
//   node check.mjs --skip db    (every site except the database probes: uptime.yml, every 10 minutes)
//   node check.mjs --only db    (only the database probes: uptime-db.yml, every 30 minutes, so Neon's
//                                free-plan compute can sleep between checks, as the health routes ask)
//   node --test                 (check.test.mjs: retry and expect rules, stubbed, no network)
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const TRIES = 3;
const GAP_MS = 20_000;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function once(site, fetchImpl) {
  const started = Date.now();
  try {
    const res = await fetchImpl(site.url, { redirect: "follow", signal: AbortSignal.timeout(25_000), headers: { "user-agent": "tekton-uptime/1 (+github actions)" } });
    const ms = Date.now() - started;
    if (res.status !== 200) {
      // For health endpoints the body says what broke (e.g. {"ok":false,"database":"down"}).
      const body = site.expect === "ok" || site.expect === "db" ? await res.text().then((t) => t.trim().slice(0, 120)).catch(() => "") : "";
      return { up: false, why: `HTTP ${res.status}${body ? ` ${body}` : ""}`, ms, httpStatus: res.status };
    }
    if (site.expect === "ok" || site.expect === "db") {
      const body = await res.json().catch(() => null);
      if (body?.ok !== true || (site.expect === "db" && body?.database !== "up")) return { up: false, why: `health check answered ${JSON.stringify(body).slice(0, 120)}`, ms, httpStatus: res.status };
      return { up: true, ms, httpStatus: res.status, commit: typeof body?.commit === "string" ? body.commit : undefined };
    }
    return { up: true, ms, httpStatus: res.status };
  } catch (e) {
    return { up: false, why: e?.name === "TimeoutError" ? "no answer within 25 seconds" : String(e?.cause?.code ?? e?.message ?? e), ms: Date.now() - started };
  }
}

// fetch and wait are parameters only so the tests can stub them.
export async function check(site, { fetch: fetchImpl = globalThis.fetch, wait = pause } = {}) {
  let last;
  for (let attempt = 1; attempt <= TRIES; attempt++) {
    last = await once(site, fetchImpl);
    if (last.up) return { ...site, ...last, attempts: attempt };
    if (attempt < TRIES) await wait(GAP_MS);
  }
  return { ...site, ...last, attempts: TRIES };
}

// --only <expect> / --skip <expect>: which sites this run checks.
export function selectSites(sites, argv) {
  const pick = (flag) => {
    const i = argv.indexOf(flag);
    if (i === -1) return null;
    if (!argv[i + 1] || argv[i + 1].startsWith("--")) throw new Error(`${flag} needs an expect value, e.g. ${flag} db`);
    return argv[i + 1];
  };
  const only = pick("--only");
  const skip = pick("--skip");
  return sites.filter((s) => (only === null || s.expect === only) && (skip === null || s.expect !== skip));
}

// Opens an issue for each checked site that is down without one, closes the issue of each
// checked site that is back. It looks only at `results`, so an issue belonging to a site
// this run did not check (the other workflow's sites) is never opened or closed here.
export async function syncIssues(results, open, gh, now = () => new Date()) {
  const title = (r) => `DOWN: ${r.name}`;
  for (const r of results) {
    const issue = open.find((i) => i.title === title(r));
    if (!r.up && !issue && r.knownDown) {
      console.log(`  no issue for ${r.name}: known down (${r.knownDown})`);
    } else if (!r.up && !issue) {
      await gh("/issues", { method: "POST", body: JSON.stringify({ title: title(r), labels: ["down"], body: `**${r.name}** is not answering properly.\n\n- Address: ${r.url}\n- What happened: ${r.why}\n- Checked: ${now().toISOString()} (3 tries, 20 seconds apart)\n${r.note ? `- Note: ${r.note}\n` : ""}\nThis issue closes itself when the site is back. Runbook: the site's docs/OPERATIONS.md (Monitoring), and for Render or Vercel suspensions, the billing email's Stripe link.` }) });
      console.log(`  opened an issue for ${r.name}`);
    } else if (r.up && issue) {
      const mins = Math.round((now().getTime() - new Date(issue.created_at).getTime()) / 60_000);
      await gh(`/issues/${issue.number}/comments`, { method: "POST", body: JSON.stringify({ body: `Back up at ${now().toISOString()} (${r.ms} ms). Down for about ${mins} minutes.` }) });
      await gh(`/issues/${issue.number}`, { method: "PATCH", body: JSON.stringify({ state: "closed", state_reason: "completed" }) });
      console.log(`  closed the issue for ${r.name}`);
    }
  }
}

// Sends each result to a site's own status page, for sites that list `statusPush` (the
// page's push address) and `statusPushSecretEnv` (the name of the secret holding its
// Bearer token). A site with no secret set is skipped. A failed push is logged and
// does not change the run: the issue is still the alarm.
export async function pushStatus(results, { env = process.env, fetch: fetchImpl = globalThis.fetch, now = () => new Date() } = {}) {
  const sent = [];
  for (const r of results) {
    if (!r.statusPush || !r.statusPushSecretEnv) continue;
    const secret = env[r.statusPushSecretEnv];
    if (!secret) { console.log(`  status push skipped for ${r.name}: ${r.statusPushSecretEnv} not set`); continue; }
    const body = { ok: r.up, httpStatus: r.httpStatus ?? 0, ms: r.ms, checkedAt: now().toISOString(), source: "tekton-uptime", ...(r.commit ? { commit: r.commit } : {}) };
    try {
      const res = await fetchImpl(r.statusPush, { method: "POST", signal: AbortSignal.timeout(15_000), headers: { authorization: `Bearer ${secret}`, "content-type": "application/json", "user-agent": "tekton-uptime/1 (+github actions)" }, body: JSON.stringify(body) });
      console.log(`  status push for ${r.name}: HTTP ${res.status}`);
      sent.push({ name: r.name, status: res.status });
    } catch (e) {
      console.log(`  status push for ${r.name} failed: ${e?.message ?? e}`);
      sent.push({ name: r.name, status: 0 });
    }
  }
  return sent;
}

// UP, DOWN, or KNOWN DOWN (down, and marked knownDown in sites.json).
export function label(r) {
  return r.up ? "UP" : r.knownDown ? "KNOWN DOWN" : "DOWN";
}

// The run's closing line: known-down sites are counted apart from new outages.
export function summary(results) {
  const up = results.filter((r) => r.up).length;
  const known = results.filter((r) => !r.up && r.knownDown);
  const down = results.length - up - known.length;
  const notes = known.map((r) => `\n  known down: ${r.name} (${r.knownDown})`).join("");
  const back = results.filter((r) => r.up && r.knownDown).map((r) => `\n  ${backUpNote(r)}`).join("");
  return `${up} up, ${down} down, ${known.length} known down.${notes}${back}`;
}

// A knownDown site that answers again: the field should come out of sites.json.
export function backUpNote(r) {
  return `${r.name} is UP again: remove its "knownDown" field from sites.json`;
}

async function main() {
  const sites = selectSites(JSON.parse(readFileSync(new URL("./sites.json", import.meta.url), "utf8")), process.argv.slice(2));
  const results = await Promise.all(sites.map((site) => check(site)));
  for (const r of results) console.log(`${label(r).padEnd(10)} ${r.name.padEnd(28)} ${r.up ? `${r.ms} ms` : r.why}  ${r.url}`);

  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  if (token && repo) {
    const gh = (path, init = {}) =>
      fetch(`https://api.github.com/repos/${repo}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json", ...(init.headers ?? {}) } }).then(async (r) => {
        if (!r.ok) throw new Error(`GitHub ${r.status} on ${path}: ${await r.text()}`);
        return r.json();
      });
    const open = await gh("/issues?state=open&labels=down&per_page=100");
    await syncIssues(results, open, gh);
  }

  await pushStatus(results);

  // The run itself stays green: the issues are the alarm, not a red cross on every run.
  for (const r of results) if (r.up && r.knownDown) console.log(`  ${backUpNote(r)}`);
  console.log(`\n${summary(results)}`);
}

// Run only when executed (node check.mjs), not when the tests import check().
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
