/**
 * The pools this browser has seen.
 *
 * There is no index of pools on chain and no server to ask for one: a pool is a contract at an
 * address, and the way you get to it is a link. So the app remembers the ones it has opened,
 * which is enough for a creator to find what they made and for a player to find what they
 * joined. Losing this list loses nothing but the shortcuts — the pool is still at its address.
 */

const KEY = 'chesscrow.pools';

export type RememberedPool = {
    address: string;
    /** What this wallet did with it, purely for sorting the list. */
    role: 'created' | 'visited';
    seenAt: number;
};

export function rememberedPools(): RememberedPool[] {
    try {
        const stored = localStorage.getItem(KEY);
        const parsed = stored ? (JSON.parse(stored) as RememberedPool[]) : [];
        return Array.isArray(parsed) ? parsed.sort((a, b) => b.seenAt - a.seenAt) : [];
    } catch {
        return [];
    }
}

export function rememberPool(address: string, role: RememberedPool['role']): void {
    const existing = rememberedPools().filter((pool) => pool.address !== address);
    // A pool stays "created" once created, even when it is later merely opened.
    const previous = rememberedPools().find((pool) => pool.address === address);
    const next: RememberedPool = {
        address,
        role: previous?.role === 'created' ? 'created' : role,
        seenAt: Math.floor(Date.now() / 1000),
    };

    try {
        localStorage.setItem(KEY, JSON.stringify([next, ...existing].slice(0, 50)));
    } catch {
        // Storage off: the list is a convenience, not state anything depends on.
    }
}

export function forgetPool(address: string): void {
    try {
        localStorage.setItem(KEY, JSON.stringify(rememberedPools().filter((pool) => pool.address !== address)));
    } catch {
        // as above
    }
}
