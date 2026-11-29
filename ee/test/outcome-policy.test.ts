import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, test } from "node:test";
import { createApp, testDb, type Db } from "@sessionly/server";
import { eeApi } from "../src/api.ts";
import { Entitlements } from "../src/entitlements.ts";
import { signLicense } from "../src/license/license.ts";
import { migrateEe } from "../src/migrate.ts";
import { checkOutcomePolicy, outcomePolicyApi, outcomePolicyHook } from "../src/outcomes/policy.ts";
import { issuer, license } from "./harness.ts";

let db: Db;
let app: ReturnType<typeof createApp>;
const clock = { now: new Date("2026-06-01T00:00:00Z") };
const ADMIN = "admin-secret";
const CI = "ci-secret";
let member = "";

before(async () => {
  db = await testDb();
  await migrateEe(db);
  const ent = new Entitlements(() => clock.now, issuer.publicKey, 0);
  app = createApp(db, {
    bootstrap: { token: ADMIN, email: "boss@example.com" },
    extensions: [eeApi({ entitlements: ent, org: "acme", now: () => clock.now }), outcomePolicyApi(ent, () => clock.now)],
    reportingPolicy: outcomePolicyHook(ent),
  });
  const created = await app.request("/api/v1/tokens", {
    method: "POST",
    headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
    body: JSON.stringify({ email: "ann@example.com" }),
  });
  member = ((await created.json()) as { token: string }).token;
  await db.query(`INSERT INTO tokens (org_id, id, token_hash, email, role) VALUES ('default', 't-ci', $1, 'ci@example.com', 'ci')`, [
    createHash("sha256").update(CI).digest("hex"),
  ]);
});
after(() => db.close());

async function call(token: string, method: string, path: string, body?: unknown) {
  const response = await app.request(`/api/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as any };
}
const install = (overrides = {}) => call(ADMIN, "POST", "/license", { license: signLicense(license(overrides), issuer.privateKey) });

test("a policy is checked: lists or null, words of letters and digits, check names with few wildcards", () => {
  const code = (body: unknown) => {
    try {
      checkOutcomePolicy(body);
      return "ok";
    } catch (err) {
      return (err as { code?: string }).code;
    }
  };
  assert.deepEqual(checkOutcomePolicy({ fix_words: [" Fix", "fix", "Bug"], ci_ignore: ["lint **", "deploy*"] }), {
    fix_words: ["fix", "bug"],
    bug_labels: null,
    ci_ignore: ["lint *", "deploy*"],
    ci_only: null,
  });
  assert.equal(code({}), "ok");
  assert.equal(code({ fix_words: [] }), "bad_policy");
  assert.equal(code({ fix_words: ["two words"] }), "bad_policy");
  assert.equal(code({ fix_words: ["a".repeat(33)] }), "bad_policy");
  // A wildcard alone names every check: as good as CI off for every repository.
  assert.equal(code({ ci_ignore: ["*"] }), "bad_policy");
  assert.equal(code({ ci_only: ["**"] }), "bad_policy");
  assert.equal(code({ ci_ignore: ["deploy *"] }), "ok");
  // A word is checked as written, then lowercased, as the Action reads it.
  assert.equal(code({ fix_words: ["İptal"] }), "ok");
  assert.equal(code({ fix_words: Array.from({ length: 65 }, (_, i) => `w${i}`) }), "bad_policy");
  assert.equal(code({ ci_only: ["a*b*c*d*e*f"] }), "bad_policy");
  assert.equal(code({ ci_only: ["tab\there"] }), "bad_policy");
  assert.equal(code({ ci_only: "lint" }), "bad_policy");
  assert.equal(code({ ci_only: [1] }), "bad_policy");
  assert.equal(code({ check_names: true }), "bad_policy");
  // Half of a character cut in two is refused here, not by the database.
  assert.equal(code({ ci_only: ["lint\ud800"] }), "bad_policy");
  // Who set it and when, as GET answers them, are passed over.
  assert.equal(code({ fix_words: ["fix"], updated_by: "boss@example.com", updated_at: "2026-06-01T00:00:00.000Z" }), "ok");
  assert.equal(code([]), "bad_policy");
  // A check name with a comma in it is one name (a matrix's), not two.
  assert.deepEqual(checkOutcomePolicy({ ci_only: ["test (ubuntu, 20)"] }).ci_only, ["test (ubuntu, 20)"]);
});

test("without the feature the Action is told nothing, and the policy's routes say a license is needed", async () => {
  assert.deepEqual((await call(CI, "GET", "/prs/policy")).body, { policy: null });
  assert.equal((await call(member, "GET", "/outcomes/policy")).body.code, "license_required");
  // A license of another feature only: still nothing.
  assert.equal((await install({ id: "lic_content" })).status, 201);
  assert.deepEqual((await call(CI, "GET", "/prs/policy")).body, { policy: null });
});

test("an admin sets the policy, every repository's Action reads it, and a ci token reaches no other ee route", async () => {
  // In place of the one before (installed the same moment, it would tie with it).
  await db.query(`DELETE FROM ee_licenses`);
  assert.equal((await install({ id: "lic_outcomes", features: ["content_policy", "outcome_policy"] })).status, 201);
  // None set yet.
  assert.deepEqual((await call(CI, "GET", "/prs/policy")).body, { policy: null });
  assert.deepEqual((await call(member, "GET", "/outcomes/policy")).body, { fix_words: null, bug_labels: null, ci_ignore: null, ci_only: null, updated_by: null, updated_at: null });
  assert.equal((await call(member, "PUT", "/outcomes/policy", { fix_words: ["fix"] })).body.code, "admins_only");
  assert.equal((await call(ADMIN, "PUT", "/outcomes/policy", "not json")).body.code, "bad_policy");
  assert.equal((await call(ADMIN, "PUT", "/outcomes/policy", { fix_words: [] })).body.code, "bad_policy");
  assert.equal((await call(ADMIN, "PUT", "/outcomes/policy", { fix_words: ["x".repeat(10)], ci_only: ["y".repeat(200)].concat(Array(60).fill("z")) })).status, 400);
  const set = await call(ADMIN, "PUT", "/outcomes/policy", { fix_words: ["Fix", "repair"], ci_ignore: ["lint", "deploy (prod, eu)"] });
  assert.equal(set.status, 200);
  assert.equal(set.body.updated_by, "boss@example.com");
  const read = (await call(CI, "GET", "/prs/policy")).body.policy;
  assert.deepEqual(read, { fix_words: ["fix", "repair"], bug_labels: null, ci_ignore: ["lint", "deploy (prod, eu)"], ci_only: null, updated_at: "2026-06-01T00:00:00.000Z" });
  // Who changed it is not the Action's.
  assert.equal("updated_by" in read, false);
  assert.equal((await call(CI, "GET", "/outcomes/policy")).status, 403);
  assert.equal((await call(CI, "PUT", "/outcomes/policy", { fix_words: ["x"] })).status, 403);
  // What GET answered can be sent back as it is.
  const got = (await call(member, "GET", "/outcomes/policy")).body;
  assert.equal((await call(ADMIN, "PUT", "/outcomes/policy", { ...got, bug_labels: ["defect"] })).status, 200);
  // At the limits of every field, a policy is not too large.
  const longest = Array.from({ length: 50 }, (_, i) => `${"c".repeat(196)}${String(i).padStart(4, "0")}`);
  assert.equal((await call(ADMIN, "PUT", "/outcomes/policy", { ci_ignore: longest, ci_only: longest })).status, 200);
  // Of characters outside ASCII too, each escaped as some clients send it, and laid out on lines.
  const wide = Array.from({ length: 50 }, (_, i) => `${"界".repeat(196)}${String(i).padStart(4, "0")}`);
  const words = Array.from({ length: 64 }, (_, i) => `${"ж".repeat(28)}${String(i).padStart(4, "0")}`);
  const escaped = JSON.stringify({ fix_words: words, bug_labels: words, ci_ignore: wide, ci_only: wide }, null, 2).replace(/[^\x00-\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  assert.ok(Buffer.byteLength(escaped) > 140_000);
  assert.equal((await call(ADMIN, "PUT", "/outcomes/policy", escaped)).status, 200);
  assert.equal((await call(ADMIN, "PUT", "/outcomes/policy", `{"fix_words": ["fix"]${" ".repeat(300_000)}}`)).body.code, "bad_policy");
  // A word whose lowercase is no word is kept as written, and what GET answers is taken again.
  const turkish = await call(ADMIN, "PUT", "/outcomes/policy", { fix_words: ["İptal", "İPTAL", "Fix"] });
  assert.deepEqual(turkish.body.fix_words, ["İptal", "fix"]);
  const again = (await call(member, "GET", "/outcomes/policy")).body;
  assert.equal((await call(ADMIN, "PUT", "/outcomes/policy", again)).status, 200);
  assert.deepEqual((await call(CI, "GET", "/prs/policy")).body.policy.fix_words, ["İptal", "fix"]);
  // Setting it again replaces it whole: a field left out is each repository's own again.
  await call(ADMIN, "PUT", "/outcomes/policy", { bug_labels: ["defect"] });
  assert.deepEqual((await call(CI, "GET", "/prs/policy")).body.policy.fix_words, null);
});

test("a license may name a feature this server does not have: it installs, allows nothing, and is said to be newer", async () => {
  await db.query(`DELETE FROM ee_licenses`);
  const newer = await install({ id: "lic_newer", features: ["content_policy", "outcome_policy", "future_thing"] });
  assert.equal(newer.status, 201);
  assert.deepEqual(newer.body.featuresUnknown, ["future_thing"]);
  // Asked as the Action asks, which goes by the license's features, not by a policy being kept.
  assert.notEqual((await call(CI, "GET", "/prs/policy")).body.policy, null);
});

test("after the license lapses the policy still reaches the Action, can no longer be changed, and can be cleared", async () => {
  // Of its own: a license and a policy, then the time past the license and its grace.
  await db.query(`DELETE FROM ee_licenses`);
  assert.equal((await install({ id: "lic_lapsing", features: ["outcome_policy"] })).status, 201);
  assert.equal((await call(ADMIN, "PUT", "/outcomes/policy", { bug_labels: ["defect"] })).status, 200);
  const before = clock.now;
  clock.now = new Date("2027-02-01T00:00:00Z");
  try {
    assert.deepEqual((await call(CI, "GET", "/prs/policy")).body.policy.bug_labels, ["defect"]);
    const blocked = await call(ADMIN, "PUT", "/outcomes/policy", { fix_words: ["fix"] });
    assert.deepEqual([blocked.status, blocked.body.code], [403, "license_expired"]);
    // An admin can still leave every field to the repositories, and only an admin.
    assert.equal((await call(member, "DELETE", "/outcomes/policy")).body.code, "admins_only");
    assert.equal((await call(ADMIN, "DELETE", "/outcomes/policy")).status, 200);
    assert.deepEqual((await call(CI, "GET", "/prs/policy")).body, { policy: null });
    // Kept under a license that no longer names the feature: shown, and cleared, not hidden to come back.
    clock.now = before;
    assert.equal((await call(ADMIN, "PUT", "/outcomes/policy", { ci_only: ["tests"] })).status, 200);
    await db.query(`DELETE FROM ee_licenses`);
    assert.equal((await install({ id: "lic_other", features: ["content_policy"] })).status, 201);
    assert.equal((await call(CI, "GET", "/prs/policy")).body.policy, null);
    assert.deepEqual((await call(member, "GET", "/outcomes/policy")).body.ci_only, ["tests"]);
    assert.equal((await call(ADMIN, "DELETE", "/outcomes/policy")).status, 200);
    assert.equal((await call(member, "GET", "/outcomes/policy")).body.code, "license_required");
  } finally {
    clock.now = before;
  }
});
