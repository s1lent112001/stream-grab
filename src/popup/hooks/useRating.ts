import { useCallback, useEffect, useState } from 'react';
import { getRatingStore, type RatingAnswer } from '@/shared/rating/rating-store';

export interface UseRatingResult {
  /** The rating tab shows: enough downloads, and no answer yet. */
  asking: boolean;
  /** Removes the tab for good. Settles once the answer is stored (or could not be). */
  answer: (answer: RatingAnswer) => Promise<void>;
}

/** Whether the popup shows the rating tab (1.5.0), live: it appears when the fifth download ends. */
export function useRating(): UseRatingResult {
  const [asking, setAsking] = useState(false);

  useEffect(() => {
    const store = getRatingStore();
    let active = true;
    // Only the newest read counts: an older one may settle after it.
    let reads = 0;
    const read = () => {
      const mine = ++reads;
      store.shouldAsk().then(
        (next) => {
          if (active && mine === reads) setAsking(next);
        },
        () => undefined,
      );
    };
    const unsubscribe = store.subscribe(read);
    read();
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  const answer = useCallback(async (value: RatingAnswer) => {
    // A failed write only means the tab is back the next time the popup opens.
    await getRatingStore()
      .answer(value)
      .catch(() => undefined);
    setAsking(false);
  }, []);

  return { asking, answer };
}
