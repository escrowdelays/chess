import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/**
 * One binding between a TON wallet and a Lichess account.
 *
 * `tonAddress` is always the raw `workchain:hex` form. A TON address has several textual
 * spellings — bounceable, non-bounceable, url-safe — and all of them denote the same account,
 * so anything user-facing has to be normalised before it is used as a key. Otherwise the same
 * player would look like two players depending on which form their wallet happened to print.
 */
export type AccountLink = {
    tonAddress: string;
    /** Lowercase Lichess id, i.e. the `id` field of the API, not the display spelling. */
    lichessId: string;
    username: string;
    linkedAt: number;
};

export interface LinkStore {
    findByAddress(tonAddress: string): Promise<AccountLink | null>;
    findByLichessId(lichessId: string): Promise<AccountLink | null>;
    /** Writes the binding and drops any previous binding of either side. */
    save(link: AccountLink): Promise<AccountLink>;
    remove(tonAddress: string): Promise<void>;
    list(): Promise<AccountLink[]>;
}

/**
 * Keeps both directions consistent, which is what "one Lichess account, one address" needs:
 * the map has to be a bijection, not two independent lookups that can drift apart.
 *
 * A new binding evicts the old one on both sides rather than being rejected. The OAuth flow
 * proves control of the Lichess account, so its owner is entitled to move it to another
 * wallet — and refusing would hand anyone a way to permanently squat someone else's address.
 * Nothing on chain depends on a binding staying put: the pool records the account hash at the
 * moment of the buy-in and refuses a second seat for it regardless of what the oracle says
 * later.
 */
export class MemoryLinkStore implements LinkStore {
    private byAddress = new Map<string, AccountLink>();
    private byLichessId = new Map<string, AccountLink>();

    constructor(initial: AccountLink[] = []) {
        for (const link of initial) {
            this.put(link);
        }
    }

    async findByAddress(tonAddress: string): Promise<AccountLink | null> {
        return this.byAddress.get(tonAddress) ?? null;
    }

    async findByLichessId(lichessId: string): Promise<AccountLink | null> {
        return this.byLichessId.get(lichessId) ?? null;
    }

    async save(link: AccountLink): Promise<AccountLink> {
        this.put(link);
        await this.persist();
        return link;
    }

    async remove(tonAddress: string): Promise<void> {
        const existing = this.byAddress.get(tonAddress);
        if (!existing) {
            return;
        }
        this.byAddress.delete(existing.tonAddress);
        this.byLichessId.delete(existing.lichessId);
        await this.persist();
    }

    async list(): Promise<AccountLink[]> {
        return [...this.byAddress.values()].sort((left, right) => left.linkedAt - right.linkedAt);
    }

    protected put(link: AccountLink): void {
        const previousOfAddress = this.byAddress.get(link.tonAddress);
        if (previousOfAddress) {
            this.byLichessId.delete(previousOfAddress.lichessId);
        }
        const previousOfAccount = this.byLichessId.get(link.lichessId);
        if (previousOfAccount) {
            this.byAddress.delete(previousOfAccount.tonAddress);
        }

        this.byAddress.set(link.tonAddress, link);
        this.byLichessId.set(link.lichessId, link);
    }

    protected async persist(): Promise<void> {}
}

/**
 * The same store with a JSON file behind it. Bindings have to outlive a restart — a player who
 * linked their account yesterday should not have to log into Lichess again because the service
 * was redeployed — and a table that holds one row per participant does not need a database.
 *
 * Writes go to a temporary file and are renamed into place, so a crash mid-write leaves the
 * previous file intact instead of a truncated one.
 */
export class FileLinkStore extends MemoryLinkStore {
    private constructor(
        private readonly path: string,
        initial: AccountLink[],
    ) {
        super(initial);
    }

    static async open(path: string): Promise<FileLinkStore> {
        let initial: AccountLink[] = [];
        try {
            const raw = await readFile(path, 'utf8');
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) {
                initial = parsed as AccountLink[];
            }
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== 'ENOENT') {
                throw error;
            }
        }
        return new FileLinkStore(path, initial);
    }

    protected override async persist(): Promise<void> {
        const links = await this.list();
        await mkdir(dirname(this.path), { recursive: true });
        const temporary = `${this.path}.tmp`;
        await writeFile(temporary, `${JSON.stringify(links, null, 2)}\n`, 'utf8');
        await rename(temporary, this.path);
    }
}
