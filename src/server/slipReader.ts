// Reads a screenshot of a sportsbook bet slip into legs with Claude (vision).
// Cheap: Claude Haiku 5.5, about a tenth of a cent per screenshot (most of it the game list). Needs
// ANTHROPIC_API_KEY; without it screenshot import says it isn't set up.
// Each person gets READS_PER_DAY reads per CT day, so a stuck retry loop
// can't run up the bill.
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { matchupLabel, PICKER_CATEGORIES, SPORT_TABS } from '../shared/markets';
import { ReadSlip, readSlipSchema, SlipGame } from '../shared/screenshotImport';
import { inSiteZone, SITE_ZONE_LABEL, siteDayKey } from '../shared/time';

const MODEL = 'claude-haiku-5-5';
export const READS_PER_DAY = 25;
export const SLIP_IMAGE_MAX_BYTES = 5 * 1024 * 1024;

export class SlipReadError extends Error {
  constructor(
    message: string,
    readonly status = 422
  ) {
    super(message);
  }
}

let client: Anthropic | null = null;
const anthropic = () => {
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new SlipReadError('Screenshot import isn’t set up yet', 503);
  }
  client ??= new Anthropic();
  return client;
};

type ImageType = 'image/jpeg' | 'image/png' | 'image/webp';

/** The image type from its first bytes (the header can't be trusted) */
function sniff(buf: Buffer): ImageType | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)
    return 'image/jpeg';
  if (
    buf
      .subarray(0, 8)
      .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return 'image/png';
  }
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

const reads = new Map<string, number>();
/** Counts a read against today's allowance; throws once it's used up */
function spendRead(userId: string) {
  const key = `${siteDayKey(new Date())}:${userId}`;
  const used = reads.get(key) ?? 0;
  if (used >= READS_PER_DAY) {
    throw new SlipReadError(
      `That's ${READS_PER_DAY} screenshots today. Pick the legs instead, or try again tomorrow.`,
      429
    );
  }
  if (reads.size > 1000) reads.clear();
  reads.set(key, used + 1);
}

/** Each league's prop markets as "key (Label)", so the reader picks by meaning */
const STATS = Object.entries(PICKER_CATEGORIES)
  .filter(([sport]) => sport !== 'americanfootball_ncaaf')
  .map(([sport, cats]) => {
    const markets = cats.flatMap((c) =>
      c.game
        ? []
        : c.markets
            .filter((m) => m.key !== 'team_totals')
            .map((m) => `${m.key} (${m.label})`)
    );
    const name =
      sport === 'americanfootball_nfl'
        ? 'Football (NFL and college)'
        : (SPORT_TABS[sport] ?? sport);
    return `  ${name}: ${markets.join(', ')}`;
  })
  .join('\n');

const INSTRUCTIONS = `This is a screenshot from a sportsbook app. Read the bet slip in it.

For each leg (selection) on the slip, fill in one entry in "legs", in the order shown:
- text: the leg as printed, short (e.g. "Jalen Hurts Over 224.5 Passing Yards").
- kind: moneyline, spread, total (game total points/goals), team_total (one team's points), player_prop, or other (anything else: quarters, halves, specials, futures).
- game: the code of the game this leg is on, from the list of games below. Slips often abbreviate ("MIN at SF" is Minnesota Vikings @ San Francisco 49ers) or print the matchup once for a same-game parlay; use the printed date / time and the players' teams to pick. Every leg of a same-game parlay (SGP) is on that one game: give them all its code, even for a player you thought was on another team. Null if it isn't in the list.
- awayTeam / homeTeam: the matchup as printed ("Eagles @ Cowboys" or "MIN at SF": away first; "A vs B" means A away). Copy a matchup printed once onto every leg. Null if not shown.
- team: the team picked, for moneyline, spread and team_total. For player props, the player's team if printed, or if you know it for sure; else null.
- player: the player's full name for player props.
- stat: for player props, the market key from this list, for the leg's league:
${STATS}
  "To score a touchdown" = player_anytime_td, "to record a double-double" = player_double_double, "3-pointers made" = player_threes. Use only a key whose meaning matches exactly; if none does, stat is null and kind is other. Never pick a merely similar one (e.g. a combined stat that isn't listed).
- side: over or under; yes for one-sided props (anytime TD/goal, double-double, triple-double); null for moneylines and spreads.
- line: the number. Spreads are signed (-3.5, +7). Milestones like "25+ points" or "7+ receptions" are side over with line 24.5 / 6.5.
- odds: this leg's American odds if printed next to it (e.g. -110, +250), else null.

slipOdds: the slip's total American odds for a parlay or same-game parlay (the boosted price if a boost is applied), else null.
book: the sportsbook's name if visible.
isBetSlip: false if this isn't a bet slip (then legs is empty).
Only report what is printed; never guess a number.`;

/** The games a leg can be on, as numbered lines ("g3: NFL · Away @ Home · Sun 7:20 PM CT") */
function gameList(games: SlipGame[]): string {
  if (!games.length) return 'Games: none listed.';
  const when = (iso: string) =>
    new Date(iso).toLocaleString(
      'en-US',
      inSiteZone({
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      })
    );
  return `Games (code: league · matchup · start, ${SITE_ZONE_LABEL}):
${games
  .map(
    (g, i) =>
      `g${i + 1}: ${SPORT_TABS[g.sportKey] ?? g.sportKey} · ${matchupLabel(g.sportKey, g.awayTeam, g.homeTeam)} · ${when(g.commenceTime)}`
  )
  .join('\n')}`;
}

/** The game a leg's code ("g3") points at, if it's one of ours */
export const gameForCode = <G>(games: G[], code: string | null) => {
  const n = Number(code?.trim().replace(/^g/i, ''));
  return Number.isInteger(n) && n >= 1 ? (games[n - 1] ?? null) : null;
};

/** Legs from a bet slip screenshot. Throws SlipReadError with a message to show. */
export async function readSlip(
  userId: string,
  image: unknown,
  games: SlipGame[]
): Promise<ReadSlip> {
  if (!Buffer.isBuffer(image) || !image.length) {
    throw new SlipReadError('Choose a screenshot to upload', 400);
  }
  const mediaType = sniff(image);
  if (!mediaType) {
    throw new SlipReadError('That file isn’t a JPG, PNG or WebP image', 400);
  }
  const claude = anthropic();
  spendRead(userId);

  let response;
  try {
    response = await claude.messages.parse({
      model: MODEL,
      max_tokens: 8000,
      output_config: { effort: 'low', format: zodOutputFormat(readSlipSchema) },
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: mediaType,
                data: image.toString('base64'),
              },
            },
            {
              type: 'text',
              text: `${INSTRUCTIONS}

${gameList(games)}`,
            },
          ],
        },
      ],
    });
  } catch (err) {
    console.error(
      'Slip read failed',
      err instanceof Anthropic.APIError ? `${err.status} ${err.message}` : err
    );
    throw new SlipReadError(
      'Couldn’t read that screenshot right now. Try again, or pick the legs.',
      502
    );
  }
  console.info(
    `Slip read: ${response.usage.input_tokens} in / ${response.usage.output_tokens} out, ${response.stop_reason}`
  );
  const slip = response.parsed_output;
  if (response.stop_reason === 'refusal' || !slip) {
    throw new SlipReadError(
      'Couldn’t read a bet slip in that picture. Pick the legs instead.'
    );
  }
  if (!slip.isBetSlip || !slip.legs.length) {
    throw new SlipReadError(
      'That doesn’t look like a bet slip. Try a screenshot of your slip.'
    );
  }
  return slip;
}
