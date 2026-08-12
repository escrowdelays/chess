import { createHash } from 'node:crypto';

/**
 * The on-chain half of an account binding: `sha256` of the Lichess username, as recorded in
 * `ParticipantEntry.lichessIdHash` (contracts/pool/storage.tolk).
 *
 * The username is lowercased first, because Lichess treats "Alice" and "alice" as one account
 * and returns the lowercase form in the `id` field. Hashing the display spelling instead would
 * let the same player take two seats in one pool — the contract's "one account, one seat"
 * index compares hashes and cannot know the two spell the same name.
 *
 * A hash rather than the name itself: the pool's participant list is public forever, and there
 * is no reason for it to double as a directory of who plays under which handle. The oracle,
 * which is the only party that needs the mapping, keeps it off chain.
 */
export function lichessIdHash(username: string): bigint {
    const canonical = username.trim().toLowerCase();
    if (canonical.length === 0) {
        throw new Error('Cannot hash an empty Lichess username');
    }
    return BigInt(`0x${createHash('sha256').update(canonical, 'utf8').digest('hex')}`);
}
