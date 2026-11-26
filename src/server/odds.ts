// The Odds API client with an in-memory cache. Credits are scarce (shared key),
// so game lines are cached per league, and event markets are cached per market
// so a category only pays for what isn't cached yet. Odds come from one book
// (LIVE_ODDS_BOOK) for now; the other tail books (TAIL_BOOKS) ride along in
// the same calls for free, so tailers can open the pick at their own book.
import { AsyncLocalStorage } from 'async_hooks';
import axios, { isAxiosError } from 'axios';
import fs from 'fs';
import path from 'path';
import prisma from './db';
import type {
  BookOdds,
  EventMarkets,
  OddsGame,
  OddsOutcome,
} from '../shared/markets';
import { GAME_MARKETS, gameMarkets, TAIL_BOOKS } from '../shared/markets';
import { siteDayKey } from '../shared/time';

const BASE_URL = 'https://api.the-odds-api.com/v4';

// In development (nodemon.json sets NODE_ENV) odds are kept for a day and
// saved to disk, so server restarts while coding don't spend credits.
const DEV = process.env.NODE_ENV === 'development';
const DAY = 24 * 60 * 60_000;
const GAMES_TTL = DEV ? DAY : 5 * 60_000;
const MARKET_TTL = DEV ? DAY : 10 * 60_000;
const DISK_DIR = path.resolve(__dirname, '..', '..', '.cache', 'odds');

export class OddsUnavailableError extends Error {}

type ApiOutcome = {
  name: string;
  description?: string;
  price: number;
  point?: number;
  link?: string | null;
  sid?: string | null;
};
type ApiBookmaker = {
  key: string;
  link?: string | null;
  markets: { key: string; outcomes: ApiOutcome[] }[];
};
type ApiEvent = {
  id: string;
  sport_key: string;
  commence_time: string;
  home_team: string;
  away_team: string;
  bookmakers: ApiBookmaker[];
};

// ---------- Tiny TTL cache (dedupes concurrent requests too) ----------

type Entry<T> = { expires: number; value: Promise<T> };
const cache = new Map<string, Entry<unknown>>();

/**
 * Loaded values, readable without awaiting (`cachedOdds`). Kept up to an hour
 * past expiry: book links stay good long after their prices go stale.
 */
const loaded = new Map<string, { expires: number; value: unknown }>();
const LOADED_GRACE = 60 * 60_000;

function remember(key: string, expires: number, value: unknown) {
  loaded.set(key, { expires, value });
  if (loaded.size > 2000) {
    const cutoff = Date.now() - LOADED_GRACE;
    loaded.forEach((v, k) => v.expires < cutoff && loaded.delete(k));
  }
}

const diskFile = (key: string) =>
  path.join(DISK_DIR, `${key.replace(/[^a-z0-9_-]/gi, '_')}.json`);

/** A fresh cache entry, falling back to the dev disk cache after a restart */
function peek<T>(key: string): Entry<T> | undefined {
  const hit = cache.get(key) as Entry<T> | undefined;
  if (hit && hit.expires > Date.now()) return hit;
  if (!DEV) return undefined;
  try {
    const saved = JSON.parse(fs.readFileSync(diskFile(key), 'utf8')) as {
      expires: number;
      value: T;
    };
    if (saved.expires <= Date.now()) return undefined;
    const entry = {
      expires: saved.expires,
      value: Promise.resolve(saved.value),
    };
    cache.set(key, entry);
    remember(key, saved.expires, saved.value);
    return entry;
  } catch {
    return undefined;
  }
}

/** A loaded value, fresh or under an hour stale, without fetching */
function loadedValue<T>(key: string): T | undefined {
  if (!loaded.has(key)) peek(key); // dev: pulls it off disk
  const hit = loaded.get(key);
  return hit && hit.expires + LOADED_GRACE > Date.now()
    ? (hit.value as T)
    : undefined;
}

function cached<T>(key: string, ttl: number, load: () => Promise<T>) {
  const hit = peek<T>(key);
  if (hit) return hit.value;
  const expires = Date.now() + ttl;
  const value = load();
  cache.set(key, { expires, value });
  // Never cache a failure
  value.then((v) => remember(key, expires, v)).catch(() => cache.delete(key));
  if (DEV) {
    value
      .then((v) =>
        fs.promises
          .mkdir(DISK_DIR, { recursive: true })
          .then(() =>
            fs.promises.writeFile(
              diskFile(key),
              JSON.stringify({ expires, value: v })
            )
          )
      )
      .catch(() => {});
  }
  return value;
}

// ---------- Requests ----------

let creditsRemaining: number | null = null;
export const oddsCreditsRemaining = () => creditsRemaining;

/**
 * Whose request is running, so a fresh call's credits land on them (the
 * admin page's usage). Set per request by the odds routes; cache hits never
 * reach `request`, so they cost nobody anything.
 */
const oddsCaller = new AsyncLocalStorage<string>();
export const runAsOddsCaller = (userId: string, fn: () => void) =>
  oddsCaller.run(userId, fn);

/** Adds a call's cost to the caller's day (best effort, never blocks odds) */
function recordUsage(userId: string, credits: number) {
  const day = siteDayKey(new Date());
  prisma.oddsUsage
    .upsert({
      where: { userId_day: { userId, day } },
      create: { userId, day, credits, calls: 1 },
      update: { credits: { increment: credits }, calls: { increment: 1 } },
    })
    .catch((err) => console.error('Could not record odds usage', err));
}

async function request<T>(endpoint: string, params: Record<string, string>) {
  const apiKey = process.env.ODDS_API_KEY;
  if (!apiKey) throw new OddsUnavailableError('Live odds are not configured');
  try {
    const res = await axios.get<T>(`${BASE_URL}${endpoint}`, {
      params: {
        apiKey,
        oddsFormat: 'american',
        includeLinks: 'true',
        includeSids: 'true',
        ...params,
      },
      timeout: 15_000,
    });
    const remaining = Number(res.headers['x-requests-remaining']);
    if (!Number.isNaN(remaining)) creditsRemaining = remaining;
    // What this call cost, per The Odds API
    const cost = Number(res.headers['x-requests-last']);
    const userId = oddsCaller.getStore();
    if (userId && Number.isFinite(cost)) recordUsage(userId, cost);
    return res.data;
  } catch (err) {
    const status = isAxiosError(err) ? err.response?.status : undefined;
    console.error(`Odds API ${endpoint} failed`, status ?? err);
    throw new OddsUnavailableError(
      status === 401 || status === 429
        ? 'Live odds are temporarily unavailable'
        : 'Could not load live odds'
    );
  }
}

export type CreditBalance = { used: number; remaining: number };

/**
 * The shared key's credits this billing month, from the free `/sports`
 * call (cached a minute). Includes the other project on the same key.
 */
export function getCreditBalance(): Promise<CreditBalance | null> {
  return cached('balance', 60_000, async () => {
    const apiKey = process.env.ODDS_API_KEY;
    if (!apiKey) return null;
    try {
      const res = await axios.get(`${BASE_URL}/sports`, {
        params: { apiKey },
        timeout: 10_000,
      });
      const used = Number(res.headers['x-requests-used']);
      const remaining = Number(res.headers['x-requests-remaining']);
      if (Number.isNaN(used) || Number.isNaN(remaining)) return null;
      creditsRemaining = remaining;
      return { used, remaining };
    } catch (err) {
      console.error('Odds API balance check failed', err);
      return null;
    }
  });
}

/** Books odds come from (`bookmakers` param). Up to 10 cost the same as one. */
const bookmakerKeys = async () => TAIL_BOOKS.join(',');

function toOutcome(o: ApiOutcome): OddsOutcome {
  return {
    name: o.name,
    ...(o.description ? { player: o.description } : {}),
    ...(o.point != null ? { point: o.point } : {}),
    price: o.price,
    ...(o.link ? { link: o.link } : {}),
    ...(o.sid ? { sid: o.sid } : {}),
  };
}

function toBooks(bookmakers: ApiBookmaker[]): Record<string, BookOdds> {
  return Object.fromEntries(
    bookmakers.map((b) => [
      b.key,
      {
        ...(b.link ? { link: b.link } : {}),
        markets: Object.fromEntries(
          b.markets.map((m) => [m.key, m.outcomes.map(toOutcome)])
        ),
      },
    ])
  );
}

// ---------- Public API ----------

/** Upcoming + live games with their game lines (spreads, totals, moneylines; fights only moneylines) */
export function getGames(sportKey: string): Promise<OddsGame[]> {
  return cached(`games:${sportKey}`, GAMES_TTL, async () => {
    const events = await request<ApiEvent[]>(`/sports/${sportKey}/odds`, {
      bookmakers: await bookmakerKeys(),
      markets: gameMarkets(sportKey).join(','),
    });

    // Keep Event rows current so posted legs can reference them
    await Promise.all(
      events.map((e) => {
        const data = {
          sportKey: e.sport_key,
          homeTeam: e.home_team,
          awayTeam: e.away_team,
          commenceTime: new Date(e.commence_time),
        };
        return prisma.event.upsert({
          where: { id: e.id },
          update: data,
          create: { id: e.id, ...data },
        });
      })
    );

    return events
      .map((e) => ({
        id: e.id,
        sportKey: e.sport_key,
        homeTeam: e.home_team,
        awayTeam: e.away_team,
        commenceTime: e.commence_time,
        books: toBooks(e.bookmakers),
      }))
      .sort((a, b) => a.commenceTime.localeCompare(b.commenceTime));
  });
}

type MarketSlice = {
  eventLinks: Record<string, string>;
  byBook: Record<string, OddsOutcome[]>;
};

/**
 * Player props / alternate lines for one game. Each market is cached on its
 * own, and one request fetches whichever of `marketKeys` aren't cached yet.
 */
export async function getEventMarkets(
  sportKey: string,
  eventId: string,
  marketKeys: string[]
): Promise<EventMarkets> {
  const key = (m: string) => `event:${eventId}:${m}`;
  const missing = marketKeys.filter((m) => !peek(key(m)));

  if (missing.length) {
    const fetched = (async () => {
      const event = await request<ApiEvent>(
        `/sports/${sportKey}/events/${eventId}/odds`,
        { bookmakers: await bookmakerKeys(), markets: missing.join(',') }
      );
      return toBooks(event.bookmakers);
    })();
    // A market no book offers is cached as empty, so it isn't asked for again
    missing.forEach((m) =>
      cached<MarketSlice>(key(m), MARKET_TTL, async () => {
        const books = await fetched;
        const slice: MarketSlice = { eventLinks: {}, byBook: {} };
        Object.entries(books).forEach(([book, odds]) => {
          if (odds.link) slice.eventLinks[book] = odds.link;
          if (odds.markets[m]) slice.byBook[book] = odds.markets[m];
        });
        return slice;
      })
    );
  }

  const slices = await Promise.all(
    marketKeys.map((m) => (cache.get(key(m)) as Entry<MarketSlice>).value)
  );

  const books: Record<string, BookOdds> = {};
  slices.forEach((slice, i) => {
    Object.entries(slice.byBook).forEach(([book, outcomes]) => {
      books[book] ??= { link: slice.eventLinks[book], markets: {} };
      books[book].markets[marketKeys[i]] = outcomes;
    });
  });
  return { eventId, books };
}

export type CachedOdds = {
  /** Each book's page for the game */
  eventLinks: Record<string, string>;
  /** book -> market key -> outcomes */
  byBook: Record<string, Record<string, OddsOutcome[]>>;
};

/**
 * Whatever of `marketKeys` is already cached for one game, every book, from
 * memory only: never fetches, so it costs no credits. Game lines come from
 * the league's game list, the rest from per-market slices.
 */
export function cachedOdds(
  sportKey: string,
  eventId: string,
  marketKeys: string[]
): CachedOdds {
  const out: CachedOdds = { eventLinks: {}, byBook: {} };
  const add = (book: string, market: string, outcomes: OddsOutcome[]) => {
    out.byBook[book] ??= {};
    out.byBook[book][market] = outcomes;
  };
  const game = loadedValue<OddsGame[]>(`games:${sportKey}`)?.find(
    (g) => g.id === eventId
  );
  if (game) {
    Object.entries(game.books).forEach(([book, odds]) => {
      if (odds.link) out.eventLinks[book] = odds.link;
      marketKeys
        .filter((m) => odds.markets[m])
        .forEach((m) => add(book, m, odds.markets[m]));
    });
  }
  marketKeys
    .filter((m) => !(GAME_MARKETS as readonly string[]).includes(m))
    .forEach((m) => {
      const slice = loadedValue<MarketSlice>(`event:${eventId}:${m}`);
      if (!slice) return;
      Object.entries(slice.eventLinks).forEach(([book, link]) => {
        out.eventLinks[book] ??= link;
      });
      Object.entries(slice.byBook).forEach(([book, os]) => add(book, m, os));
    });
  return out;
}
