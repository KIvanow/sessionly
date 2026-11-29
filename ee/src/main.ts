// The server with the Business and Enterprise features. Core-only installs run
// apps/server/src/index.ts instead. With no license installed this behaves exactly like the
// core server; the ee endpoints answer 403 license_required. With SESSIONLY_HOSTED=true it is
// a service many organisations share (hosted/), which takes no licenses.
import { runServer } from "@sessionly/server";
import { eeApi } from "./api.ts";
import { loadEeEnv } from "./config.ts";
import { Entitlements } from "./entitlements.ts";
import { accountsFrom, hostedNotes, hostedProblems } from "./hosted/config.ts";
import { reportsShownIn } from "./hosted/demo.ts";
import { hosting } from "./hosted/index.ts";
import { EE_MIGRATIONS } from "./migrate.ts";
import { alertJobs, outcomeAlertsApi } from "./outcomes/alerts.ts";
import { outcomePolicyApi, outcomePolicyHook } from "./outcomes/policy.ts";

const env = loadEeEnv();
const hosted = process.env.SESSIONLY_HOSTED === "true";

if (hosted) {
  const problems = hostedProblems(process.env);
  if (problems.length) {
    for (const problem of problems) console.error(`SESSIONLY_HOSTED: ${problem}`);
    process.exit(1);
  }
  for (const note of hostedNotes(process.env)) console.warn(note);
}

// One cache of the license for the routes, what the Action reads and the alerts job, so a license installed is seen by all.
const entitlements = new Entitlements();
// Alerts to addresses of the server's own network (and over HTTP): a server of your own may allow them.
const alerts = { allowPrivate: !hosted && process.env.SESSIONLY_ALERTS_ALLOW_PRIVATE === "true" };

await runServer({
  edition: "Business and Enterprise features",
  migrations: [EE_MIGRATIONS],
  extensions: () => [eeApi({ entitlements, org: env.org, hosted }), outcomePolicyApi(entitlements), outcomeAlertsApi(entitlements, alerts)],
  reportingPolicy: outcomePolicyHook(entitlements),
  // Not on a hosted service: licenses are a server of your own's, and a minute's look at every organisation is not.
  jobs: hosted ? undefined : alertJobs(entitlements, alerts),
  hosting: hosted
    ? (db) =>
        hosting(db, {
          accounts: accountsFrom(process.env),
          // Whatever else is wrong with the settings of a demo: reports there are never kept whole.
          demo: reportsShownIn(process.env),
        })
    : undefined,
});
