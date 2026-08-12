import { beginCell } from '@ton/core';

import { gameRulesToCell } from '../src/chain/contract-wrappers';
import { parseGameRules, parsePoolConfig } from '../src/chain/pool-config';
import { ErrorCode } from '../src/errors';
import { addressOf, buildPoolConfigCell, defaultGameRules } from './helpers/pool';

const ORACLE_KEY = 0x1234567890abcdefn;
const schedule = { registrationDeadline: 1_800_003_600, startsAt: 1_800_003_600, endsAt: 1_800_010_800 };

describe('reading a pool configuration off the chain', () => {
    it('reads the game rules cell the contract package writes', () => {
        // Not a round trip through this file's own serializer: `gameRulesToCell` is the twin
        // the ChallengePool suite checks against the contract, so agreeing with it is evidence
        // about the contract and not about this test.
        expect(parseGameRules(gameRulesToCell(defaultGameRules))).toEqual(defaultGameRules);
    });

    it('reads every field of the configuration', () => {
        const config = parsePoolConfig(
            buildPoolConfigCell({
                oraclePublicKey: ORACLE_KEY,
                oracleAddress: addressOf(9),
                jettonMasterAddress: addressOf(8),
                buyIn: 100_000_000n,
                minParticipants: 3,
                maxParticipants: 20,
                oracleDeadline: 7200,
                quarantinePeriod: 300,
                ...schedule,
            }),
        );

        expect(config).toMatchObject({
            oraclePublicKey: ORACLE_KEY,
            buyIn: 100_000_000n,
            minParticipants: 3,
            maxParticipants: 20,
            oracleDeadline: 7200,
            quarantinePeriod: 300,
            whitelistEnabled: false,
            whitelist: null,
            gameRules: defaultGameRules,
            ...schedule,
        });
        expect(config.oracleAddress.equals(addressOf(9))).toBe(true);
        expect(config.jettonMasterAddress.equals(addressOf(8))).toBe(true);
    });

    it('reads the whitelist when the pool has one', () => {
        const config = parsePoolConfig(
            buildPoolConfigCell({
                oraclePublicKey: ORACLE_KEY,
                whitelist: [addressOf(1), addressOf(2)],
                ...schedule,
            }),
        );

        expect(config.whitelistEnabled).toBe(true);
        expect(config.whitelist?.get(addressOf(1))).toBe(true);
        expect(config.whitelist?.get(addressOf(3))).toBeUndefined();
    });

    /**
     * The pool address is the hash of its storage, so a layout change is already a breaking
     * change on the contract side — but a *parser* that silently drifts is worse than one that
     * fails, because it would answer rating questions against numbers read out of the wrong
     * bits. These are the checks that turn drift into an error.
     */
    it('refuses a game rules cell that is not the size it should be', () => {
        const truncated = beginCell().storeUint(20, 16).storeUint(2, 8).endCell();

        expect(() => parseGameRules(truncated)).toThrow(
            expect.objectContaining({ code: ErrorCode.CHAIN_UNAVAILABLE }),
        );
    });

    it('refuses game rules that the contract would have rejected at creation', () => {
        const impossible = gameRulesToCell({ ...defaultGameRules, minRating: 1900, maxRating: 1200 });
        const noGames = gameRulesToCell({ ...defaultGameRules, gameLimit: 0 });
        const noSuchCategory = gameRulesToCell({ ...defaultGameRules, perfType: 7 });

        expect(() => parseGameRules(impossible)).toThrow();
        expect(() => parseGameRules(noGames)).toThrow();
        expect(() => parseGameRules(noSuchCategory)).toThrow();
    });

    it('refuses a schedule that runs backwards', () => {
        expect(() =>
            parsePoolConfig(
                buildPoolConfigCell({
                    oraclePublicKey: ORACLE_KEY,
                    registrationDeadline: 1_800_003_600,
                    startsAt: 1_800_010_800,
                    endsAt: 1_800_003_600,
                }),
            ),
        ).toThrow();
    });
});
