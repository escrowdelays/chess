import { PerfType } from './chain/contracts';
import type { Language } from './i18n';

/** Text shaping with no React in it, so the awkward cases can be pinned down by tests. */

export function shortAddress(address: string, edge = 4): string {
    return address.length <= edge * 2 + 3 ? address : `${address.slice(0, edge)}…${address.slice(-edge)}`;
}

const perfNames: Record<number, string> = {
    [PerfType.BULLET]: 'bullet',
    [PerfType.BLITZ]: 'blitz',
    [PerfType.RAPID]: 'rapid',
};

export function perfTypeName(perfType: number, language: Language = 'en'): string {
    if (language === 'ru') {
        const russianNames: Record<number, string> = {
            [PerfType.BULLET]: 'пуля',
            [PerfType.BLITZ]: 'блиц',
            [PerfType.RAPID]: 'рапид',
        };
        return russianNames[perfType] ?? `режим ${perfType}`;
    }
    return perfNames[perfType] ?? `perf ${perfType}`;
}

/** Lichess spells a time control as initial+increment, in minutes when it divides evenly. */
export function formatClock(initialSeconds: number, increment: number, language: Language = 'en'): string {
    const minutes = initialSeconds / 60;
    const initial = Number.isInteger(minutes) ? String(minutes) : `${initialSeconds}${language === 'ru' ? 'с' : 's'}`;
    return `${initial}+${increment}`;
}

/**
 * A span of time in the largest two units that say something: "3d 4h", "12m 30s".
 *
 * Two units and not three because the number is read, not measured — nobody waits on the
 * seconds of a three-day quarantine, and a line that changes every second in its last digit
 * draws the eye away from the state it belongs to.
 */
export function formatDuration(seconds: number, language: Language = 'en'): string {
    if (seconds <= 0) return language === 'ru' ? '0с' : '0s';

    const units: [number, string, string][] = [
        [86400, 'd', 'д'],
        [3600, 'h', 'ч'],
        [60, 'm', 'м'],
        [1, 's', 'с'],
    ];

    const parts: string[] = [];
    let left = Math.floor(seconds);
    for (const [size, englishSuffix, russianSuffix] of units) {
        const amount = Math.floor(left / size);
        left -= amount * size;
        const suffix = language === 'ru' ? russianSuffix : englishSuffix;
        if (amount > 0 || parts.length > 0) parts.push(`${amount}${suffix}`);
        if (parts.length === 2) break;
    }
    return parts.join(' ');
}

/** A deadline that has passed reads as elapsed rather than as a negative countdown. */
export function formatCountdown(target: number, now: number, language: Language = 'en'): string {
    return target > now
        ? formatDuration(target - now, language)
        : language === 'ru'
          ? `${formatDuration(now - target, language)} назад`
          : `${formatDuration(now - target, language)} ago`;
}

export function formatTimestamp(unixSeconds: number, language: Language = 'en'): string {
    if (!unixSeconds) return '—';
    return new Date(unixSeconds * 1000).toLocaleString(language === 'ru' ? 'ru-RU' : 'en-US', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
    });
}

/** Doubled points back to chess points: 3 SP is a win and a draw, so 1.5. */
export function formatScorePoints(points: number): string {
    return (points / 2).toFixed(1).replace(/\.0$/, '');
}

export function pluralize(count: number, one: string, many = `${one}s`): string {
    return `${count} ${count === 1 ? one : many}`;
}
