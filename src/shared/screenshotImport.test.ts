import { describe, expect, it } from 'vitest';
import type { OddsGame } from './markets';
import {
  extraMarketKeys,
  fanduelMarkets,
  DEFAULT_LEG_ODDS,
  findGame,
  legAsRead,
  matchLeg,
  ReadLeg,
  readSlipSchema,
  teamMatches,
  teamScore,
} from './screenshotImport';

const leg = (over: Partial<ReadLeg>): ReadLeg => ({
  text: 'leg',
  kind: 'other',
  game: null,
  awayTeam: null,
  homeTeam: null,
  team: null,
  player: null,
  stat: null,
  side: null,
  line: null,
  odds: null,
  ...over,
});

const NOW = Date.parse('2026-11-22T18:00:00Z');

const game = (
  id: string,
  awayTeam: string,
  homeTeam: string,
  commenceTime: string,
  markets: OddsGame['books'][string]['markets'] = {}
): OddsGame => ({
  id,
  sportKey: 'americanfootball_nfl',
  awayTeam,
  homeTeam,
  commenceTime,
  books: { fanduel: { markets } },
});

const eaglesCowboys = game(
  'g1',
  'Philadelphia Eagles',
  'Dallas Cowboys',
  '2026-11-22T21:25:00Z',
  {
    h2h: [
      { name: 'Philadelphia Eagles', price: -150 },
      { name: 'Dallas Cowboys', price: 130 },
    ],
    spreads: [
      { name: 'Philadelphia Eagles', point: -3, price: -110 },
      { name: 'Dallas Cowboys', point: 3, price: -110 },
    ],
    totals: [
      { name: 'Over', point: 47.5, price: -110 },
      { name: 'Under', point: 47.5, price: -110 },
    ],
  }
);
const games = [
  game('old', 'Philadelphia Eagles', 'Dallas Cowboys', '2026-09-07T00:20:00Z'),
  eaglesCowboys,
  game('g2', 'Detroit Lions', 'Chicago Bears', '2026-11-22T18:00:00Z'),
];

describe('teamMatches', () => {
  it('takes a full name or a whole-word nickname', () => {
    expect(teamMatches('Dallas Cowboys', 'Dallas Cowboys')).toBe(true);
    expect(teamMatches('Dallas Cowboys', 'Cowboys')).toBe(true);
    expect(teamMatches('Dallas Cowboys', 'DAL Cowboys')).toBe(true);
    expect(teamMatches('Dallas Cowboys', 'DAL')).toBe(false);
    expect(teamMatches('Hawaii Rainbow Warriors', "Hawai'i")).toBe(true);
  });
  it("doesn't match part of a word", () => {
    expect(teamMatches('Chicago Bears', 'Bear')).toBe(false);
  });
});

describe('teamScore', () => {
  it('ranks full names over nickname-only matches', () => {
    expect(teamScore('New York Knicks', 'New York Knicks')).toBe(2);
    expect(teamScore('New York Knicks', 'Knicks')).toBe(2);
    expect(teamScore('New York Knicks', 'NY Knicks')).toBe(1);
    expect(teamScore('Los Angeles Clippers', 'LA Clippers')).toBe(1);
    expect(teamScore('Boston Celtics', 'NY Knicks')).toBe(0);
  });
});

describe('findGame', () => {
  it('takes short city names like NY and LA', () => {
    const nba = [
      game('k', 'New York Knicks', 'Boston Celtics', '2026-11-22T19:00:00Z'),
    ];
    expect(
      findGame(
        nba,
        leg({ awayTeam: 'NY Knicks', homeTeam: 'BOS Celtics' }),
        NOW
      )?.id
    ).toBe('k');
  });
  it('prefers a full-name match over a shared nickname', () => {
    const cfb = [
      game('lsu', 'LSU Tigers', 'Alabama Crimson Tide', '2026-11-22T19:00:00Z'),
      game('aub', 'Auburn Tigers', 'Georgia Bulldogs', '2026-11-22T19:00:00Z'),
    ];
    expect(findGame(cfb, leg({ team: 'Auburn Tigers' }), NOW)?.id).toBe('aub');
  });
  it('matches both printed teams and skips games already played', () => {
    const g = findGame(
      games,
      leg({ awayTeam: 'Eagles', homeTeam: 'Cowboys' }),
      NOW
    );
    expect(g?.id).toBe('g1');
  });
  it('falls back to the picked team', () => {
    expect(findGame(games, leg({ team: 'Lions' }), NOW)?.id).toBe('g2');
  });
  it('gives up when nothing matches', () => {
    expect(findGame(games, leg({ team: 'Packers' }), NOW)).toBeNull();
  });
});

describe('matchLeg', () => {
  const markets = fanduelMarkets(eaglesCowboys, {
    alternate_spreads: [{ name: 'Dallas Cowboys', point: 6.5, price: -250 }],
    player_pass_yds: [
      { name: 'Over', player: 'Jalen Hurts', point: 224.5, price: -115 },
      { name: 'Under', player: 'Jalen Hurts', point: 224.5, price: -115 },
    ],
    player_anytime_td: [{ name: 'Yes', player: 'CeeDee Lamb', price: 120 }],
  });

  it('finds a moneyline and keeps the printed odds', () => {
    const hit = matchLeg(
      leg({ kind: 'moneyline', team: 'Cowboys', odds: 135 }),
      markets
    );
    expect(hit?.marketKey).toBe('h2h');
    expect(hit?.outcome.name).toBe('Dallas Cowboys');
    expect(hit?.outcome.price).toBe(135);
  });
  it('looks in alternate spreads when the main line differs', () => {
    const hit = matchLeg(
      leg({ kind: 'spread', team: 'Cowboys', line: 6.5 }),
      markets
    );
    expect(hit?.marketKey).toBe('alternate_spreads');
    expect(hit?.outcome.price).toBe(-250);
  });
  it('needs the exact line and side', () => {
    expect(
      matchLeg(leg({ kind: 'total', side: 'over', line: 48.5 }), markets)
    ).toBeNull();
    expect(
      matchLeg(leg({ kind: 'total', side: 'under', line: 47.5 }), markets)
        ?.outcome.name
    ).toBe('Under');
  });
  it('matches props by player, side and line', () => {
    const hit = matchLeg(
      leg({
        kind: 'player_prop',
        player: 'Jalen Hurts',
        stat: 'player_pass_yds',
        side: 'over',
        line: 224.5,
        odds: 50,
      }),
      markets
    );
    expect(hit?.marketKey).toBe('player_pass_yds');
    // Nonsense printed odds fall back to the book's price
    expect(hit?.outcome.price).toBe(-115);
  });
  it('matches a yes prop with no line', () => {
    const hit = matchLeg(
      leg({
        kind: 'player_prop',
        player: 'CeeDee Lamb',
        stat: 'player_anytime_td',
        side: 'yes',
      }),
      markets
    );
    expect(hit?.outcome.player).toBe('CeeDee Lamb');
  });
});

describe('extraMarketKeys', () => {
  it('skips the game lines already loaded', () => {
    expect(extraMarketKeys(leg({ kind: 'spread' }))).toEqual([
      'alternate_spreads',
    ]);
    expect(extraMarketKeys(leg({ kind: 'moneyline' }))).toEqual([]);
    expect(
      extraMarketKeys(leg({ kind: 'player_prop', stat: 'player_points' }))
    ).toEqual(['player_points', 'player_points_alternate']);
  });
});

describe('readSlipSchema', () => {
  it('only takes known prop markets', () => {
    const base = {
      isBetSlip: true,
      book: 'FanDuel',
      slipOdds: null,
      legs: [leg({ kind: 'player_prop', stat: 'player_pass_yds' })],
    };
    expect(readSlipSchema.safeParse(base).success).toBe(true);
    expect(
      readSlipSchema.safeParse({
        ...base,
        legs: [{ ...base.legs[0], stat: 'player_fumbles' }],
      }).success
    ).toBe(false);
  });
});

describe('legAsRead', () => {
  const markets = fanduelMarkets(eaglesCowboys, {
    player_pass_yds: [
      { name: 'Over', player: 'Jalen Hurts', point: 224.5, price: -115 },
    ],
  });

  it('keeps a moved prop line, with the book spelling and printed odds', () => {
    const read = legAsRead(
      leg({
        kind: 'player_prop',
        player: 'jalen hurts',
        stat: 'player_pass_yds',
        side: 'over',
        line: 219.5,
        odds: -130,
      }),
      eaglesCowboys,
      markets
    );
    expect(read).toEqual({
      marketKey: 'player_pass_yds',
      outcome: {
        name: 'Over',
        player: 'Jalen Hurts',
        point: 219.5,
        price: -130,
      },
    });
    expect(read?.outcome.link).toBeUndefined();
  });
  it("borrows the nearest line's price when no odds were printed", () => {
    const read = legAsRead(
      leg({
        kind: 'player_prop',
        player: 'Jalen Hurts',
        stat: 'player_pass_yds',
        side: 'over',
        line: 229.5,
      }),
      eaglesCowboys,
      markets
    );
    expect(read?.outcome.price).toBe(-115);
  });
  it('uses the game’s team name for spreads, -110 with nothing to go on', () => {
    const read = legAsRead(
      leg({ kind: 'spread', team: 'DAL Cowboys', line: 7.5 }),
      eaglesCowboys,
      {}
    );
    expect(read?.outcome).toEqual({
      name: 'Dallas Cowboys',
      point: 7.5,
      price: DEFAULT_LEG_ODDS,
    });
  });
  it('gives up without a line, or on a team not in the game', () => {
    expect(
      legAsRead(leg({ kind: 'total', side: 'over' }), eaglesCowboys, {})
    ).toBeNull();
    expect(
      legAsRead(leg({ kind: 'moneyline', team: 'Lions' }), eaglesCowboys, {})
    ).toBeNull();
    expect(legAsRead(leg({ kind: 'other' }), eaglesCowboys, {})).toBeNull();
  });
});
