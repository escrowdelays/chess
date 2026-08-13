/**
 * What a run says while it happens.
 *
 * A scenario takes ten to fifteen minutes, most of it spent waiting for a schedule or for the
 * oracle's next pass, so the log is the only evidence that it is still working. Every line is
 * stamped with the time since the run started rather than the wall clock: what matters when
 * reading one back is that the score landed forty seconds after `endsAt`, not that it was
 * 01:47 in the morning.
 */

const startedAt = Date.now();

function elapsed(): string {
    const seconds = Math.round((Date.now() - startedAt) / 1000);
    return `${String(Math.floor(seconds / 60)).padStart(2, ' ')}:${String(seconds % 60).padStart(2, '0')}`;
}

function line(mark: string, message: string): void {
    console.log(`${elapsed()}  ${mark.padEnd(5)} ${message}`);
}

export const log = {
    /** One thing the run is about to do. */
    step: (message: string) => line('--', message),
    /** One thing the run has established. Everything a scenario claims goes through here. */
    ok: (message: string) => line('ok', message),
    /** Detail under the last line: addresses, amounts, why a number is what it is. */
    detail: (message: string) => console.log(`       ${message}`),
    /** Something survivable that would be misleading to leave out of the record. */
    warn: (message: string) => line('warn', message),
    fail: (message: string) => line('FAIL', message),
};

/**
 * An assertion that is part of the run's output whether it holds or not.
 *
 * A scenario stops at the first one that fails, because everything after it is being measured
 * against a chain that already disagrees with what the scenario thought it was doing.
 */
export function check(claim: string, holds: boolean, detail?: string): void {
    if (holds) {
        log.ok(claim);
        if (detail) log.detail(detail);
        return;
    }
    log.fail(claim);
    if (detail) log.detail(detail);
    throw new Error(`Not true: ${claim}${detail ? ` (${detail})` : ''}`);
}

/** Six decimals, printed without floating point so a buy-in never reads as 9.999999. */
export function tokens(units: bigint): string {
    const sign = units < 0n ? '-' : '';
    const absolute = units < 0n ? -units : units;
    return `${sign}${absolute / 1_000_000n}.${(absolute % 1_000_000n).toString().padStart(6, '0')}`;
}

export function at(unix: number): string {
    return new Date(unix * 1000).toISOString().replace('T', ' ').slice(11, 19);
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
