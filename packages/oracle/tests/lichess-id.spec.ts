import { createHash } from 'node:crypto';

import { lichessIdHash } from '../src/permits/lichess-id';

describe('the on-chain form of a Lichess account', () => {
    it('is the sha256 of the username, as ParticipantEntry documents', () => {
        const expected = BigInt(`0x${createHash('sha256').update('alice').digest('hex')}`);

        expect(lichessIdHash('alice')).toBe(expected);
    });

    it('fits the uint256 field it is stored in', () => {
        expect(lichessIdHash('alice')).toBeLessThan(1n << 256n);
    });

    it('treats the spellings of one username as one account', () => {
        // Lichess itself does: "Alice" and "alice" log into the same account, and hashing the
        // display spelling would hand that player two seats in the same pool.
        expect(lichessIdHash('Alice')).toBe(lichessIdHash('alice'));
        expect(lichessIdHash('  ALICE  ')).toBe(lichessIdHash('alice'));
    });

    it('separates different accounts', () => {
        expect(lichessIdHash('alice')).not.toBe(lichessIdHash('alice1'));
    });

    it('refuses to hash nothing', () => {
        expect(() => lichessIdHash('   ')).toThrow();
    });
});
