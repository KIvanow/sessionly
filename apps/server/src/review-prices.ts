// What hosted review bots cost, as an organisation's admins enter it. Never
// guessed, as model prices are not: a bot with none has a cost that is not
// known (`reviewValue`, reviews.ts).
import type { ReviewPrice } from "@sessionly/schema";
import type { OrgDb } from "./db.ts";

/** Prices that do not fit, with why. */
export class BadPrices extends Error {}

/** No more bots than this have a price. */
export const MOST_PRICES = 50;
/** No price is more than this, in US dollars, and no bot has more seats. */
export const MOST_USD = 1_000_000;
export const MOST_SEATS = 100_000;

/** The organisation's prices, by login. */
export async function reviewPrices(db: OrgDb): Promise<ReviewPrice[]> {
  const [org] = await db.query<{ review_prices: unknown }>(`SELECT review_prices FROM orgs WHERE id = $1`, [db.orgId]);
  const kept = org?.review_prices;
  const list = typeof kept === "string" ? (JSON.parse(kept) as unknown) : kept;
  return Array.isArray(list) ? (list as ReviewPrice[]) : [];
}

/**
 * The prices as sent, checked: each bot once, by its login, by the seat
 * each month (with how many seats, 1 when not said) or by the pull request,
 * in US dollars. Throws for one that does not fit.
 */
export function checkPrices(body: unknown): Omit<ReviewPrice, "since">[] {
  const list = (body as { prices?: unknown } | null)?.prices;
  if (!Array.isArray(list) || list.length > MOST_PRICES) throw new BadPrices(`prices must be a list of at most ${MOST_PRICES}`);
  const logins = new Set<string>();
  return list.map((p: Record<string, unknown>) => {
    const login = typeof p?.login === "string" ? p.login.trim() : "";
    if (login === "" || login.length > 100) throw new BadPrices("each price needs the bot's login, of at most 100 characters");
    if (logins.has(login)) throw new BadPrices(`${login} has two prices`);
    logins.add(login);
    if (p.per !== "seat_month" && p.per !== "pull_request") throw new BadPrices("per must be seat_month or pull_request");
    if (typeof p.usd !== "number" || !Number.isFinite(p.usd) || p.usd < 0 || p.usd > MOST_USD) throw new BadPrices(`usd must be a number from 0 to ${MOST_USD}`);
    const seats = p.seats ?? null;
    if (seats !== null && (p.per !== "seat_month" || !Number.isInteger(seats) || (seats as number) < 1 || (seats as number) > MOST_SEATS)) {
      throw new BadPrices(`seats must be a whole number from 1 to ${MOST_SEATS}, for a price by the seat`);
    }
    return { login, per: p.per, usd: p.usd, seats: seats as number | null };
  });
}

/**
 * Put the prices in place of those there were. One that is as it was keeps
 * when it was entered; a new or changed one is entered now, and applies to
 * every pull request shown from then on, whenever it was opened.
 */
export async function setReviewPrices(db: OrgDb, prices: Omit<ReviewPrice, "since">[]): Promise<ReviewPrice[]> {
  const before = new Map((await reviewPrices(db)).map((p) => [p.login, p]));
  const now = new Date().toISOString();
  const same = (a: Omit<ReviewPrice, "since">, b: ReviewPrice | undefined) =>
    b !== undefined && a.per === b.per && a.usd === b.usd && (a.seats ?? null) === (b.seats ?? null);
  const kept = prices
    .map((p) => ({ ...p, since: same(p, before.get(p.login)) ? before.get(p.login)!.since : now }))
    .sort((a, b) => (a.login < b.login ? -1 : a.login > b.login ? 1 : 0));
  await db.query(`UPDATE orgs SET review_prices = $2::jsonb WHERE id = $1`, [db.orgId, JSON.stringify(kept)]);
  return kept;
}
