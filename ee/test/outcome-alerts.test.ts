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
import { alertRun, outcomeAlertsApi } from "../src/outcomes/alerts.ts";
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
  for (const ip of ["10.1.2.3", "127.0.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "192.168.1.1", "::1", "fc00::1", "fe80::1", "::ffff:10.0.0.1", "64:ff9b::a00:1", "2001:db8::1", "224.0.0.1"]) {
    assert.equal(addressAllowed(ip), false, ip);
  }
  for (const ip of ["93.184.216.34", "2606:4700::1111"]) assert.equal(addressAllowed(ip), true, ip);
  // A server of your own may allow its network, but never metadata.
  assert.equal(addressAllowed("10.1.2.3", true), true);
  assert.equal(addressAllowed("169.254.169.254", true), false);
  assert.equal(addressAllowed("::ffff:169.254.169.254", true), false);
  // URLs: the forms Node reads as an address are checked as one.
  for (const url of ["https://2130706433/", "https://0x7f.1/", "https://0177.0.0.1/", "https://0/", "https://[::1]/hook", "http://example.com/", "https://u:p@example.com/", "https://example.com/#x", "nope"]) {
    assert.ok("problem" in hookUrl(url), url);
  }
  assert.deepEqual(hookUrl("https://hooks.example.com/a?b=1"), { url: "https://hooks.example.com/a?b=1" });
  assert.deepEqual(hookUrl("http://10.0.0.5:8080/in", true), { url: "http://10.0.0.5:8080/in" });
  assert.equal(maskedUrl("https://hooks.slack.com/services/T0/B0/secret"), "https://hooks.slack.com/…");
  // A name that resolves to a private address: refused before anything is sent.
  let looked = 0;
  const lookup = ((_: string, options: { all?: boolean }, callback: (e: Error | null, a: unknown) => void) => {
    looked++;
    assert.equal(options.all, true);
    callback(null, [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.7", family: 4 }]);
  }) as never;
  assert.deepEqual(await deliver("https://inside.example.com/", "{}", {}, { lookup }), { error: "address_refused" });
  assert.equal(looked, 1);
  assert.deepEqual(await deliver("https://127.0.0.1:1/", "{}", {}), { error: "address_refused" });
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
  // At most ten.
  for (let i = 1; i < 10; i++) assert.equal((await call(ADMIN, "POST", "/outcomes/alerts/hooks", { url: `https://h${i}.example.com/`, events: ["revert"] })).status, 201);
  assert.equal(await bad({ url: "https://h11.example.com/", events: ["revert"] }), "too_many_hooks");
  for (const hook of (await call(ADMIN, "GET", "/outcomes/alerts/hooks")).body.hooks.filter((x: any) => x.id !== made.body.id)) {
    assert.equal((await call(ADMIN, "DELETE", `/outcomes/alerts/hooks/${hook.id}`)).status, 200);
  }
  // A test is queued for the job, which sends it signed with the secret now.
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

test("once the license lapses past its grace, nothing is sent and what waits fails", async () => {
  await db.query(`UPDATE ee_outcome_alerts SET status = 'pending', next_at = now() - interval '1 minute', claimed_by = NULL, claimed_until = NULL WHERE repo = 'github.com/acme/retry'`);
  clock.now = new Date("2027-03-01T00:00:00Z");
  const out = sender();
  await alertRun(org, ent, { now: () => clock.now, send: out.send });
  assert.equal(out.sent.length, 0);
  const [row] = await db.query<{ status: string; last_error: string }>(`SELECT status, last_error FROM ee_outcome_alerts WHERE repo = 'github.com/acme/retry'`);
  assert.deepEqual([row!.status, row!.last_error], ["failed", "license"]);
  // The hooks stay readable.
  assert.equal((await call(ADMIN, "GET", "/outcomes/alerts/hooks")).status, 200);
});
