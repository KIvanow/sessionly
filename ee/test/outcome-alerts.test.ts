import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { createApp, testDb, type Db, type OrgScope } from "@sessionly/server";
import { eeApi } from "../src/api.ts";
import { Entitlements } from "../src/entitlements.ts";
import { signLicense } from "../src/license/license.ts";
import { migrateEe } from "../src/migrate.ts";
import { alertRun, deliveryId, outcomeAlertsApi } from "../src/outcomes/alerts.ts";
import { addressAllowed, deliver, hookUrl, maskedUrl, signature } from "../src/outcomes/net.ts";
import { issuer, license } from "./harness.ts";

let db: Db;
let app: ReturnType<typeof createApp>;
const START = Date.parse("2026-06-10T12:00:00Z");
const clock = { now: new Date(START) };
const ADMIN = "admin-secret";
let member = "";
const ent = new Entitlements(() => clock.now, issuer.publicKey, 0);
const org: OrgScope = { id: "default", inOrg: (fn) => db.asOrg("default", fn) };

before(async () => {
  db = await testDb();
  await migrateEe(db);
  app = createApp(db, {
    bootstrap: { token: ADMIN, email: "boss@example.com" },
    extensions: [eeApi({ entitlements: ent, org: "acme", now: () => clock.now }), outcomeAlertsApi(ent, {}, () => clock.now)],
  });
  const created = await app.request("/api/v1/tokens", {
    method: "POST",
    headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
    body: JSON.stringify({ email: "ann@example.com" }),
  });
  member = ((await created.json()) as { token: string }).token;
});
after(() => db.close());

async function call(token: string, method: string, path: string, body?: unknown) {
  const response = await app.request(`/api/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as any };
}

// Pull requests and their later commits, as the Action reports them.
const h = (n: number) => n.toString(16).padStart(16, "0");
const sha = (n: number) => n.toString(16).padStart(40, "0");
const days = (n: number) => new Date(clock.now.getTime() - n * 86_400_000).toISOString();
const file = (path: string, ...lines: number[]) => ({ path, hashes: lines.map(h) });
const upload = (repo: string, id: string, source: string, lines: { path: string; hashes: string[] }[]) =>
  call(ADMIN, "PUT", `/sessions/m1/${source}/${id}`, {
    schema_version: 1,
    session: { schema_version: 1, source, machine_id: "m1", session_id: id, content: "metadata", started_at: days(60), repo: { root: "~/web", remote: repo }, models: ["m"] },
    rewrite: null,
    lines: lines.map((l) => ({ ...l, model: null })),
  });
const merged = (repo: string, number: number, ago: number, files: unknown[], more: Record<string, unknown> = {}) =>
  call(ADMIN, "PUT", "/prs", {
    repo, number, title: "Secret project title", author: "ann", state: "merged", created_at: days(ago + 2), merged_at: days(ago), base_ref: "main", event: "closed",
    commits: 1, reviews: 0, changes_requested: 0, review_comments: 0, bot_review_comments: 0, review_rounds: 0, files, ...more,
  });
const commit = (n: number, landed: string, files: { path: string; removed: number[] }[], signals: string[]) => ({
  sha: sha(n), url: `https://github.com/acme/web/commit/${sha(n)}`, landed_at: landed, pulls: [], after: [1], signals, reverts: { shas: [], pulls: [] },
  removed_total: files.reduce((s, f) => s + f.removed.length, 0), files: files.map((f) => ({ path: f.path, removed: f.removed.map(h), added: [] })),
});
const scan = (repo: string, numbers: number[], commits: unknown[]) =>
  call(ADMIN, "PUT", "/prs/outcomes", { repo, base_ref: "main", scanned_until: days(0), pulls: numbers.map((number) => ({ number, found: false })), commits });

/** What a run sends, and what it is answered: `answers` in turn for deliveries of `only` (every one, without), 204 for the rest. */
const sender = (answers: number[] = [], only?: string) => {
  const sent: { url: string; body: any; headers: Record<string, string> }[] = [];
  return {
    sent,
    send: async (url: string, body: string, headers: Record<string, string>) => {
      const parsed = JSON.parse(body);
      sent.push({ url, body: parsed, headers });
      return { status: (!only || parsed.repo === only ? answers.shift() : undefined) ?? 204, retryAfter: null };
    },
  };
};

test("an alert goes to an address on the internet only, whether the URL names it or a name resolves to it", async () => {
  for (const ip of ["10.1.2.3", "127.0.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "192.168.1.1", "::1", "fc00::1", "fe80::1", "::ffff:10.0.0.1", "64:ff9b::a00:1", "2001:db8::1", "224.0.0.1", "3fff::1", "2001:2::1", "2002:a00:1::"]) {
    assert.equal(addressAllowed(ip), false, ip);
  }
  for (const ip of ["93.184.216.34", "2606:4700::1111"]) assert.equal(addressAllowed(ip), true, ip);
  // A server of your own may allow its network, but never metadata.
  assert.equal(addressAllowed("10.1.2.3", true), true);
  assert.equal(addressAllowed("169.254.169.254", true), false);
  assert.equal(addressAllowed("::ffff:169.254.169.254", true), false);
  // Nor any cloud's, nor 169.254.169.254 carried in IPv6 (NAT64, 6to4, compatible, translated), nor "this host".
  for (const ip of [
    "fd00:ec2::254", "fd20:ce::254", "100.100.100.200", "64:ff9b::a9fe:a9fe", "64:ff9b:1::a9fe:a9fe", "2002:a9fe:a9fe::", "::a9fe:a9fe", "::ffff:0:a9fe:a9fe", "::",
    // Azure's WireServer, as written and carried; and "this host" carried by any but ::1.
    "168.63.129.16", "::ffff:a83f:8110", "64:ff9b::a83f:8110", "2002:a83f:8110::", "::2", "64:ff9b::1", "2002:0:1::",
  ]) {
    assert.equal(addressAllowed(ip, true), false, ip);
  }
  assert.equal(addressAllowed("::1", true), true);
  assert.equal(addressAllowed("64:ff9b::a00:1", true), true);
  // URLs: the forms Node reads as an address are checked as one.
  for (const url of ["https://2130706433/", "https://0x7f.1/", "https://0177.0.0.1/", "https://0/", "https://[::1]/hook", "http://example.com/", "https://u:p@example.com/", "https://example.com/#x", "nope", "https://localhost/", "https://intranet/", "https://ci.internal/", "https://printer.local./", "https://168.63.129.16/", "https://2822734096/", "https://0xA83F8110/"]) {
    assert.ok("problem" in hookUrl(url), url);
  }
  assert.deepEqual(hookUrl("https://hooks.example.com/a?b=1"), { url: "https://hooks.example.com/a?b=1" });
  assert.deepEqual(hookUrl("http://10.0.0.5:8080/in", true), { url: "http://10.0.0.5:8080/in" });
  assert.equal(maskedUrl("https://hooks.slack.com/services/T0/B0/secret"), "https://hooks.slack.com/…");
  // A name that resolves to a private address: refused before anything is sent.
  let looked = 0;
  const lookup = ((_: string, _options: unknown, callback: (e: Error | null, a: unknown) => void) => {
    looked++;
    callback(null, [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.7", family: 4 }]);
  }) as never;
  assert.deepEqual(await deliver("https://inside.example.com/", "{}", {}, { lookup }), { error: "address_refused" });
  assert.equal(looked, 1);
  assert.deepEqual(await deliver("https://127.0.0.1:1/", "{}", {}), { error: "address_refused" });
  // A hook kept over HTTP from when it was allowed: not sent to in the clear now, nor its name looked up.
  assert.deepEqual(await deliver("http://hook.example.com/", "{}", {}, { lookup }), { error: "address_refused" });
  assert.equal(looked, 1);
});

test("a delivery is signed, follows no redirect, and gives up after its time", async () => {
  const got: { headers: Record<string, string | string[] | undefined>; body: string }[] = [];
  const answers = [204, 302];
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      got.push({ headers: req.headers, body });
      if (req.url === "/slow") return;
      const status = answers.shift() ?? 500;
      res.writeHead(status, status === 302 ? { location: "http://127.0.0.1:1/" } : {}).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  try {
    const body = JSON.stringify({ event: "test" });
    const sig = signature("s3cret", 1_700_000_000, body);
    assert.equal(sig, `t=1700000000,v1=${createHmac("sha256", "s3cret").update(`1700000000.${body}`).digest("hex")}`);
    const ok = await deliver(`http://127.0.0.1:${port}/in`, body, { "sessionly-signature": sig }, { allowPrivate: true });
    assert.deepEqual(ok, { status: 204, retryAfter: null });
    assert.equal(got[0]!.headers["sessionly-signature"], sig);
    assert.equal(got[0]!.body, body);
    // Without allowing it, the same address is refused.
    assert.deepEqual(await deliver(`http://127.0.0.1:${port}/in`, body, {}), { error: "address_refused" });
    // A redirect is the answer, not followed.
    assert.deepEqual(await deliver(`http://127.0.0.1:${port}/in`, body, {}, { allowPrivate: true }), { status: 302, retryAfter: null });
    assert.equal(got.length, 2);
    assert.deepEqual(await deliver(`http://127.0.0.1:${port}/slow`, body, {}, { allowPrivate: true, timeoutMs: 200 }), { error: "timeout" });
    // The server stopping ends one at once.
    const stop = new AbortController();
    const began = Date.now();
    setTimeout(() => stop.abort(), 100);
    assert.deepEqual(await deliver(`http://127.0.0.1:${port}/slow`, body, {}, { allowPrivate: true, signal: stop.signal }), { error: "timeout" });
    assert.ok(Date.now() - began < 5_000);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("hooks are an admin's, need the feature, and say their secret once", async () => {
  assert.equal((await call(ADMIN, "GET", "/outcomes/alerts/hooks")).body.code, "license_required");
  assert.equal((await call(ADMIN, "POST", "/license", { license: signLicense(license({ features: ["outcome_alerts"] }), issuer.privateKey) })).status, 201);
  assert.equal((await call(member, "GET", "/outcomes/alerts/hooks")).body.code, "admins_only");
  const bad = async (body: unknown) => (await call(ADMIN, "POST", "/outcomes/alerts/hooks", body)).body.code;
  assert.equal(await bad({ url: "https://10.0.0.1/", events: ["revert"] }), "bad_hook");
  assert.equal(await bad({ url: "https://hooks.example.com/", events: [] }), "bad_hook");
  assert.equal(await bad({ url: "https://hooks.example.com/", events: ["everything"] }), "bad_hook");
  assert.equal(await bad({ url: "https://hooks.example.com/", events: ["fixes"], fix_count: 0 }), "bad_hook");
  const made = await call(ADMIN, "POST", "/outcomes/alerts/hooks", { url: "https://hooks.example.com/sessionly/token123", events: ["revert", "base_red", "fixes"], fix_count: 1 });
  assert.equal(made.status, 201);
  assert.match(made.body.secret, /^[0-9a-f]{64}$/);
  assert.equal(made.body.url, "https://hooks.example.com/…");
  const listed = (await call(ADMIN, "GET", "/outcomes/alerts/hooks")).body.hooks;
  assert.equal(listed.length, 1);
  assert.equal("secret" in listed[0], false);
  const rotated = await call(ADMIN, "POST", `/outcomes/alerts/hooks/${made.body.id}/secret`);
  assert.notEqual(rotated.body.secret, made.body.secret);
  // At most ten, however many are asked for at once.
  const many = await Promise.all(Array.from({ length: 12 }, (_, i) => call(ADMIN, "POST", "/outcomes/alerts/hooks", { url: `https://h${i}.example.com/`, events: ["revert"] })));
  assert.deepEqual([many.filter((r) => r.status === 201).length, many.filter((r) => r.body.code === "too_many_hooks").length], [9, 3]);
  // Only an admin changes them.
  assert.equal((await call(member, "POST", "/outcomes/alerts/hooks", { url: "https://m.example.com/", events: ["revert"] })).body.code, "admins_only");
  assert.equal((await call(member, "PATCH", `/outcomes/alerts/hooks/${made.body.id}`, { fix_count: 5 })).body.code, "admins_only");
  assert.equal((await call(member, "DELETE", `/outcomes/alerts/hooks/${made.body.id}`)).body.code, "admins_only");
  assert.equal((await call(member, "POST", `/outcomes/alerts/hooks/${made.body.id}/test`)).body.code, "admins_only");
  assert.equal((await call(member, "GET", "/outcomes/alerts/deliveries")).body.code, "admins_only");
  for (const hook of (await call(ADMIN, "GET", "/outcomes/alerts/hooks")).body.hooks.filter((x: any) => x.id !== made.body.id)) {
    assert.equal((await call(ADMIN, "DELETE", `/outcomes/alerts/hooks/${hook.id}`)).status, 200);
  }
  // A test is queued for the job, which sends it signed with the secret now. At most three wait.
  assert.equal((await call(ADMIN, "POST", `/outcomes/alerts/hooks/${made.body.id}/test`)).status, 202);
  for (let i = 0; i < 2; i++) assert.equal((await call(ADMIN, "POST", `/outcomes/alerts/hooks/${made.body.id}/test`)).status, 202);
  assert.equal((await call(ADMIN, "POST", `/outcomes/alerts/hooks/${made.body.id}/test`)).body.code, "tests_pending");
  await db.query(`DELETE FROM ee_outcome_alerts WHERE kind = 'test'`);
  assert.equal((await call(ADMIN, "POST", `/outcomes/alerts/hooks/${made.body.id}/test`)).status, 202);
  const out = sender();
  await alertRun(org, ent, { now: () => clock.now, send: out.send });
  assert.equal(out.sent.length, 1);
  assert.equal(out.sent[0]!.body.event, "test");
  const [t, v1] = out.sent[0]!.headers["sessionly-signature"]!.split(",");
  assert.equal(v1, `v1=${createHmac("sha256", rotated.body.secret).update(`${t!.slice(2)}.${JSON.stringify(out.sent[0]!.body)}`).digest("hex")}`);
});

test("a revert, a failed merge and fixes of an agent-written pull request are each told once, with ids and counts only", async () => {
  // Read from long before these pull requests (the test's clock is not the database's).
  await db.query(`UPDATE orgs SET outcomes_since = '2026-01-01T00:00:00Z' WHERE id = 'default'`);
  const repo = "github.com/acme/web";
  assert.equal((await upload(repo, "s1", "claude-code", [file("a.ts", 1, 2, 3, 4)])).status, 200);
  // Merged two days before: its first 7 days take in the fix.
  await merged(repo, 1, 2, [file("a.ts", 1, 2, 3, 4)], { merge_commit_sha: sha(900) });
  // A revert from before the hook was made, of another pull request: never told of.
  assert.equal((await upload(repo, "s0", "codex", [file("c.ts", 21, 22, 23)])).status, 200);
  await merged(repo, 2, 2, [file("c.ts", 21, 22, 23)]);
  await scan(repo, [2], [commit(50, new Date(START - 86_400_000).toISOString(), [{ path: "c.ts", removed: [21, 22, 23] }], ["revert_subject"])]);
  // Each event after it.
  clock.now = new Date(START + 3_600_000);
  // Landed after the reading before (up to the hook's making), so read now.
  const later = (minutes: number) => new Date(START + minutes * 60_000).toISOString();
  const stored = await scan(repo, [1], [
    commit(51, later(10), [{ path: "a.ts", removed: [2, 3] }], ["fix_message"]),
    commit(52, later(20), [{ path: "a.ts", removed: [1, 2, 3, 4] }], ["revert_subject"]),
  ]);
  assert.deepEqual(stored.body.stored.map((c: any) => c.kind).sort(), ["fix", "revert"]);
  const ci = { sha: sha(900), state: "failure", failed: 1, total: 3, cancelled: 0 };
  assert.equal((await call(ADMIN, "PUT", "/prs/ci", { repo, heads: [], merges: [{ number: 1, ...ci }] })).body.merges, 1);
  const out = sender();
  await alertRun(org, ent, { now: () => clock.now, send: out.send });
  const events = out.sent.map((s) => s.body.event).sort();
  assert.deepEqual(events, ["base_red", "fixes", "revert"]);
  assert.ok(out.sent.every((s) => s.body.number === 1));
  for (const { body, headers } of out.sent) {
    assert.equal(body.repo, repo);
    assert.equal(body.number, 1);
    assert.deepEqual(body.tools, ["claude-code"]);
    assert.equal(headers["sessionly-event"], body.event);
    assert.equal(headers["sessionly-delivery"], body.delivery);
    // No title, person, path or message.
    const text = JSON.stringify(body);
    for (const never of ["Secret project title", "ann", "a.ts", "boss@example.com"]) assert.ok(!text.includes(never), never);
  }
  assert.deepEqual(out.sent.find((s) => s.body.event === "base_red")!.body.ci, { state: "failure", failed: 1, total: 3 });
  // Read again (from the merge: its rows deleted and stored again, as new), and another run: nothing told twice.
  await db.query(
    `WITH gone AS (DELETE FROM pull_outcome_commits WHERE org_id = 'default' AND repo = $1 RETURNING *) INSERT INTO pull_outcome_commits SELECT * FROM gone`,
    [repo],
  );
  await db.query(`UPDATE pull_outcome_commits SET stored_at = clock_timestamp() WHERE org_id = 'default' AND repo = $1`, [repo]);
  const again = sender();
  clock.now = new Date(START + 2 * 3_600_000);
  await alertRun(org, ent, { now: () => clock.now, send: again.send });
  assert.deepEqual(again.sent, []);
});

test("a delivery that fails is tried again later and later, once at a time, and a hook told it is gone is turned off", async () => {
  const repo = "github.com/acme/retry";
  assert.equal((await upload(repo, "s2", "cursor", [file("b.ts", 11, 12, 13)])).status, 200);
  await merged(repo, 1, 5, [file("b.ts", 11, 12, 13)]);
  // After the hook was made, so told of.
  await scan(repo, [1], [commit(70, new Date(clock.now.getTime() - 60_000).toISOString(), [{ path: "b.ts", removed: [11, 12, 13] }], ["revert_subject"])]);
  const failing = sender([503], repo);
  // Two runs at once: one delivery, claimed by one of them.
  await Promise.all([alertRun(org, ent, { now: () => clock.now, send: failing.send }), alertRun(org, ent, { now: () => clock.now, send: failing.send })]);
  assert.equal(failing.sent.filter((s) => s.body.repo === repo).length, 1);
  const [row] = await db.query<{ attempts: number; status: string; next_at: Date }>(`SELECT attempts, status, next_at FROM ee_outcome_alerts WHERE repo = $1`, [repo]);
  assert.deepEqual([Number(row!.attempts), row!.status], [1, "pending"]);
  assert.equal(new Date(row!.next_at).getTime() - clock.now.getTime(), 60_000);
  // Not yet due: nothing sent.
  const early = sender();
  await alertRun(org, ent, { now: () => clock.now, send: early.send });
  assert.equal(early.sent.length, 0);
  // Due, and answered "gone": failed, and the hook turned off.
  clock.now = new Date(clock.now.getTime() + 61_000);
  const gone = sender([410], repo);
  await alertRun(org, ent, { now: () => clock.now, send: gone.send });
  assert.equal(gone.sent.length, 1);
  const [hook] = await db.query<{ disabled_at: Date | null }>(`SELECT disabled_at FROM ee_outcome_alert_hooks ORDER BY created_at LIMIT 1`);
  assert.ok(hook!.disabled_at);
  // On again: told of from now, not of what came meanwhile.
  const id = (await call(ADMIN, "GET", "/outcomes/alerts/hooks")).body.hooks[0].id;
  const on = await call(ADMIN, "PATCH", `/outcomes/alerts/hooks/${id}`, { enabled: true });
  assert.equal(on.body.disabled_at, null);
  assert.equal(on.body.events_since.revert, clock.now.toISOString());
});

/** A hook of its own for a test, answered by `answer` (the time's status): its id. */
async function hookFor(name: string, events = ["revert"]) {
  const made = await call(ADMIN, "POST", "/outcomes/alerts/hooks", { url: `https://${name}.example.com/`, events });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  return made.body.id as string;
}
let queuedSoFar = 0;
const queued = (hook: string, n: number, kind = "test") =>
  db.query(
    `INSERT INTO ee_outcome_alerts (org_id, hook_id, kind, repo, number, sha, next_at, created_at)
     SELECT 'default', $1, $3, '', 0, 'q' || lpad((g + $5::int)::text, 6, '0'), $2::timestamptz, $2::timestamptz FROM generate_series(1, $4::int) g`,
    [hook, new Date(clock.now.getTime() - 60_000).toISOString(), kind, n, (queuedSoFar += n) - n],
  );
const rows = (hook: string) => db.query<{ status: string; attempts: number; last_error: string | null; next_at: Date }>(`SELECT status, attempts, last_error, next_at FROM ee_outcome_alerts WHERE hook_id = $1 ORDER BY sha`, [hook]);
const forget = async (...hooks: string[]) => {
  for (const id of hooks) await call(ADMIN, "DELETE", `/outcomes/alerts/hooks/${id}`);
};
const answering = (status: () => number, retryAfter: () => string | null = () => null) => {
  const sent: { url: string; body: any; headers: Record<string, string> }[] = [];
  return { sent, send: async (url: string, body: string, headers: Record<string, string>) => (sent.push({ url, body: JSON.parse(body), headers }), { status: status(), retryAfter: retryAfter() }) };
};
const later = (ms: number) => (clock.now = new Date(clock.now.getTime() + ms));

test("a run claims a few at a time and sends at most 20, and two at once send each once", async () => {
  const id = await hookFor("batch");
  await queued(id, 25);
  const one = answering(() => 204);
  await alertRun(org, ent, { now: () => clock.now, send: one.send });
  assert.equal(one.sent.length, 20);
  const two = answering(() => 204);
  await Promise.all([alertRun(org, ent, { now: () => clock.now, send: two.send }), alertRun(org, ent, { now: () => clock.now, send: two.send })]);
  assert.equal(two.sent.length, 5);
  assert.equal(new Set([...one.sent, ...two.sent].map((s) => s.body.delivery)).size, 25);
  await forget(id);
});

test("a delivery is tried again on the schedule, as long as Retry-After asks within it, then has failed", async () => {
  const id = await hookFor("retry");
  await queued(id, 1);
  const waits: number[] = [];
  let ask: string | null = null;
  const failing = answering(() => 503, () => ask);
  for (let attempt = 0; attempt < 7; attempt++) {
    if (attempt === 1) ask = "7200";
    if (attempt === 2) ask = "999999";
    if (attempt === 3) ask = null;
    await alertRun(org, ent, { now: () => clock.now, send: failing.send });
    const [row] = await rows(id);
    assert.equal(Number(row!.attempts), attempt + 1);
    if (row!.status === "failed") break;
    waits.push(new Date(row!.next_at).getTime() - clock.now.getTime());
    clock.now = new Date(row!.next_at);
  }
  // 1 minute; asked 2 hours over 5 minutes; asked days, held to 12 hours; then 2, 6 and 12 hours.
  assert.deepEqual(waits.map((ms) => ms / 60_000), [1, 120, 720, 120, 360, 720]);
  assert.deepEqual((await rows(id)).map((r) => [r.status, Number(r.attempts), r.last_error]), [["failed", 7, "http_503"]]);
  // A refusal, or an answer to go elsewhere, fails at once.
  for (const [status, error] of [[400, "http_400"], [302, "redirect"]] as const) {
    await db.query(`DELETE FROM ee_outcome_alerts WHERE hook_id = $1`, [id]);
    await queued(id, 1);
    await alertRun(org, ent, { now: () => clock.now, send: answering(() => status).send });
    assert.deepEqual((await rows(id)).map((r) => [r.status, Number(r.attempts), r.last_error]), [["failed", 1, error]]);
  }
  await forget(id);
});

test("a hook is turned off after 3 days of failing, not for one failure days after another", async () => {
  const id = await hookFor("streak");
  const state = async () => (await call(ADMIN, "GET", "/outcomes/alerts/hooks")).body.hooks.find((h: any) => h.id === id);
  const once = async (status: number) => {
    await db.query(`DELETE FROM ee_outcome_alerts WHERE hook_id = $1`, [id]);
    await queued(id, 1);
    await alertRun(org, ent, { now: () => clock.now, send: answering(() => status).send });
  };
  await once(400);
  later(5 * 86_400_000);
  // Days later, one more: the days between said nothing, so it starts again.
  await once(503);
  assert.equal((await state()).disabled_at, null);
  assert.equal((await state()).failing_since, clock.now.toISOString());
  // Then failing every half day for 3 days: off.
  for (let i = 0; i < 6; i++) {
    later(12 * 3_600_000);
    await once(400);
  }
  assert.ok((await state()).disabled_at);
  // A success ends a streak: on again, and failing again only from then.
  await call(ADMIN, "PATCH", `/outcomes/alerts/hooks/${id}`, { enabled: true });
  await once(204);
  assert.equal((await state()).failing_since, null);
  await forget(id);
});

test("what a hook turned off left waiting fails and stands in no one's way, and a batch sees its hook as it is now", async () => {
  const off = await hookFor("stale");
  const live = await hookFor("live");
  // Raised while it was read as on, then turned off around the run: five waiting, older than anything due.
  await queued(off, 5, "revert");
  await db.query(`UPDATE ee_outcome_alert_hooks SET disabled_at = now() WHERE id = $1`, [off]);
  later(60_000);
  await queued(live, 1);
  const out = answering(() => 204);
  await alertRun(org, ent, { now: () => clock.now, send: out.send });
  assert.deepEqual(out.sent.map((s) => s.url), ["https://live.example.com/"]);
  assert.deepEqual([...new Set((await rows(off)).map((r) => `${r.status} ${r.last_error}`))], ["failed disabled"]);
  // On again: what came before is not sent.
  await call(ADMIN, "PATCH", `/outcomes/alerts/hooks/${off}`, { enabled: true });
  const after = answering(() => 204);
  await alertRun(org, ent, { now: () => clock.now, send: after.send });
  assert.equal(after.sent.length, 0);
  // Gone (410) at the first of a batch: the rest of the batch is not sent.
  await queued(live, 3);
  const gone = answering(() => 410);
  await alertRun(org, ent, { now: () => clock.now, send: gone.send });
  assert.equal(gone.sent.length, 1);
  assert.deepEqual((await rows(live)).filter((r) => r.status === "pending"), []);
  // A secret rotated meanwhile: the next of a batch is signed with the new one.
  await call(ADMIN, "PATCH", `/outcomes/alerts/hooks/${live}`, { enabled: true });
  await queued(off, 2, "test");
  let secret = "";
  const rotating = {
    sent: [] as string[],
    send: async (_url: string, body: string, headers: Record<string, string>) => {
      rotating.sent.push(headers["sessionly-signature"]!);
      if (!secret) secret = (await call(ADMIN, "POST", `/outcomes/alerts/hooks/${off}/secret`)).body.secret;
      else assert.equal(headers["sessionly-signature"], signature(secret, Number(headers["sessionly-signature"]!.slice(2, 12)), body));
      return { status: 204, retryAfter: null };
    },
  };
  await alertRun(org, ent, { now: () => clock.now, send: rotating.send });
  assert.equal(rotating.sent.length, 2);
  await forget(off, live);
});

test("a failed merge is told once its session is matched, whichever came first", async () => {
  const id = await hookFor("late", ["base_red"]);
  const repo = "github.com/acme/late";
  await merged(repo, 1, 1, [file("d.ts", 31, 32, 33)], { merge_commit_sha: sha(950) });
  assert.equal((await call(ADMIN, "PUT", "/prs/ci", { repo, heads: [], merges: [{ number: 1, sha: sha(950), state: "failure", failed: 2, total: 2, cancelled: 0 }] })).body.merges, 1);
  const before = answering(() => 204);
  for (let i = 0; i < 7; i++) {
    later(60_000);
    await alertRun(org, ent, { now: () => clock.now, send: before.send });
  }
  assert.equal(before.sent.filter((s) => s.body.repo === repo).length, 0);
  // The session comes in after: matched, and told.
  assert.equal((await upload(repo, "s9", "claude-code", [file("d.ts", 31, 32, 33)])).status, 200);
  const matched = await call(ADMIN, "POST", "/prs/match", { repo, number: 1 });
  assert.equal(matched.status, 200, JSON.stringify(matched.body));
  assert.equal((await db.query(`SELECT 1 FROM pull_sessions WHERE repo = $1`, [repo])).length, 1);
  const after = answering(() => 204);
  later(60_000);
  await alertRun(org, ent, { now: () => clock.now, send: after.send });
  // To this hook, and to the first (on for every event): each told once.
  assert.deepEqual(after.sent.filter((s) => s.body.repo === repo).map((s) => [s.url, s.body.event]).sort(), [
    ["https://hooks.example.com/sessionly/token123", "base_red"],
    ["https://late.example.com/", "base_red"],
  ]);
  await forget(id);
});

test("a pull request that cannot be read holds back neither what is due nor its next look, and stopping counts nothing", async () => {
  const id = await hookFor("isolated");
  const repo = "github.com/acme/broken";
  assert.equal((await upload(repo, "s7", "claude-code", [file("e.ts", 41, 42, 43)])).status, 200);
  await merged(repo, 1, 1, [file("e.ts", 41, 42, 43)]);
  await scan(repo, [1], [commit(80, new Date(clock.now.getTime() - 60_000).toISOString(), [{ path: "e.ts", removed: [41, 42, 43] }], ["revert_subject"])]);
  // Its later commit's lines as no reading of them could make: outcomesOf fails on it.
  await db.query(`UPDATE pull_outcome_commits SET removed = '"not lines"'::jsonb WHERE org_id = 'default' AND repo = $1`, [repo]);
  const [before] = await db.query<{ scanned_at: unknown }>(`SELECT scanned_at FROM ee_outcome_alert_scans WHERE org_id = 'default'`);
  await queued(id, 1);
  const out = answering(() => 204);
  const errors: unknown[] = [];
  const quiet = console.error;
  console.error = (...a: unknown[]) => void errors.push(a);
  try {
    await alertRun(org, ent, { now: () => clock.now, send: out.send });
  } finally {
    console.error = quiet;
  }
  assert.equal(out.sent.filter((s) => s.url === "https://isolated.example.com/").length, 1);
  assert.ok(errors.some((e) => String(e).includes(`${repo}#1 could not be read`)));
  const [after] = await db.query<{ scanned_at: unknown }>(`SELECT scanned_at FROM ee_outcome_alert_scans WHERE org_id = 'default'`);
  assert.equal(String(after?.scanned_at), String(before?.scanned_at));
  // A delivery of it, which cannot be made: tried again later, and the one queued after it sent.
  await db.query(
    `INSERT INTO ee_outcome_alerts (org_id, hook_id, kind, repo, number, sha, next_at, created_at) VALUES ('default', $1, 'revert', $2, 1, $3, $4::timestamptz, $5::timestamptz)`,
    [id, repo, sha(80), new Date(clock.now.getTime() - 120_000).toISOString(), clock.now.toISOString()],
  );
  await queued(id, 1);
  const past = answering(() => 204);
  console.error = () => {};
  try {
    await alertRun(org, ent, { now: () => clock.now, send: past.send });
    // Held back for an hour at most: then the cursor moves on, past the one that never reads.
    // Failing again does not start the hour again: held since the first failure.
    const [held] = await db.query<{ held_since: unknown }>(`SELECT held_since FROM ee_outcome_alert_scans WHERE org_id = 'default'`);
    assert.ok(held?.held_since);
    await new Promise((r) => setTimeout(r, 20));
    await alertRun(org, ent, { now: () => clock.now, send: answering(() => 204).send });
    const [still] = await db.query<{ held_since: unknown }>(`SELECT held_since FROM ee_outcome_alert_scans WHERE org_id = 'default'`);
    // To the millisecond: a Date's String() has none.
    const ms = (v: unknown) => (v instanceof Date ? v : new Date(String(v))).getTime();
    assert.equal(ms(still?.held_since), ms(held?.held_since));
    // An hour after it first failed: the cursor moves on.
    await db.query(`UPDATE ee_outcome_alert_scans SET held_since = now() - interval '61 minutes' WHERE org_id = 'default'`);
    await alertRun(org, ent, { now: () => clock.now, send: answering(() => 204).send });
  } finally {
    console.error = quiet;
  }
  assert.equal(past.sent.filter((s) => s.body.event === "test" && s.url === "https://isolated.example.com/").length, 1);
  const [unmade] = await db.query<{ status: string; attempts: number; last_error: string }>(`SELECT status, attempts, last_error FROM ee_outcome_alerts WHERE hook_id = $1 AND kind = 'revert'`, [id]);
  assert.deepEqual([unmade?.status, Number(unmade?.attempts)], ["pending", 1]);
  assert.match(unmade!.last_error, /^could not be made: /);
  const [moved_on] = await db.query<{ late: boolean; held: unknown }>(`SELECT scanned_at > now() - interval '1 minute' AS late, held_since AS held FROM ee_outcome_alert_scans WHERE org_id = 'default'`);
  assert.deepEqual([moved_on?.late, moved_on?.held], [true, null]);
  // A first look that fails is held too, from where it began, not moved past what failed.
  await db.query(`DELETE FROM ee_outcome_alert_scans WHERE org_id = 'default'`);
  console.error = () => {};
  try {
    await alertRun(org, ent, { now: () => clock.now, send: answering(() => 204).send });
  } finally {
    console.error = quiet;
  }
  const [first] = await db.query<{ old: boolean; held: boolean }>(`SELECT scanned_at < now() - interval '29 days' AS old, held_since IS NOT NULL AS held FROM ee_outcome_alert_scans WHERE org_id = 'default'`);
  assert.deepEqual([first?.old, first?.held], [true, true]);
  await db.query(`DELETE FROM ee_outcome_alerts WHERE hook_id = $1 AND kind = 'revert'`, [id]);
  await db.query(`DELETE FROM pull_outcome_commits WHERE org_id = 'default' AND repo = $1`, [repo]);

  // The server stopping while it sends: no attempt counted, no failure, sent again later.
  await queued(id, 1);
  const stop = new AbortController();
  const stopping = { send: async () => (stop.abort(), { error: "timeout" as const }) };
  await alertRun(org, ent, { now: () => clock.now, send: stopping.send }, stop.signal);
  const [row] = (await rows(id)).filter((r) => r.status === "pending");
  assert.deepEqual([row?.status, Number(row?.attempts)], ["pending", 0]);
  const [hook] = await db.query<{ failing_since: unknown }>(`SELECT failing_since FROM ee_outcome_alert_hooks WHERE id = $1`, [id]);
  assert.equal(hook?.failing_since, null);

  // A lease that ran out while the batch was sending, and another server's copy took the row over:
  // left to it, not sent twice nor failed.
  await db.query(`DELETE FROM ee_outcome_alerts WHERE hook_id = $1`, [id]);
  await queued(id, 2);
  const start = clock.now;
  const slowly = {
    sent: 0,
    send: async (_url: string, body: string) => {
      slowly.sent += 1;
      clock.now = new Date(clock.now.getTime() + 3 * 60_000);
      // The other of the batch, not the one being sent.
      const sending = JSON.parse(body).delivery;
      for (const row of await db.query<{ sha: string }>(`SELECT sha FROM ee_outcome_alerts WHERE hook_id = $1 AND status = 'pending'`, [id])) {
        if (deliveryId("default", id, "test", "", 0, row.sha) === sending) continue;
        await db.query(`UPDATE ee_outcome_alerts SET claimed_by = 'another', claimed_until = $3::timestamptz WHERE hook_id = $1 AND sha = $2`, [
          id, row.sha, new Date(clock.now.getTime() + 60_000).toISOString(),
        ]);
      }
      return { status: 204, retryAfter: null };
    },
  };
  await alertRun(org, ent, { now: () => clock.now, send: slowly.send });
  assert.equal(slowly.sent, 1);
  assert.deepEqual((await rows(id)).map((r) => r.status).sort(), ["pending", "sent"]);
  // Ran out with nobody taking it over: claimed again by this run, and sent, not failed as if the hook were off.
  await db.query(`DELETE FROM ee_outcome_alerts WHERE hook_id = $1`, [id]);
  await queued(id, 2);
  let lapsed = 0;
  const lapsing = async () => ((lapsed += 1), (clock.now = new Date(clock.now.getTime() + 3 * 60_000)), { status: 204, retryAfter: null });
  await alertRun(org, ent, { now: () => clock.now, send: lapsing });
  assert.deepEqual([lapsed, (await rows(id)).map((r) => r.status)], [2, ["sent", "sent"]]);
  clock.now = start;
  // A new address: the old one's failures do not count against it.
  await db.query(`UPDATE ee_outcome_alert_hooks SET failing_since = now() - interval '2 days', last_failed_at = now() WHERE id = $1`, [id]);
  const moved = await call(ADMIN, "PATCH", `/outcomes/alerts/hooks/${id}`, { url: "https://isolated2.example.com/" });
  assert.equal(moved.body.failing_since, null);
  await forget(id);
});

test("a delivery waiting for its pull request to be read again is dropped after 7 days", async () => {
  const id = await hookFor("waiting");
  const repo = "github.com/acme/web";
  await db.query(`UPDATE pull_requests SET outcomes_scanned_until = NULL WHERE org_id = 'default' AND repo = $1 AND number = 1`, [repo]);
  const at = (ms: number) => new Date(clock.now.getTime() - ms).toISOString();
  // On since before both were raised.
  await db.query(`UPDATE ee_outcome_alert_hooks SET events_since = jsonb_build_object('revert', $2::text) WHERE id = $1`, [id, at(9 * 86_400_000)]);
  await db.query(
    `INSERT INTO ee_outcome_alerts (org_id, hook_id, kind, repo, number, sha, next_at, created_at) VALUES
       ('default', $1, 'revert', $2, 1, $3, $4::timestamptz, $5::timestamptz), ('default', $1, 'revert', $2, 1, $6, $4::timestamptz, $4::timestamptz)`,
    [id, repo, sha(990), at(60_000), at(8 * 86_400_000), sha(991)],
  );
  await alertRun(org, ent, { now: () => clock.now, send: answering(() => 204).send });
  const kept = await db.query<{ sha: string; status: string; last_error: string | null }>(`SELECT sha, status, last_error FROM ee_outcome_alerts WHERE hook_id = $1 ORDER BY sha`, [id]);
  assert.deepEqual(kept.map((r) => [r.sha, r.status, r.last_error]), [[sha(990), "dropped", "its pull request was not read again"], [sha(991), "pending", null]]);
  await db.query(`UPDATE pull_requests SET outcomes_scanned_until = now() WHERE org_id = 'default' AND repo = $1 AND number = 1`, [repo]);
  await forget(id);
});

test("once the license lapses past its grace, nothing is sent and what waits fails, to wait again under a new license", async () => {
  await db.query(`UPDATE ee_outcome_alerts SET status = 'pending', next_at = now() - interval '1 minute', claimed_by = NULL, claimed_until = NULL WHERE repo = 'github.com/acme/retry'`);
  clock.now = new Date("2027-03-01T00:00:00Z");
  const out = sender();
  await alertRun(org, ent, { now: () => clock.now, send: out.send });
  assert.equal(out.sent.length, 0);
  const [row] = await db.query<{ status: string; last_error: string }>(`SELECT status, last_error FROM ee_outcome_alerts WHERE repo = 'github.com/acme/retry'`);
  assert.deepEqual([row!.status, row!.last_error], ["failed", "license"]);
  // One raised a day before, failed by the lapse: under a new license it waits again and is sent;
  // the one raised months before stays failed.
  const hookId = (await call(ADMIN, "GET", "/outcomes/alerts/hooks")).body.hooks[0].id;
  await queued(hookId, 1);
  await db.query(`UPDATE ee_outcome_alerts SET created_at = $2::timestamptz WHERE hook_id = $1 AND kind = 'test' AND status = 'pending'`, [hookId, new Date(clock.now.getTime() - 86_400_000).toISOString()]);
  await alertRun(org, ent, { now: () => clock.now, send: sender().send });
  assert.deepEqual((await rows(hookId)).filter((r) => r.last_error === "license").length > 0, true);
  await db.query(`DELETE FROM ee_licenses`);
  assert.equal((await call(ADMIN, "POST", "/license", { license: signLicense(license({ id: "lic_again", features: ["outcome_alerts"], issuedAt: "2027-02-01T00:00:00.000Z", expiresAt: "2028-01-01T00:00:00.000Z" }), issuer.privateKey) })).status, 201);
  const again = sender();
  await alertRun(org, ent, { now: () => clock.now, send: again.send });
  assert.deepEqual(again.sent.map((s) => s.body.event), ["test"]);
  const [old] = await db.query<{ status: string }>(`SELECT status FROM ee_outcome_alerts WHERE repo = 'github.com/acme/retry'`);
  assert.equal(old?.status, "failed");
  // Lapsed again for what follows: past the new one and its grace.
  clock.now = new Date("2028-03-01T00:00:00Z");
  // The hooks stay readable, can be turned off and removed, and are otherwise not changed.
  assert.equal((await call(ADMIN, "GET", "/outcomes/alerts/hooks")).status, 200);
  const id = (await call(ADMIN, "GET", "/outcomes/alerts/hooks")).body.hooks[0].id;
  assert.equal((await call(ADMIN, "PATCH", `/outcomes/alerts/hooks/${id}`, { fix_count: 2 })).body.code, "license_expired");
  assert.equal((await call(ADMIN, "PATCH", `/outcomes/alerts/hooks/${id}`, { enabled: false })).status, 200);
  assert.equal((await call(ADMIN, "DELETE", `/outcomes/alerts/hooks/${id}`)).status, 200);
});
