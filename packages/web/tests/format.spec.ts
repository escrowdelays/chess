import { AmountError, formatAmount, formatTokens, parseAmount } from '../src/chain/amount';
import {
    formatClock,
    formatCountdown,
    formatDuration,
    formatScorePoints,
    perfTypeName,
    shortAddress,
} from '../src/format';
import { hrefFor, parseRoute } from '../src/router';

describe('jetton amounts', () => {
    it('reads what a person types', () => {
        expect(parseAmount('25')).toBe(25_000_000n);
        expect(parseAmount('25.5')).toBe(25_500_000n);
        expect(parseAmount('0.000001')).toBe(1n);
        expect(parseAmount(' 1 000 ')).toBe(1_000_000_000n);
        expect(parseAmount('.5')).toBe(500_000n);
    });

    it('refuses what it cannot pay exactly', () => {
        // Six decimals is the unit of the jetton; a seventh is a number nobody can transfer.
        expect(() => parseAmount('0.0000001')).toThrow(AmountError);
        expect(() => parseAmount('12,5')).toThrow(AmountError);
        expect(() => parseAmount('')).toThrow(AmountError);
        expect(() => parseAmount('abc')).toThrow(AmountError);
    });

    it('keeps precision a float would lose', () => {
        const huge = '9007199254740993.000001';
        expect(parseAmount(huge)).toBe(9_007_199_254_740_993_000_001n);
    });

    it('prints without trailing noise', () => {
        expect(formatAmount(25_000_000n)).toBe('25');
        expect(formatAmount(25_500_000n)).toBe('25.5');
        expect(formatAmount(1n)).toBe('0.000001');
        expect(formatAmount(0n)).toBe('0');
        expect(formatTokens(100_000_000n)).toBe('100 tUSDT');
    });

    it('round-trips', () => {
        for (const value of [0n, 1n, 999_999n, 1_000_000n, 123_456_789_012n]) {
            expect(parseAmount(formatAmount(value).replace(/\u2009/g, ''))).toBe(value);
        }
    });
});

describe('reading a pool at a glance', () => {
    it('spells a span in the two units that matter', () => {
        expect(formatDuration(0)).toBe('0s');
        expect(formatDuration(45)).toBe('45s');
        expect(formatDuration(90)).toBe('1m 30s');
        expect(formatDuration(3600)).toBe('1h 0m');
        expect(formatDuration(259200)).toBe('3d 0h');
        expect(formatDuration(266400)).toBe('3d 2h');
        expect(formatDuration(266400, 'ru')).toBe('3д 2ч');
    });

    it('reads a passed deadline as elapsed rather than as a negative', () => {
        expect(formatCountdown(1000, 900)).toBe('1m 40s');
        expect(formatCountdown(900, 1000)).toBe('1m 40s ago');
        expect(formatCountdown(900, 1000, 'ru')).toBe('1м 40с назад');
    });

    it('halves the doubled score back into chess points', () => {
        expect(formatScorePoints(0)).toBe('0');
        expect(formatScorePoints(1)).toBe('0.5');
        expect(formatScorePoints(3)).toBe('1.5');
        expect(formatScorePoints(40)).toBe('20');
    });

    it('spells a time control the way Lichess does', () => {
        expect(formatClock(180, 2)).toBe('3+2');
        expect(formatClock(300, 0)).toBe('5+0');
        expect(formatClock(30, 0)).toBe('30s+0');
        expect(formatClock(30, 0, 'ru')).toBe('30с+0');
    });

    it('names the categories the contract numbers', () => {
        expect(perfTypeName(1)).toBe('bullet');
        expect(perfTypeName(2)).toBe('blitz');
        expect(perfTypeName(3)).toBe('rapid');
        expect(perfTypeName(1, 'ru')).toBe('пуля');
        expect(perfTypeName(2, 'ru')).toBe('блиц');
        expect(perfTypeName(3, 'ru')).toBe('рапид');
    });

    it('shortens an address without hiding which one it is', () => {
        const address = 'EQCcWcs0AvNfaOtA0kZeVOI4bMLKvhCFj0FpaAJRVvfL9F0Q';
        expect(shortAddress(address)).toBe('EQCc…9F0Q');
        expect(shortAddress('short')).toBe('short');
    });
});

describe('routing in the fragment', () => {
    it('reads the three pages', () => {
        expect(parseRoute('')).toEqual({ name: 'home' });
        expect(parseRoute('#/')).toEqual({ name: 'home' });
        expect(parseRoute('#/create')).toEqual({ name: 'create' });
        expect(parseRoute('#/pool/EQAB')).toEqual({ name: 'pool', address: 'EQAB' });
        expect(parseRoute('#/nowhere')).toEqual({ name: 'unknown', path: 'nowhere' });
    });

    /**
     * The route lives in the fragment so that the oracle's OAuth callback, which can only
     * return the browser to one fixed URL, still lands on the page the player left.
     */
    it('survives the query string an OAuth return brings with it', () => {
        expect(parseRoute('#/pool/EQAB')).toEqual(parseRoute(hrefFor({ name: 'pool', address: 'EQAB' })));
    });
});
