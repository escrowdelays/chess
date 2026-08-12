import { OracleError } from '../errors';
import { PerfType } from '../chain/contract-wrappers';

/**
 * A pool stores its category as a `uint8`; Lichess names the same category twice — lowercase
 * in `perfs`, capitalised in rating history. Both spellings are pinned here so the mapping
 * exists in one place instead of being re-derived at every call site.
 */
export type PerfDescriptor = {
    /** On-chain value, see PERF_* in contracts/pool/params.tolk */
    code: number;
    /** Key inside `user.perfs` and the `perfType` field of a game. */
    apiKey: 'bullet' | 'blitz' | 'rapid';
    /** `name` inside a rating-history entry. */
    historyName: 'Bullet' | 'Blitz' | 'Rapid';
};

const descriptors: PerfDescriptor[] = [
    { code: PerfType.BULLET, apiKey: 'bullet', historyName: 'Bullet' },
    { code: PerfType.BLITZ, apiKey: 'blitz', historyName: 'Blitz' },
    { code: PerfType.RAPID, apiKey: 'rapid', historyName: 'Rapid' },
];

export function perfDescriptorOf(code: number): PerfDescriptor {
    const found = descriptors.find((descriptor) => descriptor.code === code);
    if (!found) {
        throw OracleError.badRequest(`Unknown perfType code: ${code}`);
    }
    return found;
}
