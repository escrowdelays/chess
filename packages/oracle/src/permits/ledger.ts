import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/**
 * What the oracle promised, and to whom.
 *
 * A pool stores `sha256(login)` and nothing else, which is enough to refuse a second seat to
 * the same account and useless for the other half of the job: scoring needs the login itself,
 * and a hash does not give it back. The obvious source is the account binding — but a binding
 * is allowed to move, on purpose, because OAuth proves ownership of the Lichess account rather
 * than of the wallet. A player who re-links after joining would otherwise become unscorable.
 *
 * So the moment the oracle signs a permit is recorded: it is the moment it asserted "this
 * wallet may enter this pool with this account", and it is exactly what the scorer needs to
 * know later. Nothing here is trusted on its own — every record is checked against the hash
 * the pool actually stored before it is used.
 */
export type SeatRecord = {
    /** Raw `workchain:hex`, the same normalisation the link store uses. */
    poolAddress: string;
    tonAddress: string;
    lichessId: string;
    username: string;
    issuedAt: number;
};

export interface SeatLedger {
    record(seat: SeatRecord): Promise<void>;
    /** Every seat ever promised in this pool, newest promise per wallet last. */
    seatsOf(poolAddress: string): Promise<SeatRecord[]>;
    /** Pools this oracle has ever signed a permit for — the set worth watching. */
    pools(): Promise<string[]>;
}

export class MemorySeatLedger implements SeatLedger {
    private seats = new Map<string, SeatRecord>();

    constructor(initial: SeatRecord[] = []) {
        for (const seat of initial) {
            this.seats.set(keyOf(seat.poolAddress, seat.tonAddress), seat);
        }
    }

    async record(seat: SeatRecord): Promise<void> {
        // Keyed by wallet, so re-issuing a permit overwrites rather than accumulates: only
        // the last account a wallet was cleared for can be the one that paid the buy-in.
        this.seats.set(keyOf(seat.poolAddress, seat.tonAddress), seat);
        await this.persist();
    }

    async seatsOf(poolAddress: string): Promise<SeatRecord[]> {
        return this.all().filter((seat) => seat.poolAddress === poolAddress);
    }

    async pools(): Promise<string[]> {
        return [...new Set(this.all().map((seat) => seat.poolAddress))];
    }

    protected all(): SeatRecord[] {
        return [...this.seats.values()].sort((left, right) => left.issuedAt - right.issuedAt);
    }

    protected async persist(): Promise<void> {}
}

/** Same store with a JSON file behind it; see `FileLinkStore` for the write-then-rename. */
export class FileSeatLedger extends MemorySeatLedger {
    private constructor(
        private readonly path: string,
        initial: SeatRecord[],
    ) {
        super(initial);
    }

    static async open(path: string): Promise<FileSeatLedger> {
        let initial: SeatRecord[] = [];
        try {
            const parsed = JSON.parse(await readFile(path, 'utf8'));
            if (Array.isArray(parsed)) {
                initial = parsed as SeatRecord[];
            }
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== 'ENOENT') {
                throw error;
            }
        }
        return new FileSeatLedger(path, initial);
    }

    protected override async persist(): Promise<void> {
        await mkdir(dirname(this.path), { recursive: true });
        const temporary = `${this.path}.tmp`;
        await writeFile(temporary, `${JSON.stringify(this.all(), null, 2)}\n`, 'utf8');
        await rename(temporary, this.path);
    }
}

const keyOf = (poolAddress: string, tonAddress: string): string => `${poolAddress}|${tonAddress}`;
