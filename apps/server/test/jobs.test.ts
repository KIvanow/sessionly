import assert from "node:assert/strict";
import { test } from "node:test";
import type { Db } from "../src/db.ts";
import { runJobs, type Job } from "../src/run.ts";
import { testDb } from "../src/testing.ts";

const until = async (done: () => boolean) => {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
};

test("a job runs for each organisation not deleted, in its transactions only, and stopping waits for it", async () => {
  const db: Db = await testDb();
  const running: { stop(): Promise<void> }[] = [];
  let slow: () => void = () => {};
  try {
    await db.query(`INSERT INTO orgs (id, name) VALUES ('acme', 'Acme'), ('gone', 'Gone'), ('zeta', 'Zeta')`);
    await db.query(`UPDATE orgs SET deleted_at = now() WHERE id = 'gone'`);
    await db.query(`INSERT INTO tokens (org_id, id, token_hash, email, role) VALUES ('acme', 't-a', 'h-a', 'a@acme.example', 'admin'), ('zeta', 't-z', 'h-z', 'z@zeta.example', 'admin')`);
    const seen: { org: string; tokens: string[] }[] = [];
    const job: Job = {
      name: "test job",
      everyMs: 5,
      async run(org) {
        // What the organisation's transaction sees of a table every organisation has rows in: its own.
        const rows = await org.inOrg((tx) => tx.query<{ id: string }>(`SELECT id FROM tokens ORDER BY id`));
        seen.push({ org: org.id, tokens: rows.map((r) => r.id) });
        if (org.id === "zeta") throw new Error("this one fails");
      },
    };
    const jobs = runJobs(db, [job]);
    running.push(jobs);
    await until(() => seen.length >= 3);
    await jobs.stop();
    const once = seen.filter((s) => s.org !== "default").slice(0, 2);
    assert.deepEqual(once, [
      { org: "acme", tokens: ["t-a"] },
      { org: "zeta", tokens: ["t-z"] },
    ]);
    assert.ok(!seen.some((s) => s.org === "gone"));
    // A run going on when it stops is waited for, and no other starts.
    let started = 0;
    let ended = 0;
    const waiting: Job = {
      name: "slow job",
      everyMs: 5,
      async run(_, signal) {
        started++;
        await new Promise<void>((resolve) => {
          slow = resolve;
          signal.addEventListener("abort", () => setTimeout(resolve, 20));
        });
        ended++;
      },
    };
    const second = runJobs(db, [waiting]);
    running.push(second);
    await until(() => started > 0);
    await second.stop();
    assert.equal(ended, started);
    const after = started;
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(started, after);
    slow();
  } finally {
    // Stopped before the database closes, whatever failed: no timer runs on against it.
    slow();
    for (const jobs of running) await jobs.stop();
    await db.close();
  }
});
