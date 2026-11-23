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

/** A game the reader can put a leg on */
export type SlipGame = Pick<
  OddsGame,
  'sportKey' | 'awayTeam' | 'homeTeam' | 'commenceTime'
>;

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
  /** Code of the leg's game in the list sent with the picture ("g3") */
  game: z.string().nullable(),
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

/**
 * Why a leg wasn't added: its game isn't in our lists (or the teams weren't
 * recognized), we don't carry that kind of bet, or the game is there but
 * the pick couldn't be pinned down (no line, a team not in the game).
 */
export type MissReason = 'game' | 'market' | 'line';
export type MissedLeg = { text: string; reason: MissReason };

export const MISS_REASONS: Record<MissReason, string> = {
  game: 'Couldn’t find this game in our upcoming or live games',
  market: 'We don’t carry this kind of bet yet',
  line: 'Couldn’t read the side or line clearly',
};

export type ScreenshotImportResult = {
  /** Matched picks, in the slip's order */
  picks: ImportedPick[];
  /** Legs read that we couldn't find in the odds */
  missed: MissedLeg[];
  /** The slip's price, when it's a parlay and it was printed */
  slipOdds: number | null;
  /** The book named on the screenshot */
  book: string | null;
};

const nickname = (s: string) => s.split(' ').pop() ?? '';

/**
 * How well a printed team names one of ours: 2 for the full name or a
 * whole-word part of it ("Cowboys", "Dallas Cowboys"), 1 for only the same
 * nickname under a short city ("NY Knicks", "LA Clippers"), else 0.
 */
export function teamScore(gameTeam: string, read: string): 0 | 1 | 2 {
  const a = normName(gameTeam);
  const b = normName(read);
  if (!a || !b) return 0;
  const within = (long: string, short: string) =>
    ` ${long} `.includes(` ${short} `);
  if (a === b || within(a, b) || within(b, a)) return 2;
  const nick = nickname(a);
  return nick.length > 2 && nick === nickname(b) ? 1 : 0;
}

/** Whether a printed team is one of ours, nickname matches included */
export const teamMatches = (gameTeam: string, read: string) =>
  teamScore(gameTeam, read) > 0;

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
  const best = (g: G, t: string) =>
    Math.max(teamScore(g.awayTeam, t), teamScore(g.homeTeam, t));
  /** Games every team names, full-name matches before nickname-only ones */
  const matching = (teams: string[]) => {
    const scored = games
      .map((g) => ({ g, scores: teams.map((t) => best(g, t)) }))
      .filter(({ scores }) => scores.every((n) => n > 0));
    const strong = scored.filter(({ scores }) => scores.every((n) => n === 2));
    return (strong.length ? strong : scored).map(({ g }) => g);
  };
  let found: G[] = named.length === 2 ? matching(named) : [];
  if (!found.length) {
    const one = leg.team ?? (named.length === 1 ? named[0] : null);
    if (one) found = matching([one]);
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

/** Price when a leg's odds weren't printed and the book has nothing close */
export const DEFAULT_LEG_ODDS = -110;

/**
 * A leg FanDuel doesn't list exactly (the line moved, an alt it dropped,
 * another book's number), built from what was read, like a custom leg: the
 * game, market, team / player, side and line, no book link, so it still
 * auto-grades and Tail lists it as a per-pick add. Teams use the game's own
 * names and players the book's spelling when it lists them, so ESPN matches.
 * The price is the printed one, else the book's nearest line for that pick,
 * else DEFAULT_LEG_ODDS. Null when it can't be pinned down (no line, a team
 * that isn't in the game, a bet type we don't carry).
 */
export function legAsRead(
  leg: ReadLeg,
  game: Pick<OddsGame, 'awayTeam' | 'homeTeam'>,
  markets: Record<string, OddsOutcome[]>
): { marketKey: string; outcome: OddsOutcome } | null {
  const keys = legMarketKeys(leg);
  if (!keys.length) return null;
  const marketKey = keys[0];
  const team = leg.team
    ? [game.awayTeam, game.homeTeam]
        .map((t) => ({ t, n: teamScore(t, leg.team!) }))
        .filter(({ n }) => n > 0)
        .sort((a, b) => b.n - a.n)[0]?.t
    : undefined;
  const side = sideName(leg.side);
  const hasLine = leg.line != null && Number.isFinite(leg.line);

  let outcome: Omit<OddsOutcome, 'price'>;
  switch (leg.kind) {
    case 'moneyline':
      if (!team) return null;
      outcome = { name: team };
      break;
    case 'spread':
      if (!team || !hasLine) return null;
      outcome = { name: team, point: leg.line! };
      break;
    case 'total':
      if (!hasLine || (side !== 'Over' && side !== 'Under')) return null;
      outcome = { name: side, point: leg.line! };
      break;
    case 'team_total':
      if (!team || !hasLine || (side !== 'Over' && side !== 'Under')) {
        return null;
      }
      outcome = { name: side, player: team, point: leg.line! };
      break;
    case 'player_prop': {
      if (!leg.player || !side) return null;
      if (side !== 'Yes' && !hasLine) return null;
      const listed = keys
        .flatMap((k) => markets[k] ?? [])
        .find(
          (o) => o.player && normPlayer(o.player) === normPlayer(leg.player!)
        );
      outcome = {
        name: side,
        player: listed?.player ?? leg.player,
        ...(side === 'Yes' ? {} : { point: leg.line! }),
      };
      break;
    }
    default:
      return null;
  }

  let price = leg.odds != null && isValidAmerican(leg.odds) ? leg.odds : null;
  if (price == null) {
    // The book's price for the same pick at the nearest line
    const same = keys
      .flatMap((k) => markets[k] ?? [])
      .filter(
        (o) =>
          o.name === outcome.name &&
          (outcome.player == null ||
            (o.player != null &&
              normPlayer(o.player) === normPlayer(outcome.player)))
      )
      .sort(
        (a, b) =>
          Math.abs((a.point ?? 0) - (outcome.point ?? 0)) -
          Math.abs((b.point ?? 0) - (outcome.point ?? 0))
      );
    price = same[0]?.price ?? DEFAULT_LEG_ODDS;
  }
  return { marketKey, outcome: { ...outcome, price } };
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
