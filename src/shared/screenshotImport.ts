// Building a slip from a screenshot of a sportsbook bet slip. Claude reads
// the picture into the legs below (server/slipReader.ts); this file matches
// each one to a FanDuel outcome in our odds, so the slip still auto-grades
// and tails like a picked one. Pure, so it's easy to test.
import { z } from 'zod';
import {
  LIVE_ODDS_BOOK,
  OddsGame,
  OddsOutcome,
  PICKER_CATEGORIES,
} from './markets';
import { isValidAmerican } from './odds';
import { normName, normPlayer } from './grading';
import type { ImportedPick, ImportGame } from './slipImport';

/** Player stats the reader may name: every picker prop market, base key */
export const PROP_MARKETS = [
  ...new Set(
    Object.values(PICKER_CATEGORIES).flatMap((cats) =>
      cats.flatMap((c) =>
        c.game
          ? []
          : c.markets.flatMap((m) => (m.key === 'team_totals' ? [] : m.key))
      )
    )
  ),
] as [string, ...string[]];

/** One leg as read off the screenshot */
export const readLegSchema = z.object({
  /** The leg as printed, for "couldn't find" messages */
  text: z.string(),
  kind: z.enum([
    'moneyline',
    'spread',
    'total',
    'team_total',
    'player_prop',
    'other',
  ]),
  /** The matchup the leg is on, as printed */
  awayTeam: z.string().nullable(),
  homeTeam: z.string().nullable(),
  /** Team picked (moneyline, spread, team total) */
  team: z.string().nullable(),
  player: z.string().nullable(),
  /** Prop market, from PROP_MARKETS */
  stat: z.enum(PROP_MARKETS).nullable(),
  side: z.enum(['over', 'under', 'yes']).nullable(),
  /** Spread (signed), total or prop line */
  line: z.number().nullable(),
  /** This leg's American odds, when printed */
  odds: z.number().nullable(),
});
export type ReadLeg = z.infer<typeof readLegSchema>;

export const readSlipSchema = z.object({
  /** False when the picture isn't a bet slip at all */
  isBetSlip: z.boolean(),
  /** Sportsbook name, if shown */
  book: z.string().nullable(),
  legs: z.array(readLegSchema),
  /** The whole slip's American odds (a parlay's price, boost included) */
  slipOdds: z.number().nullable(),
});
export type ReadSlip = z.infer<typeof readSlipSchema>;

export type ScreenshotImportResult = {
  /** Matched picks, in the slip's order */
  picks: ImportedPick[];
  /** Legs read that we couldn't find in the odds, as printed */
  missed: string[];
  /** The slip's price, when it's a parlay and it was printed */
  slipOdds: number | null;
  /** The book named on the screenshot */
  book: string | null;
};

/** "Cowboys" or "Dallas Cowboys" against "Dallas Cowboys": whole-word match */
export function teamMatches(gameTeam: string, read: string): boolean {
  const a = normName(gameTeam);
  const b = normName(read);
  if (!a || !b) return false;
  if (a === b) return true;
  const within = (long: string, short: string) =>
    ` ${long} `.includes(` ${short} `);
  return within(a, b) || within(b, a);
}

/**
 * The game a leg is on: both printed teams when there are two, else the
 * picked team. Live and upcoming games beat finished ones, then the
 * nearest start. Null when nothing (or nothing unambiguous) matches.
 */
export function findGame<G extends ImportGame>(
  games: G[],
  leg: ReadLeg,
  now: number
): G | null {
  const named = [leg.awayTeam, leg.homeTeam].filter((t): t is string => !!t);
  const sides = (g: G) => [g.awayTeam, g.homeTeam];
  let found: G[] = [];
  if (named.length === 2) {
    found = games.filter((g) =>
      named.every((t) => sides(g).some((s) => teamMatches(s, t)))
    );
  }
  if (!found.length) {
    const one = leg.team ?? (named.length === 1 ? named[0] : null);
    if (one) {
      found = games.filter((g) => sides(g).some((s) => teamMatches(s, one)));
    }
  }
  if (!found.length) return null;
  // Games longer than ~5h ago are over; rank by distance from now
  const score = (g: G) => {
    const t = Date.parse(g.commenceTime);
    return t < now - 5 * 3600_000 ? Infinity : Math.abs(t - now);
  };
  return [...found].sort((x, y) => score(x) - score(y))[0];
}

/** Which market keys a leg can sit in (main line first, then alternates) */
export function legMarketKeys(leg: ReadLeg): string[] {
  switch (leg.kind) {
    case 'moneyline':
      return ['h2h'];
    case 'spread':
      return ['spreads', 'alternate_spreads'];
    case 'total':
      return ['totals', 'alternate_totals'];
    case 'team_total':
      return ['team_totals', 'alternate_team_totals'];
    case 'player_prop':
      return leg.stat ? [leg.stat, `${leg.stat}_alternate`] : [];
    default:
      return [];
  }
}

const SIDE_NAMES = { over: 'Over', under: 'Under', yes: 'Yes' } as const;
const sideName = (side: ReadLeg['side']) => (side ? SIDE_NAMES[side] : null);

const samePoint = (a: number | undefined, b: number | null) =>
  a != null && b != null && Math.abs(a - b) < 0.01;

/** Whether a live-odds outcome is exactly the leg (side, line, team, player) */
export function outcomeMatches(leg: ReadLeg, o: OddsOutcome): boolean {
  switch (leg.kind) {
    case 'moneyline':
      return !!leg.team && teamMatches(o.name, leg.team);
    case 'spread':
      return (
        !!leg.team &&
        teamMatches(o.name, leg.team) &&
        samePoint(o.point, leg.line)
      );
    case 'total':
      return o.name === sideName(leg.side) && samePoint(o.point, leg.line);
    case 'team_total':
      return (
        !!leg.team &&
        !!o.player &&
        teamMatches(o.player, leg.team) &&
        o.name === sideName(leg.side) &&
        samePoint(o.point, leg.line)
      );
    case 'player_prop': {
      if (!leg.player || !o.player) return false;
      if (normPlayer(o.player) !== normPlayer(leg.player)) return false;
      if (o.name !== sideName(leg.side)) return false;
      return leg.side === 'yes' || samePoint(o.point, leg.line);
    }
    default:
      return false;
  }
}

/**
 * The leg in a game's FanDuel markets, or null. The printed odds replace
 * FanDuel's current price, since that's what the poster actually got.
 */
export function matchLeg(
  leg: ReadLeg,
  markets: Record<string, OddsOutcome[]>
): { marketKey: string; outcome: OddsOutcome } | null {
  // eslint-disable-next-line no-restricted-syntax
  for (const marketKey of legMarketKeys(leg)) {
    const outcome = (markets[marketKey] ?? []).find((o) =>
      outcomeMatches(leg, o)
    );
    if (outcome) {
      const price =
        leg.odds != null && isValidAmerican(leg.odds)
          ? leg.odds
          : outcome.price;
      return { marketKey, outcome: { ...outcome, price } };
    }
  }
  return null;
}

/** Market keys a leg needs loaded beyond the game lines (props, alt lines) */
export function extraMarketKeys(leg: ReadLeg): string[] {
  return legMarketKeys(leg).filter(
    (k) => !['h2h', 'spreads', 'totals'].includes(k)
  );
}

/** FanDuel's markets for a game: its lines plus any loaded extras */
export const fanduelMarkets = (
  game: OddsGame,
  extra: Record<string, OddsOutcome[]> = {}
) => ({ ...(game.books[LIVE_ODDS_BOOK]?.markets ?? {}), ...extra });
