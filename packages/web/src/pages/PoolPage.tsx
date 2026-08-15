import { useCallback, useEffect, useMemo, type ReactNode } from 'react';
import { Address } from '@ton/core';

import { formatTokens } from '../chain/amount';
import { PoolState } from '../chain/contracts';
import { claimMessage, pokeMessage } from '../chain/messages';
import { dueTransition, isCreator, nextDeadline, phaseOf, seatOf } from '../chain/pool';
import type { PoolView } from '../chain/pool';
import { describeChainError, readPool } from '../chain/reader';
import { claimableFor } from '../chain/settlement';
import { formatClock, formatScorePoints, formatTimestamp, perfTypeName, shortAddress } from '../format';
import { useNow, useResource, type Resource } from '../hooks';
import { useI18n } from '../i18n';
import { describeOracleError, eligibility, standings as fetchStandings } from '../oracle/api';
import { liveTable, type LiveTable, type TableRow } from '../oracle/view';
import { rememberPool } from '../pools-store';
import { AddressChip, Countdown, Figure, KeyValue, Notice, Spinner, StateBadge } from '../ui/primitives';
import { useToasts } from '../ui/toasts';
import { useWallet } from '../wallet';
import { JoinPanel } from './JoinPanel';
import { JourneyCard } from './JourneyCard';
import { SponsorPanel } from './SponsorPanel';

/** How often the page re-reads the pool. A pool changes without telling the browser. */
const POLL_MS = 6000;

/**
 * How often the page asks the oracle for the provisional table.
 *
 * A minute rather than the six seconds the chain gets: the answer is cached on the oracle for five
 * minutes anyway, because computing it costs a stream of games per participant, and a chess game
 * takes minutes to play. Asking faster would move no number and would spend the rate limit that
 * the permits and the reports share.
 */
const STANDINGS_POLL_MS = 60_000;

/** The phases the oracle will answer for; outside them the contract holds the score. */
const LIVE_STANDINGS_PHASES = new Set<number>([
    PoolState.RUNNING,
    PoolState.AWAITING_RESULTS,
    PoolState.QUARANTINE,
]);

export function PoolPage({ address }: { address: string }) {
    const { language, t } = useI18n();
    const parsed = useMemo(() => {
        try {
            return Address.parse(address);
        } catch {
            return null;
        }
    }, [address]);

    const load = useCallback(() => readPool(parsed!), [parsed]);
    const pool = useResource(parsed ? load : null, [address], { intervalMs: POLL_MS });
    const now = useNow();

    useEffect(() => {
        if (parsed) rememberPool(parsed.toString(), 'visited');
    }, [parsed]);

    if (!parsed) {
        return <Notice kind="error">{t('That is not a TON address.', 'Это не адрес TON.')}</Notice>;
    }
    if (pool.initial) {
        return (
            <div className="card row">
                <Spinner /> <span className="muted">{t('Reading the pool…', 'Загрузка пула…')}</span>
            </div>
        );
    }
    if (!pool.data) {
        return <Notice kind="error">{describeChainError(pool.error, language)}</Notice>;
    }

    return <PoolScreen pool={pool.data} now={now} reload={pool.reload} />;
}

function PoolScreen({ pool, now, reload }: { pool: PoolView; now: number; reload: () => void }) {
    const { language, t } = useI18n();
    const { address, connected, send } = useWallet();
    const toasts = useToasts();

    const phase = phaseOf(pool);
    const due = dueTransition(pool, now);
    const deadline = nextDeadline(pool);
    const mySeat = seatOf(pool, address);
    const mine = claimableFor(pool, address);

    /*
     * Both oracle answers are asked for here and handed down, rather than by each card that wants
     * one. Two reasons, and the second is the important one.
     *
     * The cheap one: the standings and the eligibility verdict are each read by two cards now, and
     * two components polling the same throttled endpoint would double the traffic for one number.
     *
     * The one that matters: the checklist and the table would otherwise be looking at two
     * different snapshots of the same tournament, taken up to a minute apart, and the share is in
     * both of them. A player reading "225 tUSDT" in one place and "210 tUSDT" in the other has
     * found a bug, and would be right to think so.
     */
    const livePhase = LIVE_STANDINGS_PHASES.has(pool.state);
    const loadStandings = useCallback(() => fetchStandings(pool.address), [pool.address]);
    const live = useResource(livePhase ? loadStandings : null, [pool.address.toString(), livePhase], {
        intervalMs: STANDINGS_POLL_MS,
    });
    const table = useMemo(() => liveTable(pool, live.data), [pool, live.data]);

    // Only while entering is still a question. Outside registration the oracle answers a
    // pool-level refusal and looks at neither the account nor the rating, so asking would spend a
    // throttled request on a sentence the page can already say for itself.
    const asking = pool.state === PoolState.REGISTRATION && !!address && !mySeat;
    const loadVerdict = useCallback(() => eligibility(pool.address, address!), [pool.address, address]);
    const verdict = useResource(asking ? loadVerdict : null, [
        pool.address.toString(),
        address?.toString(),
        asking,
    ]);

    const poke = async () => {
        try {
            await send([pokeMessage(pool.address)]);
            toasts.ok(
                t(
                    'Sent. The pool moves on as soon as the message lands.',
                    'Отправлено. Пул перейдёт дальше, как только сообщение будет доставлено.',
                ),
            );
        } catch (error) {
            toasts.error(error instanceof Error ? error.message : String(error));
        }
    };

    const claim = async () => {
        try {
            await send([claimMessage(pool.address)]);
            toasts.ok(
                t(
                    'Claim sent. The tokens arrive in your jetton wallet in a few seconds.',
                    'Запрос выплаты отправлен. Жетоны поступят на ваш кошелёк через несколько секунд.',
                ),
            );
        } catch (error) {
            toasts.error(error instanceof Error ? error.message : String(error));
        }
    };

    return (
        <div className="stack">
            <div className="page-head">
                <div className="row">
                    <h1 style={{ margin: 0 }}>
                        {t('Pool', 'Пул')} <span className="mono seqno">#{pool.poolSeqno}</span>
                    </h1>
                    <StateBadge phase={phase} />
                    <div className="spacer" />
                    <button className="btn small" onClick={reload}>
                        {t('Refresh', 'Обновить')}
                    </button>
                </div>
                <div className="row" style={{ marginTop: 6 }}>
                    <AddressChip address={pool.address} />
                    <span className="muted small">
                        {t('created by', 'создатель')}: <AddressChip address={pool.creatorAddress} />
                    </span>
                </div>
            </div>

            <StateBanner pool={pool} now={now} />

            <div className="grid three">
                <Figure
                    label={pool.state === PoolState.FINALIZED ? t('Final pot', 'Итоговый банк') : t('Pot', 'Банк')}
                    value={formatTokens(pool.state === PoolState.FINALIZED ? pool.finalPot : pool.pot)}
                    accent
                    hint={
                        pool.sponsorDeposited > 0n
                            ? t(
                                  `${formatTokens(pool.sponsorDeposited)} of it from the creator`,
                                  `${formatTokens(pool.sponsorDeposited)} внесено создателем`,
                              )
                            : undefined
                    }
                />
                <Figure
                    label={t('Players', 'Игроки')}
                    value={`${pool.participantCount} / ${pool.config.maxParticipants}`}
                    hint={
                        pool.disqualifiedCount > 0
                            ? t(
                                  `${pool.disqualifiedCount} disqualified`,
                                  `${pool.disqualifiedCount} дисквалифицировано`,
                              )
                            : t(
                                  `${pool.config.minParticipants} needed to start`,
                                  `для старта нужно ${pool.config.minParticipants}`,
                              )
                    }
                />
                <Figure label={t('Buy-in', 'Взнос')} value={formatTokens(pool.config.buyIn)} />
                {deadline ? (
                    <Figure
                        label={translatedDeadline(deadline.label, t)}
                        value={<Countdown target={deadline.at} now={now} />}
                        hint={formatTimestamp(deadline.at, language)}
                    />
                ) : null}
                {pool.state === PoolState.QUARANTINE || pool.state === PoolState.FINALIZED ? (
                    <Figure
                        label={t('Points scored', 'Набрано очков')}
                        value={formatScorePoints(pool.totalScorePoints)}
                        hint={t('Win 2, draw 1 — halved for display', 'Победа 2, ничья 1 — на экране делится пополам')}
                    />
                ) : null}
            </div>

            {due ? (
                <Notice kind="warn">
                    <div className="row">
                        <span style={{ flex: 1 }}>
                            {t('This pool should be', 'Пул уже должен быть в состоянии')}{' '}
                            <strong>{translatedPhase(due.to, t)}</strong>,{' '}
                            {t('because', 'потому что')} {translatedDueReason(due.because, t)}.{' '}
                            {t(
                                'A contract cannot wake itself — somebody has to nudge it, and the nudge pays nothing, so anyone will do.',
                                'Контракт не может проснуться сам: кто-то должен подтолкнуть его. Вознаграждения за это нет, поэтому сделать это может любой.',
                            )}
                        </span>
                        <button className="btn" onClick={poke} disabled={!connected}>
                            {t('Nudge it', 'Подтолкнуть')}
                        </button>
                    </div>
                </Notice>
            ) : null}

            <JourneyCard
                pool={pool}
                now={now}
                verdict={verdict.data}
                verdictError={verdict.error}
                table={table}
            />

            {pool.state === PoolState.REGISTRATION && (
                <JoinPanel pool={pool} verdict={verdict} onJoined={reload} />
            )}
            {pool.state === PoolState.REGISTRATION && isCreator(pool, address) && (
                <SponsorPanel pool={pool} onSent={reload} />
            )}

            {(pool.state === PoolState.FINALIZED || pool.state === PoolState.CANCELLED) && connected && (
                <div className="card">
                    <h3>{t('Your money', 'Ваши средства')}</h3>
                    {mine.amount > 0n ? (
                        <div className="row">
                            <span style={{ flex: 1 }}>
                                <strong>{formatTokens(mine.amount)}</strong>{' '}
                                {t('is waiting for you.', 'ожидает получения.')}{' '}
                                <ClaimExplanation pool={pool} />
                            </span>
                            <button className="btn primary" onClick={claim}>
                                {t('Claim', 'Получить')}
                            </button>
                        </div>
                    ) : mySeat?.claimed ? (
                        <p className="muted" style={{ margin: 0 }}>
                            {t(
                                'Already claimed. A share is paid once and the flag that says so cannot be unset.',
                                'Уже получено. Доля выплачивается один раз, и этот флаг нельзя отменить.',
                            )}
                        </p>
                    ) : mySeat?.disqualified ? (
                        <p className="muted" style={{ margin: 0 }}>
                            {t(
                                'This seat was disqualified, so its buy-in stayed in the pot and went to the players who were not.',
                                'Участник дисквалифицирован: его взнос остался в банке и был разделён между остальными игроками.',
                            )}
                        </p>
                    ) : mySeat ? (
                        <p className="muted" style={{ margin: 0 }}>
                            {t(
                                'Nothing to claim: no points from this seat, so its buy-in was divided among the players who scored.',
                                'Получать нечего: участник не набрал очков, поэтому его взнос разделён между набравшими очки.',
                            )}
                        </p>
                    ) : (
                        <p className="muted" style={{ margin: 0 }}>
                            {t('This wallet has no seat in this pool.', 'Этот кошелёк не участвует в пуле.')}
                        </p>
                    )}
                </div>
            )}

            <Standings pool={pool} you={address} table={table} live={live} />
            <Rules pool={pool} />
        </div>
    );
}

/** The one thing the page has to say before anything else, per state. */
function StateBanner({ pool, now }: { pool: PoolView; now: number }) {
    const { language, t } = useI18n();
    switch (pool.state) {
        case PoolState.REGISTRATION:
            return (
                <Notice>
                    {t('Open for entries until', 'Регистрация открыта до')}{' '}
                    {formatTimestamp(pool.config.registrationDeadline, language)}.{' '}
                    {t(
                        'Every entry is checked against the rating rules by the oracle before the contract will take the money.',
                        'Перед приёмом средств оракул проверяет каждого игрока по рейтинговым правилам.',
                    )}
                </Notice>
            );
        case PoolState.RUNNING:
            return (
                <Notice kind="ok">
                    {t('Running.', 'Турнир идёт.')} {t('Play', 'Играйте в')}{' '}
                    {perfTypeName(pool.config.gameRules.perfType, language)}{' '}
                    {formatClock(
                        pool.config.gameRules.clockInitial,
                        pool.config.gameRules.clockIncrement,
                        language,
                    )}{' '}
                    {t(
                        'from the public queue on Lichess whenever you like',
                        'из открытой очереди Lichess в удобное время',
                    )}{' '}
                    —{' '}
                    {t('the first', 'в зачёт пойдут первые')} {pool.config.gameRules.gameLimit}{' '}
                    {t('games that pass the filters.', 'партий, прошедших фильтры.')}
                </Notice>
            );
        case PoolState.AWAITING_RESULTS:
            return (
                <Notice kind="warn">
                    {t('The tournament is over and the oracle is counting.', 'Турнир завершён, оракул считает результаты.')}{' '}
                    {t('If it says nothing by', 'Если он не ответит до')}{' '}
                    {formatTimestamp(pool.config.endsAt + pool.config.oracleDeadline, language)},{' '}
                    {t(
                        'the pool cancels itself and everybody takes their buy-in back.',
                        'пул отменится, и все получат свои взносы обратно.',
                    )}
                </Notice>
            );
        case PoolState.QUARANTINE:
            return (
                <Notice kind="locked">
                    <strong>{t('The score is in and the money is locked.', 'Счёт опубликован, средства заблокированы.')}</strong>{' '}
                    {t('Payouts unlock in', 'Выплаты откроются через')}{' '}
                    <Countdown target={pool.quarantineUntil} now={now} /> (
                    {formatTimestamp(pool.quarantineUntil, language)}).{' '}
                    {t(
                        'Lichess does not catch a cheater the moment they cheat, so this is the window in which the oracle can still disqualify one — and every disqualification raises what everyone else is owed.',
                        'Lichess выявляет нарушения не мгновенно, поэтому в течение этого окна оракул ещё может дисквалифицировать игрока. Каждая дисквалификация увеличивает доли остальных.',
                    )}
                </Notice>
            );
        case PoolState.FINALIZED:
            return (
                <Notice kind="ok">
                    {t(
                        'Settled. Each player claims their own share; the contract sends nothing by itself, so one unreachable participant cannot hold up everyone else.',
                        'Расчёт завершён. Каждый игрок забирает свою долю самостоятельно; контракт ничего не отправляет сам, поэтому недоступный участник не задержит остальных.',
                    )}
                </Notice>
            );
        case PoolState.CANCELLED:
            return (
                <Notice>
                    {t(
                        'Cancelled — everyone takes back exactly what they paid in, and the creator takes back the sponsor deposit.',
                        'Пул отменён: каждый возвращает ровно свой взнос, а создатель — спонсорский депозит.',
                    )}
                </Notice>
            );
        default:
            return null;
    }
}

function ClaimExplanation({ pool }: { pool: PoolView }) {
    const { t } = useI18n();
    if (pool.state === PoolState.CANCELLED) {
        return (
            <span className="muted">
                {t('That is your buy-in back, not a share of anything.', 'Это возврат вашего взноса, а не доля банка.')}
            </span>
        );
    }
    if (pool.totalScorePoints === 0) {
        return (
            <span className="muted">
                {t(
                    'Nobody scored, so there is nothing to divide: every player takes their buy-in back.',
                    'Никто не набрал очков, поэтому делить нечего: каждый игрок возвращает свой взнос.',
                )}
            </span>
        );
    }
    return (
        <span className="muted">
            {t(
                'Your points divided by all the points, times the pot — floored to the last unit.',
                'Ваши очки делятся на сумму всех очков и умножаются на банк с округлением вниз до минимальной единицы.',
            )}
        </span>
    );
}

/**
 * The roster, and the score if anybody knows one.
 *
 * The rows are the pool's own registry, always: a table assembled from the oracle's answer would
 * empty itself the moment the oracle did, and this page is the one place where a player looks for
 * money that is already theirs. What the oracle adds is the two things the contract cannot say —
 * which Lichess account a seat belongs to, and what it has scored before the report is published.
 *
 * Which is why the oracle failing is a line of small print here and not an error: everything the
 * contract knows is on screen either way.
 */
function Standings({
    pool,
    you,
    table,
    live,
}: {
    pool: PoolView;
    you: Address | null;
    table: LiveTable;
    /** The request behind the table, for the two things only the request knows. */
    live: Pick<Resource<unknown>, 'initial' | 'error'>;
}) {
    const { language, t } = useI18n();

    const livePhase = LIVE_STANDINGS_PHASES.has(pool.state);
    const columns = {
        points: table.rows.some((row) => row.points !== null),
        games: table.rows.some((row) => row.countedGames !== null),
        share: table.rows.some((row) => row.share !== null),
    };

    return (
        <div className="card">
            <div className="row">
                <h3 style={{ flex: 1, margin: 0 }}>
                    {columns.points ? t('Standings', 'Таблица результатов') : t('Players', 'Игроки')}
                </h3>
                {live.initial ? <Spinner /> : null}
                {table.provisional ? <span className="tag">{t('provisional', 'предварительно')}</span> : null}
            </div>

            {table.provisional ? (
                <p className="hint" style={{ marginTop: 8 }}>
                    {t(
                        'Provisional. The score the pool pays by is the one the oracle publishes to the contract after the tournament ends; this is the same count, run early.',
                        'Предварительно. Пул платит по счёту, который оракул публикует в контракт после окончания турнира; здесь тот же расчёт, сделанный заранее.',
                    )}{' '}
                    {table.computedAt ? (
                        <span className="muted">
                            {t(
                                `Games counted as of ${formatTimestamp(table.computedAt, language)}; the page asks again every minute.`,
                                `Партии учтены на ${formatTimestamp(table.computedAt, language)}; страница обновляет таблицу раз в минуту.`,
                            )}
                        </span>
                    ) : null}
                </p>
            ) : null}

            {pool.seats.length === 0 ? (
                <div className="list-empty">{t('Nobody has joined yet.', 'Пока никто не присоединился.')}</div>
            ) : (
                <table>
                    <thead>
                        <tr>
                            <th>{t('Player', 'Игрок')}</th>
                            <th className="num">{t('Paid in', 'Внесено')}</th>
                            {columns.points ? <th className="num">{t('Points', 'Очки')}</th> : null}
                            {columns.games ? <th className="num">{t('Games counted', 'Партий в зачёт')}</th> : null}
                            {columns.share ? <th className="num">{t('Share', 'Доля')}</th> : null}
                            <th />
                        </tr>
                    </thead>
                    <tbody>
                        {table.rows.map((row) => (
                            <SeatRow
                                key={row.seat.address.toString()}
                                pool={pool}
                                row={row}
                                columns={columns}
                                you={you}
                            />
                        ))}
                    </tbody>
                </table>
            )}

            {livePhase && live.error ? (
                <p className="hint">
                    {t(
                        'The oracle is not answering, so this is the contract on its own: no logins and no running score until it does.',
                        'Оракул не отвечает, поэтому здесь только данные контракта: без логинов и без текущего счёта, пока он не ответит.',
                    )}{' '}
                    <span className="muted">{describeOracleError(live.error, language)}</span>
                </p>
            ) : null}

            {pool.disqualifiedCount > 0 && columns.share ? (
                <p className="hint">
                    {t(
                        "A disqualified player's buy-in stays in the pot and is divided among the rest, which is why the shares above went up rather than the pot going down.",
                        'Взнос дисквалифицированного игрока остаётся в банке и делится между остальными, поэтому их доли растут, а банк не уменьшается.',
                    )}
                </p>
            ) : null}
        </div>
    );
}

function SeatRow({
    pool,
    row,
    columns,
    you,
}: {
    pool: PoolView;
    row: TableRow;
    columns: { points: boolean; games: boolean; share: boolean };
    you: Address | null;
}) {
    const { t } = useI18n();
    const { seat } = row;
    const isYou = !!you && seat.address.equals(you);

    return (
        <tr className={`${isYou ? 'you' : ''} ${seat.disqualified ? 'disqualified' : ''}`.trim()}>
            <td>
                <span className="row" style={{ gap: 8 }}>
                    {row.username ? <span className="mono">{row.username}</span> : null}
                    <AddressChip address={seat.address} label={shortAddress(seat.address.toString(), 6)} />
                    {isYou ? <span className="tag you">{t('you', 'вы')}</span> : null}
                    {pool.creatorAddress.equals(seat.address) ? (
                        <span className="tag">{t('creator', 'создатель')}</span>
                    ) : null}
                </span>
            </td>
            <td className="num">{formatTokens(seat.buyInPaid)}</td>
            {columns.points ? (
                <td className="num points">
                    <Provisional provisional={row.provisional}>
                        {row.points === null ? '—' : formatScorePoints(row.points)}
                    </Provisional>
                </td>
            ) : null}
            {columns.games ? (
                <td className="num">
                    {row.countedGames === null ? '—' : `${row.countedGames} / ${row.gamesSeen ?? 0}`}
                </td>
            ) : null}
            {columns.share ? (
                <td className="num">
                    <Provisional provisional={row.provisional}>
                        {row.share === null ? '—' : formatTokens(row.share)}
                    </Provisional>
                </td>
            ) : null}
            <td>
                {seat.disqualified ? <span className="tag dq">{t('disqualified', 'дисквалифицирован')}</span> : null}
                {seat.claimed ? <span className="tag paid">{t('claimed', 'получено')}</span> : null}
            </td>
        </tr>
    );
}

/**
 * Marks a number that came from the oracle rather than from the contract.
 *
 * Per cell and not per table, because a report arrives in chunks: while it lands, some rows are
 * already what the pool will pay and the rest are still an estimate, and a heading cannot say
 * that about a single row.
 */
function Provisional({ provisional, children }: { provisional: boolean; children: ReactNode }) {
    const { t } = useI18n();
    if (!provisional) return <>{children}</>;
    return (
        <span
            className="provisional"
            title={t(
                'Counted by the oracle, not yet published to the contract',
                'Посчитано оракулом, в контракт ещё не опубликовано',
            )}
        >
            {children}
        </span>
    );
}

function Rules({ pool }: { pool: PoolView }) {
    const { language, t } = useI18n();
    const rules = pool.config.gameRules;

    return (
        <div className="card">
            <h3>{t('Rules', 'Правила')}</h3>
            <div className="grid two">
                <KeyValue
                    items={[
                        [t('Category', 'Категория'), perfTypeName(rules.perfType, language)],
                        [
                            t('Time control', 'Контроль времени'),
                            formatClock(rules.clockInitial, rules.clockIncrement, language),
                        ],
                        [
                            t('Games counted', 'Количество партий'),
                            t(
                                `first ${rules.gameLimit} that pass the filters`,
                                `первые ${rules.gameLimit}, прошедшие фильтры`,
                            ),
                        ],
                        [t('Rating corridor', 'Диапазон рейтинга'), `${rules.minRating} – ${rules.maxRating}`],
                        [
                            t('Allowed drop from the anchor', 'Допустимое падение от ориентира'),
                            t(`${rules.maxRatingDrop} points`, `${rules.maxRatingDrop} очков`),
                        ],
                        [
                            t('Entry', 'Вход'),
                            pool.config.whitelistEnabled
                                ? t('whitelist only', 'только по белому списку')
                                : t('open to anyone eligible', 'открыт всем подходящим игрокам'),
                        ],
                    ]}
                />
                <KeyValue
                    items={[
                        [
                            t('Registration closes', 'Регистрация закрывается'),
                            formatTimestamp(pool.config.registrationDeadline, language),
                        ],
                        [t('Starts', 'Начало'), formatTimestamp(pool.config.startsAt, language)],
                        [t('Ends', 'Окончание'), formatTimestamp(pool.config.endsAt, language)],
                        [
                            t('Quarantine', 'Карантин'),
                            pool.config.quarantinePeriod === 0
                                ? t(
                                      'none — payouts open the moment the score lands',
                                      'нет — выплаты открываются сразу после публикации счёта',
                                  )
                                : t(
                                      `${pool.config.quarantinePeriod} seconds after the score`,
                                      `${pool.config.quarantinePeriod} секунд после публикации счёта`,
                                  ),
                        ],
                        [t('Oracle', 'Оракул'), <AddressChip key="oracle" address={pool.config.oracleAddress} />],
                        [
                            t('Jetton', 'Жетон'),
                            <AddressChip key="jetton" address={pool.config.jettonMasterAddress} />,
                        ],
                    ]}
                />
            </div>
            <p className="hint">
                {t(
                    'Only rated standard games found through the public queue count, played inside the window, at exactly this time control, against someone who is not in this pool, and no more than twice against the same opponent.',
                    'Учитываются только рейтинговые стандартные партии из открытой очереди, сыгранные в заданный период с точным контролем времени против игроков не из этого пула — не больше двух партий с одним соперником.',
                )}
            </p>
        </div>
    );
}

type TranslateText = (english: string, russian: string) => string;

function translatedPhase(phase: string, t: TranslateText): string {
    const phases: Record<string, string> = {
        RUNNING: t('running', 'идёт'),
        CANCELLED: t('cancelled', 'отменён'),
        AWAITING_RESULTS: t('awaiting results', 'ожидает результатов'),
        FINALIZED: t('finalized', 'завершён'),
    };
    return phases[phase] ?? phase.replace('_', ' ').toLowerCase();
}

function translatedDeadline(label: string, t: TranslateText): string {
    const labels: Record<string, string> = {
        Starts: t('Starts', 'Начало'),
        Ends: t('Ends', 'Окончание'),
        'Oracle deadline': t('Oracle deadline', 'Срок ответа оракула'),
        'Payouts unlock': t('Payouts unlock', 'Выплаты откроются'),
    };
    return labels[label] ?? label;
}

function translatedDueReason(reason: string, t: TranslateText): string {
    const reasons: Record<string, string> = {
        'the start time has passed and the pool has enough players': t(
            'the start time has passed and the pool has enough players',
            'время начала наступило и игроков достаточно',
        ),
        'the start time has passed with too few players': t(
            'the start time has passed with too few players',
            'время начала наступило, но игроков недостаточно',
        ),
        'the tournament is over and the score is due': t(
            'the tournament is over and the score is due',
            'турнир завершён и пора опубликовать счёт',
        ),
        'the oracle did not report in time': t(
            'the oracle did not report in time',
            'оракул не опубликовал результат вовремя',
        ),
        'the quarantine has expired': t('the quarantine has expired', 'карантин завершился'),
    };
    return reasons[reason] ?? reason;
}
