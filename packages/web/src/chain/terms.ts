import { Address } from '@ton/core';

import { PerfType, PoolLimits } from './contracts';
import type { PoolTerms } from './contracts';
import { AmountError, parseAmount } from './amount';
import type { Language } from '../i18n';

/**
 * The create-pool form, and the rules it has to satisfy before a wallet is asked to sign.
 *
 * Every check here has a twin in `validatePoolConfig` in contracts/pool/ChallengePool.tolk.
 * The duplication is the point: a pool that fails validation on chain costs the creator a
 * transaction, a wait and an exit code, while failing here costs a red line under a field.
 * The contract remains the authority — this is a courtesy, not a substitute.
 */

export type PoolFormValues = {
    buyIn: string;
    sponsorDeposit: string;
    minParticipants: string;
    maxParticipants: string;
    registrationDeadline: string;
    startsAt: string;
    endsAt: string;
    perfType: string;
    clockInitial: string;
    clockIncrement: string;
    gameLimit: string;
    minRating: string;
    maxRating: string;
    maxRatingDrop: string;
    quarantinePeriod: string;
    oracleDeadline: string;
    whitelist: string;
};

export type PoolFormErrors = Partial<Record<keyof PoolFormValues, string>>;

export type ValidatedForm =
    | { ok: true; terms: PoolTerms; sponsorDeposit: bigint }
    | { ok: false; errors: PoolFormErrors };

/** `datetime-local` gives local wall-clock time with no zone; the chain wants unix seconds. */
export function localDateTimeToUnix(value: string): number | null {
    if (!value) return null;
    const millis = new Date(value).getTime();
    return Number.isFinite(millis) ? Math.floor(millis / 1000) : null;
}

export function unixToLocalDateTime(seconds: number): string {
    const date = new Date(seconds * 1000);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(
        date.getMinutes(),
    )}`;
}

function readInteger(value: string, bounds: { min: number; max: number }): number | null {
    if (!/^-?\d+$/.test(value.trim())) return null;
    const parsed = Number(value.trim());
    return parsed >= bounds.min && parsed <= bounds.max ? parsed : null;
}

export function validatePoolForm(
    values: PoolFormValues,
    nowSeconds: number,
    language: Language = 'en',
): ValidatedForm {
    const errors: PoolFormErrors = {};
    const t = (english: string, russian: string) => (language === 'ru' ? russian : english);

    let buyIn = 0n;
    let sponsorDeposit = 0n;
    try {
        buyIn = parseAmount(values.buyIn || '0');
    } catch (error) {
        errors.buyIn =
            language === 'ru'
                ? 'Введите сумму в формате 25 или 25.5'
                : error instanceof AmountError
                  ? error.message
                  : 'Invalid amount';
    }
    try {
        sponsorDeposit = parseAmount(values.sponsorDeposit || '0');
    } catch (error) {
        errors.sponsorDeposit =
            language === 'ru'
                ? 'Введите сумму в формате 25 или 25.5'
                : error instanceof AmountError
                  ? error.message
                  : 'Invalid amount';
    }

    const minParticipants = readInteger(values.minParticipants, {
        min: PoolLimits.MIN_PARTICIPANTS_ALLOWED,
        max: PoolLimits.MAX_PARTICIPANTS_HARD_CAP,
    });
    if (minParticipants === null) {
        errors.minParticipants = t(
            `From ${PoolLimits.MIN_PARTICIPANTS_ALLOWED} to ${PoolLimits.MAX_PARTICIPANTS_HARD_CAP}: a pool of one has nothing to divide`,
            `От ${PoolLimits.MIN_PARTICIPANTS_ALLOWED} до ${PoolLimits.MAX_PARTICIPANTS_HARD_CAP}: в пуле из одного игрока нечего делить`,
        );
    }

    const maxParticipants = readInteger(values.maxParticipants, {
        min: PoolLimits.MIN_PARTICIPANTS_ALLOWED,
        max: PoolLimits.MAX_PARTICIPANTS_HARD_CAP,
    });
    if (maxParticipants === null) {
        errors.maxParticipants = t(
            `Up to ${PoolLimits.MAX_PARTICIPANTS_HARD_CAP}, the ceiling of the roster counter`,
            `Не больше ${PoolLimits.MAX_PARTICIPANTS_HARD_CAP} — это предел счётчика участников`,
        );
    } else if (minParticipants !== null && maxParticipants < minParticipants) {
        errors.maxParticipants = t('The cap cannot be below the minimum', 'Максимум не может быть меньше минимума');
    }

    const registrationDeadline = localDateTimeToUnix(values.registrationDeadline);
    const startsAt = localDateTimeToUnix(values.startsAt);
    const endsAt = localDateTimeToUnix(values.endsAt);

    if (registrationDeadline === null)
        errors.registrationDeadline = t('Pick a date and time', 'Выберите дату и время');
    if (startsAt === null) {
        errors.startsAt = t('Pick a date and time', 'Выберите дату и время');
    } else if (startsAt <= nowSeconds) {
        errors.startsAt = t('The start has to be in the future', 'Начало должно быть в будущем');
    }
    if (endsAt === null) {
        errors.endsAt = t('Pick a date and time', 'Выберите дату и время');
    } else if (startsAt !== null && endsAt <= startsAt) {
        errors.endsAt = t('The tournament has to end after it starts', 'Турнир должен закончиться после начала');
    }
    if (registrationDeadline !== null && startsAt !== null && registrationDeadline > startsAt) {
        errors.registrationDeadline = t(
            'Registration cannot close after the tournament starts',
            'Регистрация не может закрыться после начала турнира',
        );
    }

    const perfType = readInteger(values.perfType, { min: PerfType.BULLET, max: PerfType.RAPID });
    if (perfType === null)
        errors.perfType = t('Pick one of bullet, blitz or rapid', 'Выберите пулю, блиц или рапид');

    const clockInitial = readInteger(values.clockInitial, { min: 1, max: 65535 });
    if (clockInitial === null)
        errors.clockInitial = t('Seconds on the clock, at least one', 'Начальное время в секундах, минимум одна');

    const clockIncrement = readInteger(values.clockIncrement, { min: 0, max: 65535 });
    if (clockIncrement === null)
        errors.clockIncrement = t('Seconds added per move, zero or more', 'Добавка за ход в секундах, от нуля');

    const gameLimit = readInteger(values.gameLimit, { min: 1, max: PoolLimits.MAX_GAME_LIMIT });
    if (gameLimit === null)
        errors.gameLimit = t(`From 1 to ${PoolLimits.MAX_GAME_LIMIT}`, `От 1 до ${PoolLimits.MAX_GAME_LIMIT}`);

    const minRating = readInteger(values.minRating, { min: 0, max: 65535 });
    if (minRating === null) errors.minRating = t('A rating between 0 and 65535', 'Рейтинг от 0 до 65535');

    const maxRating = readInteger(values.maxRating, { min: 0, max: 65535 });
    if (maxRating === null) {
        errors.maxRating = t('A rating between 0 and 65535', 'Рейтинг от 0 до 65535');
    } else if (minRating !== null && maxRating < minRating) {
        errors.maxRating = t('The ceiling cannot be below the floor', 'Верхняя граница не может быть ниже нижней');
    }

    const maxRatingDrop = readInteger(values.maxRatingDrop, { min: 0, max: 65535 });
    if (maxRatingDrop === null)
        errors.maxRatingDrop = t(
            'How far below the 90-day anchor a player may be',
            'Допустимое отставание от ориентира за 90 дней',
        );

    const quarantinePeriod = readInteger(values.quarantinePeriod, { min: 0, max: 4_000_000_000 });
    if (quarantinePeriod === null)
        errors.quarantinePeriod = t(
            'Seconds to hold the money after the score',
            'Сколько секунд удерживать средства после публикации счёта',
        );

    const oracleDeadline = readInteger(values.oracleDeadline, {
        min: PoolLimits.MIN_ORACLE_DEADLINE,
        max: 4_000_000_000,
    });
    if (oracleDeadline === null) {
        errors.oracleDeadline = t(
            `At least ${PoolLimits.MIN_ORACLE_DEADLINE} seconds, or an honest pool would cancel itself`,
            `Не меньше ${PoolLimits.MIN_ORACLE_DEADLINE} секунд, иначе честный пул может отмениться сам`,
        );
    }

    let whitelist: Address[] | null = null;
    const listed = values.whitelist
        .split(/[\s,;]+/)
        .map((entry) => entry.trim())
        .filter(Boolean);
    if (listed.length > 0) {
        try {
            whitelist = listed.map((entry) => Address.parse(entry));
        } catch {
            errors.whitelist = t('One of these is not a TON address', 'Одна из строк не является адресом TON');
        }
    }

    if (Object.keys(errors).length > 0) {
        return { ok: false, errors };
    }

    return {
        ok: true,
        sponsorDeposit,
        terms: {
            buyIn,
            minParticipants: minParticipants!,
            maxParticipants: maxParticipants!,
            registrationDeadline: registrationDeadline!,
            startsAt: startsAt!,
            endsAt: endsAt!,
            oracleDeadline: oracleDeadline!,
            quarantinePeriod: quarantinePeriod!,
            whitelist,
            gameRules: {
                gameLimit: gameLimit!,
                perfType: perfType!,
                clockInitial: clockInitial!,
                clockIncrement: clockIncrement!,
                minRating: minRating!,
                maxRating: maxRating!,
                maxRatingDrop: maxRatingDrop!,
            },
        },
    };
}

/** A form filled in with a plausible demo pool: blitz 3+2, a week long, small stakes. */
export function defaultPoolForm(nowSeconds: number): PoolFormValues {
    const hour = 3600;
    return {
        buyIn: '10',
        sponsorDeposit: '0',
        minParticipants: '2',
        maxParticipants: '16',
        registrationDeadline: unixToLocalDateTime(nowSeconds + hour),
        startsAt: unixToLocalDateTime(nowSeconds + hour),
        endsAt: unixToLocalDateTime(nowSeconds + 7 * 24 * hour),
        perfType: String(PerfType.BLITZ),
        clockInitial: '180',
        clockIncrement: '2',
        gameLimit: '20',
        minRating: '1000',
        maxRating: '2200',
        maxRatingDrop: '100',
        quarantinePeriod: '300',
        oracleDeadline: String(6 * hour),
        whitelist: '',
    };
}
