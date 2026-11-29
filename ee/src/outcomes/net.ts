import { createHmac } from "node:crypto";
import { lookup as dnsLookup, type LookupAddress, type LookupAllOptions } from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";

// Sending an alert to the URL an admin gave, and nowhere else: a hook must not reach what only
// the server can (its own machine, the network it is on, a cloud's metadata). An address is
// checked before anything is sent to it, whether the URL names it or a name resolves to it, and
// the one checked is the one connected to.

/** IPv4 that is not the internet's: private, loopback, link-local, shared, reserved, documentation, multicast. */
const PRIVATE_V4: [string, number][] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];
/** Of IPv6, only global unicast, less Teredo, documentation and 6to4: no unique-local, link-local, multicast, mapped or NAT64. */
const GLOBAL_V6: [string, number] = ["2000::", 3];
const NOT_GLOBAL_V6: [string, number][] = [
  ["2001::", 32],
  ["2001:db8::", 32],
  ["2002::", 16],
];
/** Never, even where private addresses are allowed: a cloud's metadata, and "this host". */
const NEVER_V4: [string, number][] = [
  ["169.254.0.0", 16],
  ["0.0.0.0", 8],
];
const NEVER_V6: [string, number] = ["fe80::", 10];

const blocks = (v4: [string, number][], v6: [string, number][] = []) => {
  const list = new BlockList();
  for (const [net, prefix] of v4) list.addSubnet(net, prefix, "ipv4");
  for (const [net, prefix] of v6) list.addSubnet(net, prefix, "ipv6");
  return list;
};
const PRIVATE = blocks(PRIVATE_V4);
const GLOBAL = blocks([], [GLOBAL_V6]);
const NOT_GLOBAL = blocks([], NOT_GLOBAL_V6);
const NEVER = blocks(NEVER_V4, [NEVER_V6]);

/** An IPv6 address that is an IPv4 one written so (`::ffff:10.0.0.1`), as IPv4; else as it is. */
function asWritten(address: string): { address: string; family: "ipv4" | "ipv6" } {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return { address: mapped[1]!, family: "ipv4" };
  return { address, family: isIP(address) === 4 ? "ipv4" : "ipv6" };
}

/** Whether an alert may be sent to an address: one of the internet's, or (`allowPrivate`, self-hosted) any but metadata's. */
export function addressAllowed(address: string, allowPrivate = false): boolean {
  if (isIP(address) === 0) return false;
  const { address: a, family } = asWritten(address);
  if (NEVER.check(a, family)) return false;
  if (allowPrivate) return true;
  if (family === "ipv4") return !PRIVATE.check(a, "ipv4");
  return GLOBAL.check(a, "ipv6") && !NOT_GLOBAL.check(a, "ipv6");
}

/** The longest URL a hook may have. */
const MOST_URL = 2048;

/**
 * A hook's URL, checked: HTTPS (HTTP too, `allowPrivate`), no user or password, no fragment, at
 * most 2,048 characters, and, when it names an address, one an alert may be sent to. A name is
 * checked when an alert is sent, as it resolves then. The URL as kept, or why not.
 */
export function hookUrl(text: unknown, allowPrivate = false): { url: string } | { problem: string } {
  if (typeof text !== "string" || text.length === 0 || text.length > MOST_URL) return { problem: `a URL of at most ${MOST_URL} characters` };
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { problem: "not a URL" };
  }
  if (url.protocol !== "https:" && !(allowPrivate && url.protocol === "http:")) return { problem: "an https:// URL" };
  if (url.username || url.password) return { problem: "a URL without a user or password in it" };
  if (url.hash) return { problem: "a URL without a #fragment" };
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && !addressAllowed(host, allowPrivate)) return { problem: "a URL of an address on the internet" };
  return { url: url.href };
}

/** A URL as a list shows it: where it goes, not what its path holds (a Slack hook's path is its secret). */
export function maskedUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname === "/" && !u.search ? "/" : "/…"}`;
  } catch {
    return "…";
  }
}

/** The `Sessionly-Signature` header of a body sent at `t` (seconds): `t=…,v1=` HMAC-SHA256 of `t.body`, in hex. */
export function signature(secret: string, t: number, body: string): string {
  return `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
}

/** How a delivery went: the answer's status, or why there was none. */
export type Sent = { status: number; retryAfter: string | null } | { error: "address_refused" | "timeout" | "network" };

type Lookup = typeof dnsLookup;

class Refused extends Error {}

/**
 * Send `body` to `url` and say how it went, without following a redirect and in at most
 * `timeoutMs` in all. Only the status is kept: the answer is not read.
 */
export function deliver(
  url: string,
  body: string,
  headers: Record<string, string>,
  { allowPrivate = false, timeoutMs = 10_000, lookup = dnsLookup }: { allowPrivate?: boolean; timeoutMs?: number; lookup?: Lookup } = {},
): Promise<Sent> {
  return new Promise((resolve) => {
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      resolve({ error: "network" });
      return;
    }
    // Node connects to an address the URL names without asking `lookup`: checked here.
    const host = target.hostname.replace(/^\[|\]$/g, "");
    if (isIP(host) && !addressAllowed(host, allowPrivate)) {
      resolve({ error: "address_refused" });
      return;
    }
    // A name: every address it resolves to checked, and only those connected to.
    const guarded = ((hostname: string, options: LookupAllOptions, callback: (err: Error | null, address: string | LookupAddress[], family?: number) => void) => {
      lookup(hostname, { ...options, all: true }, (err, addresses) => {
        if (err) return callback(err, []);
        const all = addresses as LookupAddress[];
        if (all.length === 0 || all.some((a) => !addressAllowed(a.address, allowPrivate))) return callback(new Refused("refused"), []);
        if (options.all) return callback(null, all);
        callback(null, all[0]!.address, all[0]!.family);
      });
    }) as unknown as Lookup;
    const module = target.protocol === "http:" ? http : https;
    const request = module.request(
      target,
      {
        method: "POST",
        headers: { ...headers, "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) },
        agent: new module.Agent({ keepAlive: false }),
        lookup: guarded,
        signal: AbortSignal.timeout(timeoutMs),
      },
      (response) => {
        const retryAfter = response.headers["retry-after"];
        resolve({ status: response.statusCode ?? 0, retryAfter: typeof retryAfter === "string" ? retryAfter : null });
        response.destroy();
      },
    );
    request.on("error", (err) => {
      if (err instanceof Refused || (err as { cause?: unknown }).cause instanceof Refused) resolve({ error: "address_refused" });
      else if (err.name === "TimeoutError" || err.name === "AbortError") resolve({ error: "timeout" });
      else resolve({ error: "network" });
    });
    request.end(body);
  });
}
