import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * A loaded value that refreshes itself.
 *
 * Pool pages poll, because a pool changes without the browser being told: a buy-in lands, the
 * oracle publishes a score, somebody pokes the state forward. Every load carries a generation
 * so a slow answer from a previous address cannot overwrite a newer one, and a refresh keeps
 * the old value on screen instead of blanking the page every few seconds.
 */
export type Resource<T> = {
    data: T | null;
    error: unknown;
    loading: boolean;
    /** True only for the very first load, when there is nothing to show yet. */
    initial: boolean;
    reload: () => void;
};

export function useResource<T>(
    load: (() => Promise<T>) | null,
    deps: unknown[],
    options: { intervalMs?: number } = {},
): Resource<T> {
    const [data, setData] = useState<T | null>(null);
    const [error, setError] = useState<unknown>(null);
    const [loading, setLoading] = useState(!!load);
    const [nonce, setNonce] = useState(0);
    const generation = useRef(0);

    const reload = useCallback(() => setNonce((n) => n + 1), []);

    useEffect(() => {
        if (!load) {
            setData(null);
            setError(null);
            setLoading(false);
            return;
        }

        const mine = ++generation.current;
        let cancelled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;

        const run = async () => {
            setLoading(true);
            try {
                const value = await load();
                if (cancelled || mine !== generation.current) return;
                setData(value);
                setError(null);
            } catch (failure) {
                if (cancelled || mine !== generation.current) return;
                setError(failure);
            } finally {
                if (!cancelled && mine === generation.current) {
                    setLoading(false);
                    if (options.intervalMs) timer = setTimeout(run, options.intervalMs);
                }
            }
        };

        void run();
        return () => {
            cancelled = true;
            if (timer) clearTimeout(timer);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [...deps, nonce, options.intervalMs]);

    return { data, error, loading, initial: loading && data === null, reload };
}

/** Unix seconds, ticking. Countdowns are the whole point of the pool page. */
export function useNow(intervalMs = 1000): number {
    const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
    useEffect(() => {
        const timer = setInterval(() => setNow(Math.floor(Date.now() / 1000)), intervalMs);
        return () => clearInterval(timer);
    }, [intervalMs]);
    return now;
}

/** A value that survives a reload, kept in localStorage under one key. */
export function useStored<T>(key: string, fallback: T): [T, (next: T) => void] {
    const [value, setValue] = useState<T>(() => {
        try {
            const stored = localStorage.getItem(key);
            return stored ? (JSON.parse(stored) as T) : fallback;
        } catch {
            return fallback;
        }
    });

    const store = useCallback(
        (next: T) => {
            setValue(next);
            try {
                localStorage.setItem(key, JSON.stringify(next));
            } catch {
                // A browser with storage switched off loses the list of pools, nothing else.
            }
        },
        [key],
    );

    return [value, store];
}
