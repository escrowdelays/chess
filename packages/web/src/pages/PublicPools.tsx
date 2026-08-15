import { useState } from 'react';

import { formatTokens } from '../chain/amount';
import { formatClock, formatTimestamp, perfTypeName, pluralize, shortAddress } from '../format';
import { useNow, useResource } from '../hooks';
import { useI18n, type Translate } from '../i18n';
import { describeOracleError, pools as fetchPools } from '../oracle/api';
import { listedPools, type ListedPoolView } from '../oracle/view';
import { hrefFor } from '../router';
import { Countdown, Notice, Spinner, StateBadge } from '../ui/primitives';

/**
 * Every pool the oracle knows about, for a reader who was not sent a link.
 *
 * There is no registry of pools on chain — a pool is a contract at an address, and the factory
 * keeps a counter rather than a list — so this list is the oracle's: a pool enters it when the
 * oracle admits the first player to it, which is also when the oracle takes on the duty to score
 * it. That makes the list a convenience and never an authority, and the whole card is allowed to
 * fail: pools are reachable by address with the oracle switched off, and the page around this one
 * reads the chain directly.
 */

/** The oracle rebuilds the list about once a minute, so asking faster returns the same answer. */
const POLL_MS = 60_000;

export function PublicPools() {
    const { language, t } = useI18n();
    const now = useNow();
    const [openOnly, setOpenOnly] = useState(false);

    const listing = useResource(fetchPools, [], { intervalMs: POLL_MS });
    const rows = listedPools(listing.data, { openOnly });
    const unreachable = listing.data?.unreachable.length ?? 0;

    return (
        <div style={{ marginTop: 12 }}>
            <div className="row">
                <p className="hint" style={{ flex: 1, margin: 0 }}>
                    {t(
                        'Kept by the oracle: a pool appears here once it has let its first player in, and stays after it settles, because a tournament that vanishes when it pays out is a history nobody can look at.',
                        'Список ведёт оракул: пул появляется в нём, когда оракул впустил первого участника, и остаётся после расчёта — турнир, исчезающий в момент выплаты, невозможно потом никому показать.',
                    )}
                </p>
                <div className="tabs" aria-label={t('Which pools to show', 'Какие пулы показывать')}>
                    <button className={openOnly ? '' : 'active'} onClick={() => setOpenOnly(false)}>
                        {t('All', 'Все')}
                    </button>
                    <button className={openOnly ? 'active' : ''} onClick={() => setOpenOnly(true)}>
                        {t('Joinable', 'Открытые')}
                    </button>
                </div>
            </div>

            {listing.initial ? (
                <div className="row">
                    <Spinner /> <span className="muted">{t('Reading the list…', 'Загрузка списка…')}</span>
                </div>
            ) : null}

            {/* A failed refresh keeps the last list on screen: it is a minute old at worst, and an
                answer that was true a minute ago beats an empty card. */}
            {listing.data
                ? rows.length === 0
                    ? (
                          <div className="list-empty">
                              {openOnly
                                  ? t(
                                        'No pool is taking entries right now.',
                                        'Сейчас ни один пул не принимает участников.',
                                    )
                                  : t('The oracle knows no pools yet.', 'Оракул пока не знает ни одного пула.')}
                          </div>
                      )
                    : rows.map((entry) => <PoolRow key={entry.address} entry={entry} now={now} />)
                : null}

            {listing.error && !listing.data ? (
                <Notice kind="warn">
                    {t(
                        'The oracle is not answering, so there is no list. Every pool is still reachable by its address, and the pools this browser has seen are on the other tab.',
                        'Оракул не отвечает, поэтому списка нет. Любой пул по-прежнему открывается по адресу, а пулы, которые видел этот браузер, — на соседней вкладке.',
                    )}{' '}
                    <span className="muted">{describeOracleError(listing.error, language)}</span>
                </Notice>
            ) : null}

            {listing.data ? (
                <p className="hint" style={{ marginBottom: 0 }}>
                    {t(
                        `Chain read at ${formatTimestamp(listing.data.computedAt, language)}; the seats and the pot on a pool's own page are read live.`,
                        `Цепочка прочитана в ${formatTimestamp(listing.data.computedAt, language)}; места и банк на странице самого пула читаются напрямую.`,
                    )}{' '}
                    {unreachable > 0
                        ? t(
                              `Could not read ${pluralize(unreachable, 'known pool')} on that pass, so the list is short by that many.`,
                              `Не удалось прочитать пулов: ${unreachable} — в списке их нет.`,
                          )
                        : null}{' '}
                    {listing.error ? (
                        <span className="muted">
                            {t('The last refresh failed:', 'Последнее обновление не удалось:')}{' '}
                            {describeOracleError(listing.error, language)}
                        </span>
                    ) : null}
                </p>
            ) : null}
        </div>
    );
}

function PoolRow({ entry, now }: { entry: ListedPoolView; now: number }) {
    const { language, t } = useI18n();
    const moment = nextMoment(entry);

    return (
        <div className="pool-row">
            <a className="mono" href={hrefFor({ name: 'pool', address: entry.address })}>
                {shortAddress(entry.address, 8)}
            </a>
            <span className="muted small" style={{ flex: 1 }}>
                {t(
                    `${entry.participantCount} of ${entry.maxParticipants} seats`,
                    `мест ${entry.participantCount} из ${entry.maxParticipants}`,
                )}{' '}
                · {t('pot', 'банк')} {entry.pot === null ? '—' : formatTokens(entry.pot)} ·{' '}
                {t('buy-in', 'взнос')} {entry.buyIn === null ? '—' : formatTokens(entry.buyIn)} ·{' '}
                {perfTypeName(entry.gameRules.perfType, language)}{' '}
                {formatClock(entry.gameRules.clockInitial, entry.gameRules.clockIncrement, language)}
            </span>
            {moment ? (
                <span className="muted small">
                    {momentLabel(moment.label, moment.at > now, t)} <Countdown target={moment.at} now={now} />
                </span>
            ) : null}
            <StateBadge phase={entry.phase} />
            {entry.whitelistEnabled ? <span className="tag">{t('whitelist', 'белый список')}</span> : null}
        </div>
    );
}

/**
 * The one clock worth showing in a list.
 *
 * Registration counts down to the start rather than to its own deadline: they are usually the same
 * moment, and the one a reader is deciding about is when the games begin. Nothing is shown for a
 * pool waiting on the oracle — the deadline it is really waiting for is `oracleDeadline`, which is
 * not in the list, and a countdown to a time that is not the one that matters is worse than none.
 */
function nextMoment(entry: ListedPoolView): { label: 'starts' | 'ends'; at: number } | null {
    if (entry.phase === 'REGISTRATION') return { label: 'starts', at: entry.startsAt };
    if (entry.phase === 'RUNNING') return { label: 'ends', at: entry.endsAt };
    return null;
}

/**
 * A countdown that has run out reads as elapsed, so the wording has to agree with it: a pool
 * nobody has nudged still says `running` an hour after `endsAt`, and "ends in 1h ago" is how a
 * reader learns not to trust the line.
 */
function momentLabel(label: 'starts' | 'ends', ahead: boolean, t: Translate): string {
    if (label === 'starts') return ahead ? t('starts in', 'старт через') : t('started', 'начался');
    return ahead ? t('ends in', 'до конца') : t('ended', 'закончился');
}
