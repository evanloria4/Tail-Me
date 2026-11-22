import React, { useRef, useState } from 'react';
import { apiErrorMessage } from '../lib/api';
import importScreenshot from '../lib/screenshot';
import { Selection, toSelection } from '../lib/slip';
import { MISS_REASONS, MissedLeg } from '../../shared/screenshotImport';

// "Upload a screenshot": builds the slip from a picture of a bet slip from
// any book. The server reads it and finds each leg in the live odds; legs it
// can't find are listed so the poster picks them (or adds a custom leg).

/** Set once this device has seen the "New" intro (or used the button) */
const INTRO_KEY = 'tailme-screenshot-intro-seen';

function introSeen(): boolean {
  try {
    return localStorage.getItem(INTRO_KEY) === '1';
  } catch {
    return true;
  }
}

function markIntroSeen() {
  try {
    localStorage.setItem(INTRO_KEY, '1');
  } catch {
    // Private mode: it just shows again next time
  }
}

export default function ScreenshotImport({
  bookName,
  onPicks,
  onSlipOdds,
  onDone,
}: {
  bookName: string;
  /** Matched picks to add to the slip (already-picked ones are skipped) */
  onPicks: (picks: Selection[]) => void;
  /** The parlay's printed price, for the review step's book price box */
  onSlipOdds: (odds: number) => void;
  /** Finished: go review whatever's on the slip */
  onDone: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Legs read but not found, after a partial match */
  const [missed, setMissed] = useState<MissedLeg[] | null>(null);
  const [found, setFound] = useState(0);
  /** First time on this device: a "New" card introduces the button */
  const [intro, setIntro] = useState(() => !introSeen());
  const closeIntro = () => {
    markIntroSeen();
    setIntro(false);
  };

  const upload = async (file: File) => {
    setLoading(true);
    setError(null);
    setMissed(null);
    try {
      const result = await importScreenshot(file);
      onPicks(
        result.picks.map((p) => toSelection(p.game, p.marketKey, p.outcome))
      );
      if (result.slipOdds != null && !result.missed.length) {
        onSlipOdds(result.slipOdds);
      }
      if (!result.missed.length) {
        onDone();
        return;
      }
      setFound(result.picks.length);
      setMissed(result.missed);
    } catch (err) {
      setError(
        apiErrorMessage(
          err,
          err instanceof Error ? err.message : 'Could not read that screenshot'
        )
      );
    } finally {
      setLoading(false);
      if (input.current) input.current.value = '';
    }
  };

  return (
    <div>
      {intro && (
        <div className="mb-2 rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-3 py-2.5 text-sm">
          <p className="font-semibold text-emerald-400">
            <span className="mr-1.5 rounded bg-emerald-500 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-gray-950">
              New
            </span>
            Post a slip from a screenshot
          </p>
          <p className="mt-1 text-gray-300">
            Placed your bet already? Screenshot the bet slip (any sportsbook)
            and upload it below. We read the legs and odds and fill in the slip
            for you to check before posting.
          </p>
          <div className="mt-2 flex justify-end gap-3">
            <button
              type="button"
              onClick={closeIntro}
              className="text-gray-400 hover:text-white"
            >
              Got it
            </button>
            <button
              type="button"
              onClick={() => {
                closeIntro();
                input.current?.click();
              }}
              className="font-semibold text-emerald-400 hover:underline"
            >
              📷 Try it now
            </button>
          </div>
        </div>
      )}
      <input
        ref={input}
        type="file"
        accept="image/*"
        className="hidden"
        aria-label="Bet slip screenshot"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) upload(file);
        }}
      />
      <button
        type="button"
        disabled={loading}
        onClick={() => {
          closeIntro();
          input.current?.click();
        }}
        className="flex w-full items-center gap-2 rounded-xl border border-dashed border-gray-700 px-3 py-2 text-left text-sm font-semibold text-gray-300 transition hover:border-emerald-500 hover:text-emerald-400 disabled:opacity-60"
      >
        <span aria-hidden="true">📷</span>
        {loading ? 'Reading your slip…' : 'Upload a screenshot'}
        <span className="ml-auto text-xs font-normal text-gray-500">
          {loading ? 'takes a few seconds' : 'any book'}
        </span>
      </button>
      {error && (
        <p role="alert" className="mt-2 text-sm text-red-400">
          {error}
        </p>
      )}
      {missed && (
        <div className="mt-2 rounded-xl border border-yellow-500/40 bg-yellow-500/10 px-3 py-2.5 text-sm">
          <p className="font-semibold text-yellow-300">
            {found
              ? `Added ${found} leg${found === 1 ? '' : 's'}. Couldn’t find ${missed.length === 1 ? 'this one' : 'these'} on ${bookName}:`
              : `Couldn’t find ${missed.length === 1 ? 'this leg' : 'these legs'} on ${bookName}:`}
          </p>
          <ul className="mt-1 list-disc pl-5 text-gray-300">
            {missed.map((leg, i) => (
              // eslint-disable-next-line react/no-array-index-key
              <li key={i}>
                {leg.text}
                <span className="block text-xs text-gray-500">
                  {MISS_REASONS[leg.reason]}
                </span>
              </li>
            ))}
          </ul>
          <p className="mt-1 text-xs text-gray-400">
            Pick {missed.length === 1 ? 'it' : 'them'} below, or use “+ Add
            custom leg” on the review step.
          </p>
          <div className="mt-2 flex justify-end gap-3">
            <button
              type="button"
              onClick={() => setMissed(null)}
              className="text-gray-400 hover:text-white"
            >
              Dismiss
            </button>
            {found > 0 && (
              <button
                type="button"
                onClick={() => {
                  setMissed(null);
                  onDone();
                }}
                className="font-semibold text-emerald-400 hover:underline"
              >
                Review slip ›
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
