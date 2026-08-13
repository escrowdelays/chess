/**
 * A sponsor deposit promised on the create form, waiting for the pool to be able to take it.
 *
 * Creating a pool and funding it cannot be one signature: the deposit is a jetton transfer, and
 * a pool refuses transfers until TEP-89 discovery has told it which jetton wallet is its own —
 * tokens arriving before that are indistinguishable from tokens minted by a counterfeit jetton,
 * so they are sent straight back. The intent is therefore parked here and the pool page offers
 * it the moment the pool is ready, instead of letting the creator find out later that the pot
 * is smaller than they set it to be.
 */

const KEY = 'chesscrow.pendingSponsor';

type Pending = Record<string, string>;

function read(): Pending {
    try {
        const stored = sessionStorage.getItem(KEY);
        return stored ? (JSON.parse(stored) as Pending) : {};
    } catch {
        return {};
    }
}

function write(pending: Pending): void {
    try {
        sessionStorage.setItem(KEY, JSON.stringify(pending));
    } catch {
        // Storage off: the creator sends the deposit from the pool page by hand.
    }
}

export function rememberPendingSponsor(poolAddress: string, amount: bigint): void {
    write({ ...read(), [poolAddress]: amount.toString() });
}

export function pendingSponsor(poolAddress: string): bigint | null {
    const amount = read()[poolAddress];
    return amount ? BigInt(amount) : null;
}

export function clearPendingSponsor(poolAddress: string): void {
    const pending = read();
    delete pending[poolAddress];
    write(pending);
}
