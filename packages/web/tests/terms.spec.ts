import { gameRulesToCell, parseGameRules, poolTermsToCell } from '../src/chain/contracts';
import { defaultPoolForm, localDateTimeToUnix, unixToLocalDateTime, validatePoolForm } from '../src/chain/terms';
import type { PoolFormValues } from '../src/chain/terms';
import { ALICE, BOB, UNIT } from './helpers/pool';

const NOW = 1_800_000_000;

const form = (overrides: Partial<PoolFormValues> = {}): PoolFormValues => ({
    ...defaultPoolForm(NOW),
    ...overrides,
});

/**
 * Every rule below has a twin in `validatePoolConfig` in the contract. Failing here costs a red
 * line under a field; failing there costs a transaction, a wait and an exit code — so the form
 * is expected to refuse everything the contract would have refused, and nothing else.
 */
describe('the create-pool form', () => {
    it('accepts its own defaults and turns them into a terms cell', () => {
        const validated = validatePoolForm(form(), NOW);
        expect(validated.ok).toBe(true);
        if (!validated.ok) return;

        expect(validated.terms.buyIn).toBe(10n * UNIT);
        expect(() => poolTermsToCell(validated.terms)).not.toThrow();
    });

    it('writes game rules the contract package reads back unchanged', () => {
        // Not a round trip through one file's own code: `parseGameRules` is what the oracle
        // uses to read a pool's rules off the chain, so agreeing with it is evidence that a
        // pool created here will be scored under the rules that were filled in.
        const validated = validatePoolForm(form({ clockInitial: '300', clockIncrement: '3' }), NOW);
        if (!validated.ok) throw new Error('the default form should validate');

        expect(parseGameRules(gameRulesToCell(validated.terms.gameRules))).toEqual(validated.terms.gameRules);
    });

    it('parses a whitelist and leaves it out when empty', () => {
        const listed = validatePoolForm(
            form({ whitelist: `${ALICE.toString()}\n${BOB.toRawString()}` }),
            NOW,
        );
        expect(listed.ok).toBe(true);
        if (listed.ok) expect(listed.terms.whitelist).toHaveLength(2);

        const open = validatePoolForm(form({ whitelist: '  \n ' }), NOW);
        if (open.ok) expect(open.terms.whitelist).toBeNull();
    });

    describe('refuses what the contract would refuse', () => {
        const cases: [string, Partial<PoolFormValues>, keyof PoolFormValues][] = [
            ['a start time in the past', { startsAt: unixToLocalDateTime(NOW - 60) }, 'startsAt'],
            [
                'an end before the start',
                { startsAt: unixToLocalDateTime(NOW + 7200), endsAt: unixToLocalDateTime(NOW + 3600) },
                'endsAt',
            ],
            [
                'registration closing after the start',
                { registrationDeadline: unixToLocalDateTime(NOW + 7200), startsAt: unixToLocalDateTime(NOW + 3600) },
                'registrationDeadline',
            ],
            ['a pool of one', { minParticipants: '1' }, 'minParticipants'],
            ['a cap below the minimum', { minParticipants: '8', maxParticipants: '4' }, 'maxParticipants'],
            ['more players than the counter holds', { maxParticipants: '256' }, 'maxParticipants'],
            ['an oracle deadline too short to meet', { oracleDeadline: '600' }, 'oracleDeadline'],
            ['no games at all', { gameLimit: '0' }, 'gameLimit'],
            ['a clock of zero', { clockInitial: '0' }, 'clockInitial'],
            ['a rating corridor that runs backwards', { minRating: '2000', maxRating: '1500' }, 'maxRating'],
            ['a category Lichess does not have', { perfType: '7' }, 'perfType'],
            ['a buy-in that is not a number', { buyIn: '10,5' }, 'buyIn'],
            ['a buy-in below the smallest unit', { buyIn: '0.0000001' }, 'buyIn'],
            ['an address that is not one', { whitelist: 'definitely-not-an-address' }, 'whitelist'],
        ];

        it.each(cases)('%s', (_name, overrides, field) => {
            const validated = validatePoolForm(form(overrides), NOW);
            expect(validated.ok).toBe(false);
            if (!validated.ok) expect(validated.errors[field]).toBeTruthy();
        });
    });

    it('round-trips a local time through the input format', () => {
        const value = unixToLocalDateTime(NOW);
        // The input has minute resolution, so the seconds are the only thing that may differ.
        expect(localDateTimeToUnix(value)).toBe(NOW - (NOW % 60));
    });

    it('returns Russian validation messages for the Russian interface', () => {
        const validated = validatePoolForm(form({ minParticipants: '1', whitelist: 'not-an-address' }), NOW, 'ru');
        expect(validated.ok).toBe(false);
        if (validated.ok) return;

        expect(validated.errors.minParticipants).toContain('От 2 до 255');
        expect(validated.errors.whitelist).toBe('Одна из строк не является адресом TON');
    });
});
