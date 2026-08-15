import { useCallback, useEffect, useState } from 'react';
import { Address } from '@ton/core';

import { formatAmount } from '../chain/amount';
import { createPoolMessage, GasBudget, oraclePrepayment, oraclePrepaymentMessage } from '../chain/messages';
import { describeChainError, PoolNotFoundError, predictPoolAddress, readFactory, readPool } from '../chain/reader';
import { PerfType } from '../chain/contracts';
import { defaultPoolForm, validatePoolForm } from '../chain/terms';
import type { PoolFormErrors, PoolFormValues } from '../chain/terms';
import { factoryAddress } from '../config';
import { formatDuration } from '../format';
import { useResource } from '../hooks';
import { useI18n } from '../i18n';
import { rememberPool } from '../pools-store';
import { navigate } from '../router';
import { rememberPendingSponsor } from './sponsor-handoff';
import { AddressChip, Field, Notice, Spinner } from '../ui/primitives';
import { useToasts } from '../ui/toasts';
import { useWallet } from '../wallet';

const QUARANTINE_CHOICES: [string, string, string][] = [
    ['0', 'None — for demos only', 'Нет — только для демонстрации'],
    ['300', '5 minutes', '5 минут'],
    ['3600', '1 hour', '1 час'],
    ['259200', '72 hours — what Lichess asks for', '72 часа — рекомендация Lichess'],
];

const ORACLE_DEADLINE_CHOICES: [string, string, string][] = [
    ['3600', '1 hour', '1 час'],
    ['21600', '6 hours', '6 часов'],
    ['86400', '24 hours', '24 часа'],
];

/** A seqno the creator has not used before; the pair (creator, seqno) fixes the pool address. */
const freshSeqno = () => Math.floor(Math.random() * 0xffffffff);

export function CreatePoolPage() {
    const { language, t } = useI18n();
    const factory = factoryAddress();
    const { address, connected, connect, send } = useWallet();
    const toasts = useToasts();

    const [values, setValues] = useState<PoolFormValues>(() => defaultPoolForm(Math.floor(Date.now() / 1000)));
    const [errors, setErrors] = useState<PoolFormErrors>({});
    const [seqno, setSeqno] = useState(freshSeqno);
    const [submitting, setSubmitting] = useState(false);
    const [awaiting, setAwaiting] = useState<string | null>(null);

    const loadFactory = useCallback(() => readFactory(factory!), [factory]);
    const factoryData = useResource(factory ? loadFactory : null, [factory?.toString()]);

    const predict = useCallback(
        () => predictPoolAddress(factory!, address!, seqno),
        [factory, address, seqno],
    );
    const predicted = useResource(factory && address ? predict : null, [
        factory?.toString(),
        address?.toString(),
        seqno,
    ]);

    const set = (key: keyof PoolFormValues) => (event: { target: { value: string } }) => {
        setValues((current) => ({ ...current, [key]: event.target.value }));
        setErrors((current) => ({ ...current, [key]: undefined }));
    };

    const minQuarantine = factoryData.data?.minQuarantinePeriod ?? 0;
    const oracle = factoryData.data?.oracleAddress ?? null;
    // Quoted from the field as it is typed, so the price follows the roster cap; a half-typed
    // number simply has no price to show yet.
    const plannedMax = /^\d+$/.test(values.maxParticipants.trim()) ? Number(values.maxParticipants.trim()) : null;
    const prepayment = plannedMax ? oraclePrepayment(plannedMax) : null;

    const submit = async () => {
        if (!factory || !address) return;

        const validated = validatePoolForm(values, Math.floor(Date.now() / 1000), language);
        if (!validated.ok) {
            setErrors(validated.errors);
            toasts.error(
                t(
                    'Some fields need fixing before a wallet is asked to sign',
                    'Исправьте ошибки в полях до запроса подписи кошелька',
                ),
            );
            return;
        }
        if (validated.terms.quarantinePeriod < minQuarantine) {
            setErrors({
                quarantinePeriod: t(
                    `This factory refuses anything under ${formatDuration(minQuarantine, language)}`,
                    `Эта фабрика не принимает карантин короче ${formatDuration(minQuarantine, language)}`,
                ),
            });
            return;
        }

        setSubmitting(true);
        try {
            const poolAddress = predicted.data ?? (await predictPoolAddress(factory, address, seqno));
            // Two messages, one signature. The prepayment is skipped rather than guessed if the
            // factory never answered: the oracle it names is the only address this app is
            // willing to send TON to, and a pool without it is served all the same.
            await send([
                createPoolMessage(factory, seqno, validated.terms),
                ...(oracle
                    ? [
                          oraclePrepaymentMessage({
                              oracle,
                              maxParticipants: validated.terms.maxParticipants,
                              poolSeqno: seqno,
                          }),
                      ]
                    : []),
            ]);

            if (validated.sponsorDeposit > 0n) {
                // The deposit is a separate jetton transfer and cannot be sent yet: until the
                // pool has learned its own jetton wallet through TEP-89 it refuses deposits
                // and sends them straight back. The pool page picks this up and offers it as
                // soon as the pool is ready for it.
                rememberPendingSponsor(poolAddress.toString(), validated.sponsorDeposit);
            }

            rememberPool(poolAddress.toString(), 'created');
            setAwaiting(poolAddress.toString());
            toasts.ok(
                t(
                    'The wallet has the creation message; waiting for the pool to appear',
                    'Сообщение создания передано кошельку; ждём появления пула',
                ),
            );
        } catch (error) {
            toasts.error(error instanceof Error ? error.message : String(error));
            setSubmitting(false);
        }
    };

    if (!factory) {
        return (
            <Notice kind="warn">
                {t(
                    'No pool factory is configured, and every pool is deployed by one. Set its address in',
                    'Фабрика пулов не настроена, а каждый пул разворачивается через неё. Сначала укажите адрес в',
                )}{' '}
                <a href="#/">{t('the settings on the pools page', 'настройках на странице пулов')}</a>.
            </Notice>
        );
    }

    if (awaiting) {
        return <AwaitingDeploy address={awaiting} />;
    }

    return (
        <div className="stack">
            <div className="page-head">
                <h1>{t('Create a pool', 'Создать пул')}</h1>
                <p className="muted">
                    {t(
                        'Everything here is frozen the moment the first player pays in — the contract refuses to change a config with a roster behind it.',
                        'Все параметры фиксируются, как только первый игрок внесёт средства: контракт не позволяет менять настройки пула с участниками.',
                    )}
                </p>
            </div>

            <div className="card">
                <fieldset>
                    <legend>{t('Money', 'Деньги')}</legend>
                    <div className="grid two">
                        <Field
                            label={t('Buy-in, tUSDT', 'Взнос, tUSDT')}
                            error={errors.buyIn}
                            hint={t(
                                'The same for everyone. Zero makes a sponsored pool nobody pays to enter.',
                                'Одинаков для всех. Нулевой взнос создаёт спонсорский пул с бесплатным входом.',
                            )}
                        >
                            <input value={values.buyIn} onChange={set('buyIn')} inputMode="decimal" />
                        </Field>
                        <Field
                            label={t('Sponsor deposit, tUSDT', 'Спонсорский депозит, tUSDT')}
                            error={errors.sponsorDeposit}
                            hint={t(
                                'Your own money into the pot. Sent as a second transfer once the pool is up.',
                                'Ваши средства в общем банке. Отправляются вторым переводом после запуска пула.',
                            )}
                        >
                            <input
                                value={values.sponsorDeposit}
                                onChange={set('sponsorDeposit')}
                                inputMode="decimal"
                            />
                        </Field>
                    </div>
                </fieldset>

                <fieldset>
                    <legend>{t('Roster', 'Участники')}</legend>
                    <div className="grid two">
                        <Field
                            label={t('Minimum players', 'Минимум игроков')}
                            error={errors.minParticipants}
                            hint={t(
                                'Fewer than this at the start time and the pool cancels, refunding everyone.',
                                'Если к началу игроков будет меньше, пул отменится и вернёт всем средства.',
                            )}
                        >
                            <input value={values.minParticipants} onChange={set('minParticipants')} />
                        </Field>
                        <Field label={t('Maximum players', 'Максимум игроков')} error={errors.maxParticipants}>
                            <input value={values.maxParticipants} onChange={set('maxParticipants')} />
                        </Field>
                    </div>
                    <div style={{ marginTop: 16 }}>
                        <Field
                            label={t('Whitelist (optional)', 'Белый список (необязательно)')}
                            error={errors.whitelist}
                            hint={t(
                                'One address per line. Leave empty and anyone with a permit may join.',
                                'Один адрес в строке. Оставьте пустым, чтобы мог войти любой игрок с разрешением.',
                            )}
                        >
                            <textarea value={values.whitelist} onChange={set('whitelist')} />
                        </Field>
                    </div>
                </fieldset>

                <fieldset>
                    <legend>{t('Schedule', 'Расписание')}</legend>
                    <div className="grid three">
                        <Field
                            label={t('Registration closes', 'Регистрация закрывается')}
                            error={errors.registrationDeadline}
                            hint={t('No later than the start.', 'Не позже начала турнира.')}
                        >
                            <input
                                type="datetime-local"
                                value={values.registrationDeadline}
                                onChange={set('registrationDeadline')}
                            />
                        </Field>
                        <Field
                            label={t('Tournament starts', 'Турнир начинается')}
                            error={errors.startsAt}
                            hint={t('Games count from here.', 'С этого момента партии идут в зачёт.')}
                        >
                            <input type="datetime-local" value={values.startsAt} onChange={set('startsAt')} />
                        </Field>
                        <Field label={t('Tournament ends', 'Турнир заканчивается')} error={errors.endsAt}>
                            <input type="datetime-local" value={values.endsAt} onChange={set('endsAt')} />
                        </Field>
                    </div>
                    <div className="grid two" style={{ marginTop: 16 }}>
                        <Field
                            label={t('Quarantine', 'Карантин')}
                            error={errors.quarantinePeriod}
                            hint={t(
                                'How long the score is public but the money still locked, so Lichess has time to catch a cheater.',
                                'Сколько времени счёт уже виден, но средства ещё заблокированы, чтобы Lichess успел выявить нарушителя.',
                            )}
                        >
                            <select value={values.quarantinePeriod} onChange={set('quarantinePeriod')}>
                                {QUARANTINE_CHOICES.map(([seconds, english, russian]) => (
                                    <option key={seconds} value={seconds} disabled={Number(seconds) < minQuarantine}>
                                        {t(english, russian)}
                                    </option>
                                ))}
                            </select>
                        </Field>
                        <Field
                            label={t('Oracle deadline', 'Срок ответа оракула')}
                            error={errors.oracleDeadline}
                            hint={t(
                                'Silence for longer than this after the end and the pool cancels itself, refunding everyone.',
                                'Если оракул не ответит за это время после завершения, пул отменится и вернёт всем средства.',
                            )}
                        >
                            <select value={values.oracleDeadline} onChange={set('oracleDeadline')}>
                                {ORACLE_DEADLINE_CHOICES.map(([seconds, english, russian]) => (
                                    <option key={seconds} value={seconds}>
                                        {t(english, russian)}
                                    </option>
                                ))}
                            </select>
                        </Field>
                    </div>
                </fieldset>

                <fieldset>
                    <legend>{t('Games that count', 'Зачётные партии')}</legend>
                    <div className="grid three">
                        <Field label={t('Category', 'Категория')} error={errors.perfType}>
                            <select value={values.perfType} onChange={set('perfType')}>
                                <option value={PerfType.BULLET}>{t('bullet', 'пуля')}</option>
                                <option value={PerfType.BLITZ}>{t('blitz', 'блиц')}</option>
                                <option value={PerfType.RAPID}>{t('rapid', 'рапид')}</option>
                            </select>
                        </Field>
                        <Field label={t('Clock, seconds', 'Время, секунды')} error={errors.clockInitial}>
                            <input value={values.clockInitial} onChange={set('clockInitial')} />
                        </Field>
                        <Field label={t('Increment, seconds', 'Добавка, секунды')} error={errors.clockIncrement}>
                            <input value={values.clockIncrement} onChange={set('clockIncrement')} />
                        </Field>
                    </div>
                    <div className="grid three" style={{ marginTop: 16 }}>
                        <Field
                            label={t('Games counted', 'Количество партий')}
                            error={errors.gameLimit}
                            hint={t(
                                'The first N that pass the filters. 20–50 is a sane range.',
                                'Первые N партий, прошедших фильтры. Разумный диапазон — 20–50.',
                            )}
                        >
                            <input value={values.gameLimit} onChange={set('gameLimit')} />
                        </Field>
                        <Field label={t('Rating floor', 'Минимальный рейтинг')} error={errors.minRating}>
                            <input value={values.minRating} onChange={set('minRating')} />
                        </Field>
                        <Field label={t('Rating ceiling', 'Максимальный рейтинг')} error={errors.maxRating}>
                            <input value={values.maxRating} onChange={set('maxRating')} />
                        </Field>
                    </div>
                    <div className="grid two" style={{ marginTop: 16 }}>
                        <Field
                            label={t(
                                'Allowed drop from the 90-day anchor',
                                'Допустимое падение от ориентира за 90 дней',
                            )}
                            error={errors.maxRatingDrop}
                            hint={t(
                                'The anti-sandbagging rule: the oracle compares the current rating with the highest weekly median of the last 90 days.',
                                'Защита от намеренного снижения рейтинга: оракул сравнивает текущий рейтинг с максимальной недельной медианой за последние 90 дней.',
                            )}
                        >
                            <input value={values.maxRatingDrop} onChange={set('maxRatingDrop')} />
                        </Field>
                    </div>
                    <p className="hint">
                        {t(
                            'Only rated standard games from the public queue count, and no more than two against the same opponent. Games between two players of this pool never count.',
                            'Учитываются только рейтинговые стандартные партии из открытой очереди — не больше двух против одного соперника. Партии между участниками этого пула не учитываются.',
                        )}
                    </p>
                </fieldset>
            </div>

            <div className="card">
                <h3>{t('Where it will land', 'Будущий адрес')}</h3>
                <div className="row">
                    <span className="muted small">{t('Pool number', 'Номер пула')}</span>
                    <span className="mono">{seqno}</span>
                    <button className="btn small" onClick={() => setSeqno(freshSeqno())}>
                        {t('Pick another', 'Выбрать другой')}
                    </button>
                </div>
                <div className="row" style={{ marginTop: 10 }}>
                    <span className="muted small">{t('Address', 'Адрес')}</span>
                    {predicted.data ? (
                        <AddressChip address={predicted.data} />
                    ) : predicted.error ? (
                        <span className="muted small">{t('the factory did not answer', 'фабрика не ответила')}</span>
                    ) : connected ? (
                        <span className="muted small">{t('computing…', 'вычисление…')}</span>
                    ) : (
                        <span className="muted small">
                            {t('connect a wallet to see it', 'подключите кошелёк, чтобы увидеть адрес')}
                        </span>
                    )}
                </div>
                <p className="hint">
                    {t(
                        'The address is fixed by the factory, your wallet and this number, so it exists as a link before the pool does. Creating costs',
                        'Адрес определяется фабрикой, вашим кошельком и этим номером, поэтому ссылка существует ещё до появления пула. Бюджет создания —',
                    )}{' '}
                    {formatAmount(GasBudget.CREATE_POOL, 9)} TON{' '}
                    {t(
                        'of gas, most of which stays with the pool to pay for its own messages.',
                        'на газ; большая часть остаётся пулу для оплаты собственных сообщений.',
                    )}
                </p>
                {oracle && prepayment ? (
                    <>
                        <p className="hint">
                            {t(
                                'A second message in the same signature sends',
                                'Второе сообщение в той же подписи отправляет',
                            )}{' '}
                            {formatAmount(prepayment, 9)} TON{' '}
                            {t(
                                'to the wallet of the oracle towards what it will spend on this pool: the pokes that move it between phases, and the score report, which takes one message per 25 seats. Nothing on chain records this payment — the oracle scores a pool that never sent it in exactly the same way.',
                                'на кошелёк оракула — в счёт того, что он потратит на этот пул: толчки, переводящие пул между фазами, и публикация счёта, по одному сообщению на каждые 25 мест. В блокчейне этот платёж нигде не учитывается: пул без него оракул считает точно так же.',
                            )}
                        </p>
                        <div className="row">
                            <span className="muted small">{t('Oracle', 'Оракул')}</span>
                            <AddressChip address={oracle} />
                        </div>
                    </>
                ) : null}
            </div>

            <div className="row">
                {connected ? (
                    <button className="btn primary" onClick={submit} disabled={submitting}>
                        {submitting ? <Spinner /> : null} {t('Create the pool', 'Создать пул')}
                    </button>
                ) : (
                    <button className="btn primary" onClick={connect}>
                        {t('Connect a wallet', 'Подключить кошелёк')}
                    </button>
                )}
                {values.sponsorDeposit && values.sponsorDeposit !== '0' ? (
                    <span className="muted small">
                        {t(
                            'The sponsor deposit is a second signature, offered on the pool page once the pool can accept tokens.',
                            'Спонсорский депозит требует второй подписи; она будет предложена на странице пула, когда он сможет принимать жетоны.',
                        )}
                    </span>
                ) : null}
            </div>
        </div>
    );
}

/**
 * The gap between a signature and a contract.
 *
 * The factory deploys the pool with an internal message and the pool then asks the jetton
 * master which wallet is its own, so there are several seconds where the address is correct and
 * there is nothing at it. Saying that is better than an error page.
 *
 * Only a missing pool is that gap, though. Anything else — a rate-limited endpoint, a config
 * this build cannot parse — is a pool that may well be deployed and a page that cannot see it,
 * and waiting quietly on it is how a spinner runs for ten minutes over a working pool.
 */
function AwaitingDeploy({ address }: { address: string }) {
    const { language, t } = useI18n();
    const [elapsed, setElapsed] = useState(0);
    const load = useCallback(() => readPool(Address.parse(address)), [address]);
    const pool = useResource(load, [address], { intervalMs: 3000 });
    const unreadable = pool.error && !(pool.error instanceof PoolNotFoundError) ? pool.error : null;

    useEffect(() => {
        const timer = setInterval(() => setElapsed((seconds) => seconds + 1), 1000);
        return () => clearInterval(timer);
    }, []);

    useEffect(() => {
        if (pool.data) navigate({ name: 'pool', address });
    }, [pool.data, address]);

    return (
        <div className="card">
            <h2>{t('Creating the pool', 'Создание пула')}</h2>
            <div className="row" style={{ marginTop: 12 }}>
                <Spinner />
                <span className="muted">
                    {t('Waiting for the factory to deploy it', 'Ждём, пока фабрика развернёт пул')} —{' '}
                    {formatDuration(elapsed, language)} {t('so far', 'прошло')}.
                </span>
            </div>
            <div className="row" style={{ marginTop: 12 }}>
                <span className="muted small">{t('Address', 'Адрес')}</span>
                <AddressChip address={address} />
            </div>
            {unreadable ? (
                <div style={{ marginTop: 16 }}>
                    <Notice kind="error">
                        {t('The pool cannot be read', 'Не удалось прочитать пул')}:{' '}
                        {describeChainError(unreadable, language)}.{' '}
                        {t(
                            "That is this browser's view of the chain, not a verdict on the pool — open the address in an explorer before creating it again.",
                            'Это результат чтения блокчейна браузером, а не окончательный статус пула. Перед повторным созданием откройте адрес в обозревателе.',
                        )}
                    </Notice>
                </div>
            ) : elapsed > 60 ? (
                <div style={{ marginTop: 16 }}>
                    <Notice kind="warn">
                        {t(
                            'This is taking longer than a deploy usually does. If the wallet never sent the message, creating again with another pool number is safe — nothing was paid into this one.',
                            'Развёртывание занимает больше времени, чем обычно. Если кошелёк не отправил сообщение, можно безопасно создать пул снова с другим номером: в этот пул средства не вносились.',
                        )}
                    </Notice>
                </div>
            ) : null}
        </div>
    );
}