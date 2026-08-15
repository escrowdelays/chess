import { formatTokens } from '../chain/amount';
import { seatOf } from '../chain/pool';
import type { PoolView } from '../chain/pool';
import { formatClock, formatDuration, perfTypeName } from '../format';
import {
    journey,
    POOL_REFUSALS,
    timeline,
    type JourneyStep,
    type Moment,
    type MomentName,
    type StepName,
    type StepReason,
} from '../journey';
import { useI18n, type Translate } from '../i18n';
import {
    describeEligibilityRefusal,
    describeOracleError,
    OracleRequestError,
    type Eligibility,
} from '../oracle/api';
import type { LiveTable } from '../oracle/view';
import { Countdown } from '../ui/primitives';
import { useWallet } from '../wallet';
import { useHeldProof } from '../wallet-proof';

/**
 * What this particular reader should do about this particular pool.
 *
 * Everything else on the page describes the pool: the pot, the roster, the rules, the score. This
 * card is the only part that describes the person reading it, and it exists because the two are
 * easy to confuse from the inside — a page can be complete and still leave a newcomer with the
 * question the acceptance criterion for this group names, "and now what?".
 *
 * The decisions are all in `journey.ts`, which is pure and tested; what is left here is wording.
 * That split matters more than usual on this card, because the interesting cases are the ones
 * nobody can reproduce on demand: the oracle down mid-tournament, a report half published, a
 * rating that drifted below the corridor between two visits.
 */
export function JourneyCard({
    pool,
    now,
    verdict,
    verdictError,
    table,
}: {
    pool: PoolView;
    now: number;
    /** `/eligibility` for the connected wallet, when the page had a reason to ask. */
    verdict: Eligibility | null;
    verdictError: unknown;
    /** The same table the standings card draws, so the two cannot show different shares. */
    table: LiveTable;
}) {
    const { t } = useI18n();
    const { address } = useWallet();
    const proof = useHeldProof(address);

    const path = journey({
        pool,
        you: address,
        signed: !!proof,
        verdict,
        verdictError: codeOf(verdictError),
        table,
    });
    const clocks = timeline(pool, now);
    const seat = seatOf(pool, address);

    // An onlooker: no seat, and the pool stopped taking them. There is no path to draw, and six
    // greyed-out lines would read as six things that went wrong rather than as somebody else's
    // tournament.
    if (path.steps.length === 0) {
        return <Onlooker pool={pool} clocks={clocks} now={now} />;
    }

    return (
        <div className="card">
            <div className="row">
                <h3 style={{ flex: 1, margin: 0 }}>{t('Your path through this pool', 'Ваш путь в этом пуле')}</h3>
                {path.next ? (
                    <span className="tag">{nextTag(path.next, t)}</span>
                ) : (
                    <span className="tag paid">{t('done', 'пройден')}</span>
                )}
            </div>

            <ol className="journey">
                {path.steps.map((step) => (
                    <Step key={step.name} step={step} pool={pool} verdictError={verdictError} />
                ))}
            </ol>

            <Clocks pool={pool} clocks={clocks} now={now} />

            {/* Open until there is a seat: the one thing a strong player has to read is the one
                thing they will not go looking for, and finding out afterwards that the pool never
                measured strength is a disappointment told to a whole chat. */}
            <details open={!seat} style={{ marginTop: 16 }}>
                <summary>{t('What you are betting on', 'На что вы ставите')}</summary>
                <p className="hint" style={{ marginTop: 0 }}>
                    {t(
                        'Lichess pairs you with whoever is closest to your own rating, so over a long enough queue almost everybody wins about half of their games — a 2400 and a 1200 alike. A pool measures how you did against the field the queue found for you, not how strong you are, and a stronger player has no edge in it.',
                        'Lichess подбирает соперников по вашему же рейтингу, поэтому на длинной серии почти каждый выигрывает около половины партий — и 2400, и 1200. Пул измеряет не силу, а то, как вы сыграли против соперников, которых нашла очередь, поэтому у сильного игрока здесь нет преимущества.',
                    )}
                </p>
                <p className="hint">
                    {t(
                        `What does move a share is playing: a win is 2 points and a draw is 1, up to this pool's limit of ${pool.config.gameRules.gameLimit} games, so a player who uses the whole limit at an even score finishes above one who won a handful and stopped.`,
                        `На долю влияет другое — сколько вы играли: победа даёт 2 очка, ничья 1, до лимита пула в ${pool.config.gameRules.gameLimit} партий. Поэтому тот, кто отыграл весь лимит с равным счётом, окажется выше того, кто выиграл несколько партий и перестал играть.`,
                    )}{' '}
                    {t(
                        'The rating corridor and the 90-day anchor are there for the opposite reason: to keep somebody from losing rating on purpose and entering a pool of weaker players.',
                        'Диапазон рейтинга и ориентир за 90 дней существуют ради обратного: чтобы нельзя было специально понизить рейтинг и войти в пул к более слабым игрокам.',
                    )}
                </p>
            </details>
        </div>
    );
}

/**
 * The card for somebody this pool is not about.
 *
 * Which of the two sentences applies turns on the wallet, not on the pool: with none connected the
 * likeliest reader is a player coming back for money from a tournament they did play, and telling
 * them they have no seat before they have connected would be a guess dressed up as a fact.
 */
function Onlooker({ pool, clocks, now }: { pool: PoolView; clocks: Moment[]; now: number }) {
    const { t } = useI18n();
    const { connected, connect } = useWallet();

    return (
        <div className="card">
            <h3>{t('This pool and you', 'Пул и вы')}</h3>
            {connected ? (
                <p className="muted" style={{ marginTop: 0 }}>
                    {t(
                        'You are watching this one: entries closed before this wallet took a seat, so there is nothing here for it to do or to claim.',
                        'Вы наблюдаете за этим пулом: регистрация закрылась до того, как этот кошелёк занял место, поэтому здесь нечего делать и нечего получать.',
                    )}{' '}
                    {t(
                        'The table below is public, and the pools still taking entries are on the home page.',
                        'Таблица ниже открыта для всех, а пулы, которые ещё принимают участников, — на главной странице.',
                    )}
                </p>
            ) : (
                <div className="row" style={{ marginTop: 0 }}>
                    <span className="muted" style={{ flex: 1 }}>
                        {t(
                            'Entries for this pool are closed, so there is nothing to join. Connect the wallet you played from to find your row in the table and whatever it is owed.',
                            'Регистрация в этот пул закрыта, входить уже некуда. Подключите кошелёк, с которого играли, чтобы увидеть свою строку в таблице и причитающуюся сумму.',
                        )}
                    </span>
                    <button className="btn small" onClick={connect}>
                        {t('Connect', 'Подключить')}
                    </button>
                </div>
            )}
            <Clocks pool={pool} clocks={clocks} now={now} />
        </div>
    );
}

/** One line of the checklist: a mark, what it is about, and where that stands. */
function Step({ step, pool, verdictError }: { step: JourneyStep; pool: PoolView; verdictError: unknown }) {
    const { t } = useI18n();

    return (
        <li className={`journey-step ${step.status}`}>
            <span className="mark" aria-hidden="true">
                {marks[step.status]}
            </span>
            <span className="what">{stepLabel(step.name, t)}</span>
            <span className="said">
                <StepText step={step} pool={pool} verdictError={verdictError} />
            </span>
        </li>
    );
}

const marks: Record<JourneyStep['status'], string> = {
    done: '✓',
    now: '→',
    waiting: '·',
    blocked: '×',
    unknown: '?',
};

function stepLabel(name: StepName, t: Translate): string {
    const labels: Record<StepName, string> = {
        wallet: t('Wallet', 'Кошелёк'),
        account: t('Lichess account', 'Аккаунт Lichess'),
        rating: t('Rating', 'Рейтинг'),
        seat: t('Buy-in', 'Взнос'),
        games: t('Games', 'Партии'),
        payout: t('Your share', 'Ваша доля'),
    };
    return labels[name];
}

/** The heading's own summary of the card: which line the reader should drop to. */
function nextTag(next: JourneyStep, t: Translate): string {
    if (next.status === 'now') return t(`your move: ${stepLabel(next.name, t).toLowerCase()}`, `ваш ход: ${stepLabel(next.name, t).toLowerCase()}`);
    if (next.status === 'blocked') return t('blocked', 'заблокировано');
    if (next.status === 'unknown') return t('cannot tell', 'нет данных');
    return t('waiting', 'ожидание');
}

function StepText({ step, pool, verdictError }: { step: JourneyStep; pool: PoolView; verdictError: unknown }) {
    switch (step.name) {
        case 'wallet':
            return <WalletText step={step} />;
        case 'account':
            return <AccountText step={step} verdictError={verdictError} />;
        case 'rating':
            return <RatingText step={step} pool={pool} verdictError={verdictError} />;
        case 'seat':
            return <SeatText step={step} pool={pool} verdictError={verdictError} />;
        case 'games':
            return <GamesText step={step} pool={pool} />;
        case 'payout':
            return <PayoutText step={step} />;
    }
}

function WalletText({ step }: { step: JourneyStep }) {
    const { t } = useI18n();
    const { connect } = useWallet();

    if (step.status === 'done') return <>{t('Connected.', 'Подключён.')}</>;

    return (
        <span className="row" style={{ gap: 8 }}>
            <span>
                {t(
                    'Everything below hangs on this: the buy-in leaves this wallet and the share comes back to it.',
                    'От него зависит всё остальное: взнос уходит с этого кошелька, и доля возвращается на него.',
                )}
            </span>
            <button className="btn small" onClick={connect}>
                {t('Connect', 'Подключить')}
            </button>
        </span>
    );
}

function AccountText({ step, verdictError }: { step: JourneyStep; verdictError: unknown }) {
    const { language, t } = useI18n();
    const { username } = step.facts;

    if (step.status === 'done') {
        if (username) {
            return (
                <>
                    {t('Playing as', 'Играете как')}{' '}
                    <a href={`https://lichess.org/@/${username}`} target="_blank" rel="noreferrer">
                        {username}
                    </a>
                    .
                </>
            );
        }
        return (
            <>
                {t('Bound.', 'Привязан.')}{' '}
                <span className="muted">
                    {t(
                        'Your seat is the proof: the pool only accepts a buy-in that carries a permit naming an account.',
                        'Доказательство — ваше место: пул принимает взнос только с разрешением, в котором назван аккаунт.',
                    )}
                </span>
            </>
        );
    }

    if (step.status === 'now') {
        return (
            <>
                {t(
                    'Log in to Lichess once, in the card below.',
                    'Один раз войдите через Lichess — в карточке ниже.',
                )}{' '}
                <span className="muted">
                    {t(
                        'The oracle reads your username and revokes the token immediately; it never plays for you and cannot.',
                        'Оракул читает имя пользователя и сразу отзывает токен; играть за вас он не может.',
                    )}
                </span>
            </>
        );
    }

    if (step.reason === 'NOT_SIGNED') {
        return (
            <>
                {t(
                    'This session was restored, not signed.',
                    'Эта сессия восстановлена, а не подписана.',
                )}{' '}
                <span className="muted">
                    {t(
                        'A wallet can only sign for its address while it connects, so binding an account needs a reconnect — the button is in the card below.',
                        'Кошелёк подписывает свой адрес только в момент подключения, поэтому для привязки нужно переподключить его — кнопка в карточке ниже.',
                    )}
                </span>
            </>
        );
    }

    if (step.status === 'blocked') {
        return <>{describeEligibilityRefusal(step.reason ?? undefined, step.facts.message, language)}</>;
    }

    if (step.reason === 'NOT_CHECKED') {
        return (
            <>
                {t(
                    'Not checked: the oracle refused at the buy-in line below before it looked at your account.',
                    'Не проверялся: оракул отказал на строке взноса ниже и до аккаунта не дошёл.',
                )}
            </>
        );
    }

    if (step.status === 'unknown') return <Silence reason={step.reason} error={verdictError} />;

    return <>{t('After the wallet.', 'После кошелька.')}</>;
}

function RatingText({ step, pool, verdictError }: { step: JourneyStep; pool: PoolView; verdictError: unknown }) {
    const { language, t } = useI18n();
    const rules = pool.config.gameRules;
    const { rating, anchor } = step.facts;

    const corridor = (
        <span className="muted">
            {t(
                `This pool takes ${rules.minRating}–${rules.maxRating}, and no more than ${rules.maxRatingDrop} below the anchor.`,
                `Пул принимает ${rules.minRating}–${rules.maxRating} и падение не больше ${rules.maxRatingDrop} от ориентира.`,
            )}
        </span>
    );

    const yours =
        rating === undefined ? null : (
            <span className="mono">
                {rating} {perfTypeName(rules.perfType, language)}
                {anchor !== undefined && anchor !== null
                    ? t(`, anchor ${anchor}`, `, ориентир ${anchor}`)
                    : t(', no 90-day history', ', истории за 90 дней нет')}
            </span>
        );

    if (step.reason === 'SEAT_PROVES_IT') {
        return (
            <>
                {t('Checked when you entered.', 'Проверен при входе.')}{' '}
                <span className="muted">
                    {t(
                        'And not checked again: the corridor is the door, not a rule that can be broken later, so drifting out of it now costs you nothing.',
                        'И больше не проверяется: диапазон — это условие входа, а не правило, которое можно нарушить позже, поэтому изменение рейтинга сейчас ни на что не влияет.',
                    )}
                </span>
            </>
        );
    }

    if (step.status === 'done') {
        return (
            <>
                {yours ?? t('Inside the corridor.', 'В допустимом диапазоне.')}
                {yours ? '. ' : ' '}
                {corridor}
            </>
        );
    }

    if (step.status === 'blocked') {
        return (
            <>
                {describeEligibilityRefusal(step.reason ?? undefined, step.facts.message, language)}
                {yours ? <> {yours}.</> : null}
            </>
        );
    }

    if (step.reason === 'NOT_CHECKED') {
        return (
            <>
                {t(
                    'Not checked: the pool turned this wallet away before the rating mattered.',
                    'Не проверялся: пул отказал этому кошельку раньше, чем дело дошло до рейтинга.',
                )}{' '}
                {corridor}
            </>
        );
    }

    if (step.status === 'unknown') {
        return (
            <>
                <Silence reason={step.reason} error={verdictError} /> {corridor}
            </>
        );
    }

    return (
        <>
            {t('After the account.', 'После аккаунта.')} {corridor}
        </>
    );
}

function SeatText({ step, pool, verdictError }: { step: JourneyStep; pool: PoolView; verdictError: unknown }) {
    const { language, t } = useI18n();
    const amount = step.facts.amount === undefined ? '' : formatTokens(step.facts.amount);
    const seats = t(
        `${pool.participantCount} of ${pool.config.maxParticipants} seats taken.`,
        `Занято мест: ${pool.participantCount} из ${pool.config.maxParticipants}.`,
    );

    if (step.status === 'done') {
        if (step.reason === 'ALREADY_JOINED') {
            return (
                <>
                    {t('Paid.', 'Внесён.')}{' '}
                    <span className="muted">
                        {t(
                            'The oracle already counts you in; this page is a few seconds behind the chain and will show your seat on the next read.',
                            'Оракул уже считает вас участником; страница отстаёт от цепочки на несколько секунд и покажет место при следующем чтении.',
                        )}
                    </span>
                </>
            );
        }
        return (
            <>
                <span className="mono">{amount}</span>{' '}
                {t('of yours is in the pot.', 'из банка — ваш взнос.')}
            </>
        );
    }

    if (step.status === 'now') {
        return (
            <>
                <span className="mono">{amount}</span>,{' '}
                {t(
                    'in one signature: a jetton transfer carrying the permit the oracle signs for it. It goes to the pool contract, not to a person.',
                    'одной подписью: перевод жетонов с разрешением, которое подписывает оракул. Взнос уходит на контракт пула, а не человеку.',
                )}{' '}
                <span className="muted">{seats}</span>
            </>
        );
    }

    // Two different blocked lines: the pool said no, or nobody said anything. The second is the
    // one worth spelling out, because a permit is the only way in and the oracle is its only
    // source — so an unreachable oracle closes the pool to everybody, not to this browser.
    if (step.status === 'blocked') {
        if (step.reason && POOL_REFUSALS.has(step.reason)) {
            return (
                <>
                    {describeEligibilityRefusal(step.reason, step.facts.message, language)}{' '}
                    <span className="muted">{seats}</span>
                </>
            );
        }
        return (
            <>
                {t(
                    'Entering needs a permit signed by this pool’s oracle, and it is not answering — so nobody can enter right now, from any browser.',
                    'Для входа нужно разрешение, подписанное оракулом этого пула, а он не отвечает — значит войти сейчас нельзя ни из одного браузера.',
                )}{' '}
                <span className="muted">
                    <Silence reason={step.reason} error={verdictError} />
                </span>
            </>
        );
    }

    return (
        <>
            <span className="mono">{amount}</span>{' '}
            {t('once the lines above are done.', '— когда будут пройдены строки выше.')}{' '}
            <span className="muted">{seats}</span>
        </>
    );
}

function GamesText({ step, pool }: { step: JourneyStep; pool: PoolView }) {
    const { language, t } = useI18n();
    const rules = pool.config.gameRules;
    const { countedGames, gamesSeen, gameLimit } = step.facts;

    const what = `${perfTypeName(rules.perfType, language)} ${formatClock(rules.clockInitial, rules.clockIncrement, language)}`;
    const counted =
        countedGames === undefined ? null : (
            <span className="mono">
                {t(`${countedGames} of ${gameLimit} counted`, `в зачёте ${countedGames} из ${gameLimit}`)}
                {gamesSeen !== undefined
                    ? t(`, ${gamesSeen} looked at`, `, просмотрено ${gamesSeen}`)
                    : null}
            </span>
        );

    if (step.reason === 'NOT_STARTED') {
        return (
            <>
                {t(
                    `Up to ${gameLimit} count, from the public queue at ${what}.`,
                    `В зачёт идут до ${gameLimit} партий из открытой очереди, ${what}.`,
                )}{' '}
                <span className="muted">
                    {t(
                        'Nothing played before the start counts, so there is nothing to do yet.',
                        'Партии до старта не учитываются, поэтому сейчас делать нечего.',
                    )}
                </span>
            </>
        );
    }

    if (step.reason === 'PLAYING') {
        return (
            <>
                {counted}.{' '}
                <span className="muted">
                    {t(
                        `Play ${what} from the public queue whenever you like — there is nothing to submit, the oracle finds them.`,
                        `Играйте ${what} из открытой очереди в удобное время — отправлять ничего не нужно, оракул сам найдёт партии.`,
                    )}
                </span>
            </>
        );
    }

    if (step.reason === 'ORACLE_SILENT') {
        return (
            <>
                {t(`Up to ${gameLimit} count at ${what}.`, `В зачёт идут до ${gameLimit} партий, ${what}.`)}{' '}
                <span className="muted">
                    {t(
                        'The count is the oracle’s and it is not answering. Your games still count: they are read from your public history afterwards, not reported as you play.',
                        'Счёт ведёт оракул, и он не отвечает. Партии при этом учитываются: их читают из вашей открытой истории потом, а не в момент игры.',
                    )}
                </span>
            </>
        );
    }

    if (step.reason === 'COUNTING') {
        return (
            <>
                {t('The oracle is walking your games now.', 'Оракул сейчас разбирает ваши партии.')}{' '}
                {counted ? <span className="muted">{counted} {t('on its last pass.', 'на последнем проходе.')}</span> : null}
            </>
        );
    }

    if (step.reason === 'CANCELLED') {
        return (
            <>
                {t(
                    'Nothing was counted: the pool was cancelled before a score could be published.',
                    'Ничего не учтено: пул отменён до публикации счёта.',
                )}
            </>
        );
    }

    return (
        <>
            {counted ?? t('Counted.', 'Учтены.')}
            {counted ? '. ' : ' '}
            <span className="muted">
                {t('The score on the chain is the one the pool pays by.', 'Пул платит по счёту, который лежит в цепочке.')}
            </span>
        </>
    );
}

function PayoutText({ step }: { step: JourneyStep }) {
    const { t } = useI18n();
    const amount = step.facts.amount === undefined ? null : <span className="mono">{formatTokens(step.facts.amount)}</span>;
    const formula = t(
        'Your points divided by all the points, times the pot.',
        'Ваши очки делятся на сумму всех очков и умножаются на банк.',
    );

    switch (step.reason) {
        case 'NOT_STARTED':
            return (
                <>
                    {formula}{' '}
                    <span className="muted">
                        {t('Nobody has any points yet.', 'Очков пока нет ни у кого.')}
                    </span>
                </>
            );
        case 'PLAYING':
            return amount ? (
                <>
                    {t('On the games counted so far:', 'По учтённым партиям:')} {amount}.{' '}
                    <span className="muted">
                        {t(
                            'It moves with every result — yours and everybody else’s.',
                            'Число меняется с каждым результатом — вашим и чужим.',
                        )}
                    </span>
                </>
            ) : (
                <>
                    {formula}{' '}
                    <span className="muted">
                        {t(
                            'A number appears here with the first point anybody in the pool scores.',
                            'Число появится здесь с первым очком, набранным в пуле.',
                        )}
                    </span>
                </>
            );
        case 'COUNTING':
            return (
                <>
                    {amount ? (
                        <>
                            {amount} {t('on the count so far.', 'по текущему подсчёту.')}{' '}
                        </>
                    ) : (
                        <>{t('Waiting for the score.', 'Ожидает публикации счёта.')} </>
                    )}
                    <span className="muted">
                        {t(
                            'The report the oracle publishes to the contract is what the pool pays by, and it replaces every number counted here.',
                            'Пул платит по отчёту, который оракул публикует в контракт; он заменяет все посчитанные здесь числа.',
                        )}
                    </span>
                </>
            );
        case 'LOCKED':
            return (
                <>
                    {amount ? (
                        <>
                            {amount}, {t('locked until the quarantine ends.', 'заблокировано до конца карантина.')}{' '}
                        </>
                    ) : (
                        <>{t('Locked until the quarantine ends.', 'Заблокировано до конца карантина.')} </>
                    )}
                    <span className="muted">
                        {t(
                            'Every disqualification inside that window raises it, because a disqualified buy-in stays in the pot.',
                            'Каждая дисквалификация в этот период увеличивает долю: взнос дисквалифицированного остаётся в банке.',
                        )}
                    </span>
                </>
            );
        case 'CLAIMABLE':
            return (
                <>
                    {amount} {t('is waiting for you.', 'ожидает получения.')}{' '}
                    <span className="muted">
                        {t(
                            'The button is in “Your money” just below; the contract sends nothing by itself, so one unreachable player cannot hold up the rest.',
                            'Кнопка — в блоке «Ваши средства» ниже; контракт не отправляет ничего сам, поэтому недоступный участник не задерживает остальных.',
                        )}
                    </span>
                </>
            );
        case 'CLAIMED':
            return (
                <>
                    {t('Paid out.', 'Выплачено.')}{' '}
                    <span className="muted">
                        {t(
                            'A share is paid once, and the flag that says so cannot be unset.',
                            'Доля выплачивается один раз, и этот флаг нельзя отменить.',
                        )}
                    </span>
                </>
            );
        case 'DISQUALIFIED':
            return (
                <>
                    {t(
                        'Nothing: this seat was disqualified, so its buy-in stayed in the pot and went to the players who were not.',
                        'Ничего: место дисквалифицировано, его взнос остался в банке и достался остальным игрокам.',
                    )}
                </>
            );
        case 'NO_POINTS':
            return (
                <>
                    {t(
                        'Nothing: no points from this seat while others scored, so its buy-in has already been divided among them.',
                        'Ничего: с этого места нет очков, а другие их набрали, поэтому взнос уже разделён между ними.',
                    )}
                </>
            );
        default:
            return <>{formula}</>;
    }
}

/** The oracle said nothing, and the line above is honest about which oracle and why. */
function Silence({ reason, error }: { reason: StepReason | null; error: unknown }) {
    const { language, t } = useI18n();

    if (reason === 'WRONG_ORACLE') {
        return (
            <>
                {t(
                    'This pool was created with a different oracle, so the one this app talks to cannot answer for it.',
                    'Пул создан с другим оракулом, поэтому тот, с которым работает приложение, не может отвечать за него.',
                )}
            </>
        );
    }
    if (error) return <>{describeOracleError(error, language)}</>;
    return <>{t('The oracle has not answered.', 'Оракул не ответил.')}</>;
}

/**
 * Every moment this pool still has ahead of it, as countdowns rather than as dates.
 *
 * The rules card lists the same instants as timestamps, which is what a reader checks against a
 * calendar; this row is what they check against their evening.
 */
function Clocks({ pool, clocks, now }: { pool: PoolView; clocks: Moment[]; now: number }) {
    const { language, t } = useI18n();
    if (clocks.length === 0) return null;

    // The quarantine has no timestamp until the score lands, because it is counted from the moment
    // the report arrives — so while the row has no unlock in it, a duration is what there is to
    // say, and saying it beats leaving the last wait of the whole path off the row.
    const quarantineAhead =
        pool.config.quarantinePeriod > 0 && !clocks.some((moment) => moment.name === 'payouts');

    return (
        <div className="timeline">
            {clocks.map((moment) => (
                <span
                    key={moment.name}
                    className={`moment${moment.passed ? ' passed' : ''}${moment.next ? ' next' : ''}`}
                >
                    <span className="label">{momentLabel(moment.name, moment.passed, t)}</span>
                    <Countdown target={moment.at} now={now} />
                </span>
            ))}
            {quarantineAhead ? (
                <span className="moment">
                    <span className="label">{t('then a quarantine of', 'затем карантин')}</span>
                    <span className="countdown">{formatDuration(pool.config.quarantinePeriod, language)}</span>
                </span>
            ) : null}
        </div>
    );
}

/**
 * A countdown that has run out reads as elapsed — "5m ago" — so the label has to agree with it in
 * tense. A pool nobody has nudged sits an hour past its own `endsAt` still calling itself running,
 * which makes "ends in 1h ago" a line the app would print by itself.
 */
function momentLabel(name: MomentName, passed: boolean, t: Translate): string {
    const labels: Record<MomentName, [string, string]> = {
        registration: [t('entries close in', 'до конца регистрации'), t('entries closed', 'регистрация закрыта')],
        start: [t('starts in', 'старт через'), t('started', 'начался')],
        end: [t('ends in', 'до конца турнира'), t('ended', 'закончился')],
        oracle: [t('oracle is due in', 'у оракула ещё'), t('oracle was due', 'оракул должен был ответить')],
        payouts: [t('payouts unlock in', 'выплаты через'), t('payouts unlocked', 'выплаты открыты')],
    };
    return labels[name][passed ? 1 : 0];
}

/** Which of the oracle's codes a failed request carried, if the failure named one at all. */
function codeOf(error: unknown): string | null {
    if (!error) return null;
    return error instanceof OracleRequestError ? error.code : 'ORACLE_SILENT';
}
