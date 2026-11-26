// Every tail book's own link for a leg, so a tailer can open the pick at
// their book, not only the poster's. Read from odds already cached when the
// leg was picked (all tail books ride along in those calls), so it never
// spends credits; anything not cached just gets no link.
import { cachedOdds } from './odds';
import { normName, normPlayer } from '../shared/grading';
import {
  marketLabel,
  pickerMarketKeys,
  TAIL_BOOKS,
  type OddsOutcome,
} from '../shared/markets';
import type { LegBookLinks } from '../shared/posts';

type LegPick = {
  sportKey: string;
  eventId?: string | null;
  marketKey: string;
  marketLabel?: string | null;
  playerName?: string | null;
  selection: string;
  line?: number | null;
};

/** The Odds API markets a stored leg could have come from, alternates too */
function sourceMarkets(leg: LegPick): string[] {
  if (leg.marketKey === 'h2h') return ['h2h'];
  if (leg.marketKey === 'spreads' || leg.marketKey === 'totals') {
    return [leg.marketKey, `alternate_${leg.marketKey}`];
  }
  return [...pickerMarketKeys(leg.sportKey)].filter(
    (k) => marketLabel(leg.sportKey, k) === leg.marketLabel
  );
}

/** Same side, same player or team, same line (books' spellings may differ) */
export function samePick(leg: LegPick, o: OddsOutcome): boolean {
  if (normName(o.name) !== normName(leg.selection)) return false;
  if (normPlayer(o.player ?? '') !== normPlayer(leg.playerName ?? '')) {
    return false;
  }
  if (leg.marketKey === 'h2h') return true;
  return (o.point ?? null) === (leg.line ?? null);
}

/** Each tail book's link + price for the leg, or its game page; null if none */
export function bookLinksFor(leg: LegPick): LegBookLinks | null {
  if (!leg.eventId) return null;
  const markets = sourceMarkets(leg);
  const odds = cachedOdds(leg.sportKey, leg.eventId, markets);
  const out: LegBookLinks = {};
  TAIL_BOOKS.forEach((book) => {
    const found = markets
      .flatMap((m) => odds.byBook[book]?.[m] ?? [])
      .find((o) => o.link && samePick(leg, o));
    const game = odds.eventLinks[book];
    if (found || game) {
      out[book] = {
        ...(found ? { link: found.link, price: found.price } : {}),
        ...(game ? { game } : {}),
      };
    }
  });
  return Object.keys(out).length ? out : null;
}
