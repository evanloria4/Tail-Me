// Auto-grading. Every couple of minutes: find pending legs whose game has
// started, look the game up on ESPN, grade game lines from the score and props
// from the box score, then roll leg results up into their bets. While a game
// is on, only what's already decided is graded (an Under past its line loses
// right away); those marks are provisional and re-checked at the final.
// Results a person set (gradedBy MANUAL) are never touched, and anything that
// can't be matched stays pending for the poster to grade by hand.
import prisma from './db';
import { boxScore, EspnGame, findGame } from './espn';
import { noticeSettled, sendGroupReminders } from './notices';
import {
  betResultFromLegs,
  gradeGameLine,
  gradeLiveGameLine,
  gradeLiveProp,
  gradeProp,
  normPlayer,
  propStat,
  teamScore,
} from '../shared/grading';
import { TEAM_TOTAL_LABEL } from '../shared/markets';
import type { BetResult } from '../shared/posts';
import { MAX_GAME_MS } from '../shared/live';

const INTERVAL = 2 * 60_000;
/** Stop retrying games this old; they're left for manual grading */
const GIVE_UP_AFTER = 7 * 24 * 60 * 60_000;

/**
 * Bets nobody graded by hand. (A plain `not: 'MANUAL'` would also drop
 * never-graded rows: SQL comparisons with NULL are never true.)
 */
const NOT_MANUAL = {
  OR: [{ gradedBy: null }, { gradedBy: 'AUTO' as const }],
};

/**
 * `actual` is the stat so far (or the final). A PENDING grade clears an
 * earlier mid-game mark the game has undone.
 */
type LegGrade = { result: BetResult; actual: number | null };

type GradableLeg = {
  sportKey: string;
  marketKey: string;
  marketLabel: string | null;
  playerName: string | null;
  selection: string;
  line: { toNumber(): number } | null;
  /** Our game's sides, as the odds named them (team totals pick one) */
  event: { homeTeam: string; awayTeam: string } | null;
};

/** A team total's running score, or null if the team can't be placed */
const teamTotal = (leg: GradableLeg, game: EspnGame) =>
  leg.marketLabel === TEAM_TOTAL_LABEL && leg.event
    ? teamScore(leg.playerName, leg.event, game)
    : null;

/** What a totals leg tracks: points (or goals) scored by both sides */
const gameTotal = (leg: GradableLeg, game: EspnGame) =>
  leg.marketKey === 'totals' ? game.homeScore + game.awayScore : null;

/**
 * Mid-game: the running stat (for the slip's progress bar) and a grade for
 * outcomes already decided, else PENDING
 */
async function gradeLegLive(
  leg: GradableLeg,
  game: EspnGame
): Promise<LegGrade | null> {
  const line = leg.line?.toNumber() ?? null;
  if (leg.marketKey !== 'player_prop') {
    const result = gradeLiveGameLine(
      { marketKey: leg.marketKey, selection: leg.selection, line },
      game
    );
    return { result, actual: gameTotal(leg, game) };
  }
  if (leg.marketLabel === TEAM_TOTAL_LABEL) {
    const actual = teamTotal(leg, game);
    if (actual == null) return null;
    return { result: gradeLiveProp(leg.selection, line, actual), actual };
  }
  const stat = propStat(leg.sportKey, leg.marketLabel);
  if (!stat || !leg.playerName) return null;
  const players = await boxScore(leg.sportKey, game.id, true);
  const player = players.get(normPlayer(leg.playerName));
  if (!player) return null;
  const actual = player[stat] ?? 0;
  return { result: gradeLiveProp(leg.selection, line, actual), actual };
}

/** Grade one leg against its game, or null if it can't be graded yet */
async function gradeLeg(
  leg: GradableLeg,
  game: EspnGame
): Promise<LegGrade | null> {
  if (game.called) return { result: 'VOID', actual: null };
  if (game.live) return gradeLegLive(leg, game);
  if (!game.completed) return null;

  const line = leg.line?.toNumber() ?? null;
  if (leg.marketKey !== 'player_prop') {
    const result = gradeGameLine(
      { marketKey: leg.marketKey, selection: leg.selection, line },
      game
    );
    return result === 'PENDING'
      ? null
      : { result, actual: gameTotal(leg, game) };
  }

  if (leg.marketLabel === TEAM_TOTAL_LABEL) {
    const actual = teamTotal(leg, game);
    if (actual == null) return null;
    const result = gradeProp(leg.selection, line, actual);
    return result === 'PENDING' ? null : { result, actual };
  }

  const stat = propStat(leg.sportKey, leg.marketLabel);
  if (!stat || !leg.playerName) return null;
  const players = await boxScore(leg.sportKey, game.id);
  const player = players.get(normPlayer(leg.playerName));
  // Not in the box score: didn't play, or a name we can't match. Books void
  // props for players who sit, but we can't tell the two apart, so a person
  // grades it.
  if (!player) return null;
  const actual = player[stat] ?? 0;
  const result = gradeProp(leg.selection, line, actual);
  return result === 'PENDING' ? null : { result, actual };
}

/** dryRun: report what would be graded without writing anything */
export async function runGrading(now = new Date(), { dryRun = false } = {}) {
  const legs = await prisma.betLeg.findMany({
    where: {
      OR: [
        { result: 'PENDING', gradedBy: null },
        // Marked mid-game: re-checked until the game is final
        { gradedBy: 'AUTO', event: { completed: false } },
      ],
      event: {
        commenceTime: {
          lt: now,
          gt: new Date(now.getTime() - GIVE_UP_AFTER),
        },
      },
      // Group parlays only grade once their legs are fixed
      bet: {
        ...NOT_MANUAL,
        post: {
          OR: [
            { type: { not: 'GROUP_PARLAY' } },
            { lockedAt: { not: null } },
            { lockAt: { lte: now } },
          ],
        },
      },
    },
    include: { event: true },
  });
  const report: string[] = [];
  if (!legs.length) return { graded: 0, bets: 0, report };

  // Look each game up once
  const games = new Map<string, EspnGame | null>();
  await Promise.all(
    [...new Set(legs.map((l) => l.eventId!))].map(async (eventId) => {
      const ev = legs.find((l) => l.eventId === eventId)!.event!;
      try {
        const game = await findGame(
          ev.sportKey,
          ev.homeTeam,
          ev.awayTeam,
          ev.commenceTime
        );
        games.set(eventId, game);
        if (game?.completed && !ev.completed && !dryRun) {
          await prisma.event.update({
            where: { id: eventId },
            data: {
              completed: true,
              homeScore: game.homeScore,
              awayScore: game.awayScore,
              statusDetail: 'Final',
              espnId: game.id,
            },
          });
        }
      } catch (err) {
        console.error(`Grading: ESPN lookup failed for ${eventId}`, err);
        games.set(eventId, null);
      }
    })
  );

  const touchedBets = new Set<string>();
  let graded = 0;
  // eslint-disable-next-line no-restricted-syntax
  for (const leg of legs) {
    const game = games.get(leg.eventId!);
    if (!game) continue; // eslint-disable-line no-continue
    let grade: LegGrade | null = null;
    try {
      // eslint-disable-next-line no-await-in-loop
      grade = await gradeLeg(leg, game);
    } catch (err) {
      console.error(`Grading: box score failed for ${game.id}`, err);
    }
    report.push(
      `${leg.eventLabel} | ${leg.playerName ?? ''} ${leg.selection} ${leg.line ?? ''} ${leg.marketLabel ?? leg.marketKey} -> ${grade?.result ?? 'pending'}${grade?.actual != null ? ` (${grade.actual})` : ''}`
    );
    if (!grade || dryRun) continue; // eslint-disable-line no-continue
    const actual = leg.actual?.toNumber() ?? null;
    if (grade.result === leg.result && grade.actual === actual) {
      continue; // eslint-disable-line no-continue
    }
    // eslint-disable-next-line no-await-in-loop
    await prisma.betLeg.update({
      where: { id: leg.id },
      data: {
        result: grade.result,
        actual: grade.actual,
        gradedBy: grade.result === 'PENDING' ? null : 'AUTO',
      },
    });
    touchedBets.add(leg.betId);
    graded += 1;
  }

  if (dryRun) return { graded, bets: 0, report };

  // Roll leg results up into each bet the poster hasn't graded by hand
  let betsSettled = 0;
  // Slips with a bet that just went from pending to a result, for notifications
  const settledPosts = new Set<string>();
  const bets = await prisma.bet.findMany({
    where: { id: { in: [...touchedBets] }, ...NOT_MANUAL },
    include: { legs: { select: { result: true } } },
  });
  await Promise.all(
    bets.map(async (bet) => {
      const result = betResultFromLegs(bet.legs.map((l) => l.result));
      if (result === bet.result) return;
      if (bet.result === 'PENDING') settledPosts.add(bet.postId);
      await prisma.bet.update({
        where: { id: bet.id },
        data: {
          result,
          settledAt: result === 'PENDING' ? null : now,
          gradedBy: result === 'PENDING' ? null : 'AUTO',
        },
      });
      betsSettled += 1;
    })
  );
  await noticeSettled([...settledPosts]);

  return { graded, bets: betsSettled, report };
}

/**
 * Score and clock for every game in progress with a leg on it, graded or
 * not, so slips can show "14-10 · Q3 4:12". Completion is left to
 * runGrading, which re-checks mid-game grades before a game counts as final.
 */
export async function refreshLiveScores(now = new Date()) {
  const events = await prisma.event.findMany({
    where: {
      completed: false,
      commenceTime: { lte: now, gte: new Date(now.getTime() - MAX_GAME_MS) },
      legs: { some: {} },
    },
  });
  await Promise.all(
    events.map(async (ev) => {
      try {
        const game = await findGame(
          ev.sportKey,
          ev.homeTeam,
          ev.awayTeam,
          ev.commenceTime
        );
        if (!game?.clock) return;
        if (
          game.homeScore === ev.homeScore &&
          game.awayScore === ev.awayScore &&
          game.clock === ev.statusDetail
        ) {
          return;
        }
        await prisma.event.update({
          where: { id: ev.id },
          data: {
            homeScore: game.homeScore,
            awayScore: game.awayScore,
            statusDetail: game.clock,
            espnId: game.id,
          },
        });
      } catch (err) {
        console.error(`Live scores: ESPN lookup failed for ${ev.id}`, err);
      }
    })
  );
}

/**
 * A run stuck past this is abandoned so the next tick can start. Without it,
 * one request that never answers (a push service, a dead database socket)
 * left `running` set and stopped grading and live scores until a restart.
 */
const RUN_TIMEOUT = 5 * 60_000;

/** Rejects if `work` hasn't settled within `ms` (the work itself carries on) */
function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`timed out after ${ms / 1000}s`)),
      ms
    );
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/** Runs the grader shortly after boot, then every INTERVAL */
export function startGrader() {
  if (process.env.DISABLE_GRADER === 'true') return;
  let running = false;
  const run = async () => {
    const { graded, bets } = await runGrading();
    if (graded) console.log(`Grading: ${graded} legs, ${bets} bets settled`);
    await refreshLiveScores();
    await sendGroupReminders();
  };
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await withTimeout(run(), RUN_TIMEOUT);
    } catch (err) {
      console.error('Grading run failed', err);
    } finally {
      running = false;
    }
  };
  setTimeout(tick, 30_000);
  setInterval(tick, INTERVAL);
}
