// A fake monotonic clock (milliseconds) for the Checkout continuation tests (PR-L1-3c, SPEC-110 section 29 steps 3, 6 and 12,
// SPEC-150 section 21.1, REL-PAY-013). Test only. The production code reads one function `monotonicNow` (default
// `performance.now`) in three places: the Attempt repository, the Stripe creator and the service; a test passes this one
// object's `now` to all three, so that "the clock moved" is one fact. The clock never moves by itself: only `advance`,
// `set` and a per-read step do.

export interface FakeMonotonicClock {
  /** The value the production code reads. */
  readonly now: () => number;
  /** How many times `now` was read (a read is not free: a check before a URL is returned is one read). */
  readonly reads: () => number;
  /** Moves the clock forward by `ms`. */
  advance(ms: number): void;
  /** Puts the clock at an exact value (never backwards: a monotonic clock does not go back). */
  set(ms: number): void;
  /** The clock moves by `ms` after every read, from now on (0 turns it off). */
  stepPerRead(ms: number): void;
  /** Runs `fn` the n-th next read (1 = the very next one) before it answers, so a test can move the clock at a precise point. */
  onRead(nth: number, fn: () => void): void;
}

export function createFakeMonotonicClock(start = 1_000_000): FakeMonotonicClock {
  let value = start;
  let reads = 0;
  let step = 0;
  const hooks: { remaining: number; fn: () => void }[] = [];
  const set = (ms: number): void => {
    if (!Number.isFinite(ms) || ms < value)
      throw new RangeError("a monotonic clock never goes back");
    value = ms;
  };
  return {
    now: () => {
      reads += 1;
      for (const hook of hooks) {
        hook.remaining -= 1;
        if (hook.remaining === 0) hook.fn();
      }
      const answer = value;
      value += step;
      return answer;
    },
    reads: () => reads,
    advance: (ms) => set(value + ms),
    set,
    stepPerRead: (ms) => {
      step = ms;
    },
    onRead: (nth, fn) => {
      hooks.push({ remaining: nth, fn });
    },
  };
}
