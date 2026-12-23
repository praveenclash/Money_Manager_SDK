import { useCallback, useEffect, useEffectEvent, useState } from 'react';
import { useSQLiteContext, type SQLiteDatabase } from 'expo-sqlite';
import { useFocusEffect } from 'expo-router';
import { useDataVersion } from '@/store/dataVersion';

/**
 * Runs an async DB read and re-runs it when deps change, when data is
 * written anywhere (dataVersion), and when the screen regains focus.
 */
export function useDbQuery<T>(fn: (db: SQLiteDatabase) => Promise<T>, deps: unknown[], initial: T) {
  const db = useSQLiteContext();
  const version = useDataVersion((s) => s.version);
  const [focusTick, setFocusTick] = useState(0);
  const [state, setState] = useState<{ data: T; loading: boolean }>({ data: initial, loading: true });
  const key = JSON.stringify(deps);

  const runQuery = useEffectEvent((isCancelled: () => boolean) => {
    fn(db)
      .then((data) => {
        if (!isCancelled()) setState({ data, loading: false });
      })
      .catch((e) => console.warn('useDbQuery failed', e));
  });

  useEffect(() => {
    let cancelled = false;
    runQuery(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [db, version, key, focusTick]);

  useFocusEffect(
    useCallback(() => {
      setFocusTick((n) => n + 1);
    }, []),
  );

  const reload = useCallback(() => setFocusTick((n) => n + 1), []);
  return { data: state.data, loading: state.loading, reload };
}

/** Current time, refreshed whenever the screen gains focus (keeps render pure). */
export function useNow() {
  const [now, setNow] = useState(() => Date.now());
  useFocusEffect(
    useCallback(() => {
      setNow(Date.now());
    }, []),
  );
  return now;
}
