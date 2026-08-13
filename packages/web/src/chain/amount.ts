/**
 * Jetton amounts, as text and as integers, with nothing in between.
 *
 * tUSDT has six decimals, so `1.5` on screen is `1500000` on chain. Going through `Number` for
 * that conversion loses cents on large pots and is a rounding rule nobody wrote down, so the
 * parsing is done on the digit string.
 */

export const JETTON_DECIMALS = 6;

export class AmountError extends Error {}

/** `"12.5"` → `12500000n`. Rejects anything that is not a plain decimal number. */
export function parseAmount(input: string, decimals = JETTON_DECIMALS): bigint {
    const text = input.trim().replace(/\s+/g, '');
    if (!/^\d*(\.\d*)?$/.test(text) || text === '' || text === '.') {
        throw new AmountError('Enter an amount like 25 or 25.5');
    }

    const [whole, fraction = ''] = text.split('.');
    if (fraction.length > decimals) {
        throw new AmountError(`tUSDT has ${decimals} decimal places, so ${input.trim()} cannot be paid exactly`);
    }

    return BigInt(whole || '0') * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, '0') || '0');
}

/** `12500000n` → `"12.5"`. Trailing zeros go, because a pot is read, not audited. */
export function formatAmount(amount: bigint, decimals = JETTON_DECIMALS): string {
    const negative = amount < 0n;
    const digits = (negative ? -amount : amount).toString().padStart(decimals + 1, '0');
    const whole = digits.slice(0, digits.length - decimals);
    const fraction = digits.slice(digits.length - decimals).replace(/0+$/, '');
    const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, '\u2009');
    return `${negative ? '-' : ''}${grouped}${fraction ? `.${fraction}` : ''}`;
}

export function formatTokens(amount: bigint, symbol = 'tUSDT'): string {
    return `${formatAmount(amount)} ${symbol}`;
}
