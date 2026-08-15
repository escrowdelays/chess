import { useCallback, useState } from 'react';

import { formatTokens } from '../chain/amount';
import { joinMessage } from '../chain/messages';
import { jettonBalanceOf, jettonWalletOf } from '../chain/reader';
import { seatOf } from '../chain/pool';
import type { PoolView } from '../chain/pool';
import { useResource, type Resource } from '../hooks';
import { useI18n } from '../i18n';
import {
    describeEligibilityRefusal,
    describeOracleError,
    OracleRequestError,
    requestPermit,
    type Eligibility,
} from '../oracle/api';
import { Notice, Spinner } from '../ui/primitives';
import { useToasts } from '../ui/toasts';
import { useWallet } from '../wallet';
import { FaucetButton } from './FaucetButton';
import { LichessAccountCard } from './LichessAccountCard';

/**
 * Entering a pool, in the order the protocol requires it.
 *
 * The buy-in is an ordinary jetton transfer; what makes it an entry is the permit in its
 * forward payload, which the oracle signs only after it has read the pool's own rules off the
 * chain and checked this account's rating against them. So the sequence is: ask whether the
 * answer would be yes, ask for the signature, then send the tokens.
 *
 * Asking first is not decoration. A buy-in the contract rejects is refunded rather than kept,
 * which is correct but costs the player two transfers and a confusing wait; a refusal here
 * costs nothing and says exactly which rule was missed.
 *
 * The verdict itself arrives as a prop: the checklist above this panel is drawn from the same
 * answer, and this is the panel that acts on it rather than the one that owns it.
 */
export function JoinPanel({
    pool,
    verdict,
    onJoined,
}: {
    pool: PoolView;
    verdict: Resource<Eligibility>;
    onJoined: () => void;
}) {
    const { language, t } = useI18n();
    const { address, connected, send } = useWallet();
    const toasts = useToasts();
    const [joining, setJoining] = useState(false);

    const seat = seatOf(pool, address);

    const balanceLoad = useCallback(
        async () => jettonBalanceOf(await jettonWalletOf(pool.config.jettonMasterAddress, address!)),
        [pool.config.jettonMasterAddress, address],
    );
    const balance = useResource(address ? balanceLoad : null, [
        pool.config.jettonMasterAddress.toString(),
        address?.toString(),
    ]);

    if (seat) {
        return (
            <Notice kind="ok">
                {t('You are in this pool.', 'Вы участвуете в этом пуле.')} {t('Your buy-in of', 'Ваш взнос')}{' '}
                {formatTokens(seat.buyInPaid)}{' '}
                {t(
                    'is in the pot; play your games whenever you like once it starts.',
                    'находится в банке; после старта играйте в удобное время.',
                )}
            </Notice>
        );
    }

    // Nothing here works without a wallet, and the checklist above already says so on its first
    // line, with the button. A second card offering a second Connect would only raise the question
    // of whether the two do the same thing.
    if (!connected) return null;

    const notLinked = verdict.data && !verdict.data.allowed && verdict.data.reason === 'NOT_LINKED';
    const shortOfTokens = balance.data !== null && balance.data < pool.config.buyIn;

    const join = async () => {
        if (!address) return;
        setJoining(true);
        try {
            const permit = await requestPermit(pool.address, address);
            const wallet = await jettonWalletOf(pool.config.jettonMasterAddress, address);

            await send([
                joinMessage({
                    playerJettonWallet: wallet,
                    pool: pool.address,
                    buyIn: pool.config.buyIn,
                    player: address,
                    permitPayload: permit.payload,
                }),
            ]);

            toasts.ok(
                t(
                    `Buy-in sent as ${permit.username}. The pool counts you in as soon as it lands.`,
                    `Взнос отправлен от имени ${permit.username}. Пул добавит вас, как только перевод будет доставлен.`,
                ),
            );
            setTimeout(onJoined, 4000);
        } catch (error) {
            if (error instanceof OracleRequestError) {
                toasts.error(describeOracleError(error, language));
            } else {
                toasts.error(error instanceof Error ? error.message : String(error));
            }
        } finally {
            setJoining(false);
        }
    };

    return (
        <div className="card">
            <h3>{t('Join this pool', 'Войти в пул')}</h3>

            {verdict.initial ? (
                <div className="row">
                    <Spinner />{' '}
                    <span className="muted">
                        {t('Checking your rating against this pool…', 'Проверяем ваш рейтинг по правилам пула…')}
                    </span>
                </div>
            ) : verdict.error ? (
                <Notice kind="error">{describeOracleError(verdict.error, language)}</Notice>
            ) : verdict.data ? (
                <div className="stack">
                    {/* The account and the rating behind this verdict are lines in the checklist
                        above, with the pool's own corridor next to them; repeating them here would
                        be the same two facts in a weaker form. */}
                    {verdict.data.allowed ? (
                        <Notice kind="ok">
                            {t('You may enter.', 'Вы можете войти.')} {t('The buy-in is', 'Взнос')}{' '}
                            {formatTokens(pool.config.buyIn)}{' '}
                            {t(
                                'and it goes into the pot, not to anyone.',
                                'поступает в общий банк, а не конкретному получателю.',
                            )}
                        </Notice>
                    ) : (
                        <Notice kind="warn">
                            {describeEligibilityRefusal(verdict.data.reason, verdict.data.message, language)}
                        </Notice>
                    )}

                    {shortOfTokens ? (
                        <Notice kind="warn">
                            <div className="row">
                                <span style={{ flex: 1 }}>
                                    {t('This wallet holds', 'На кошельке')}{' '}
                                    {formatTokens(balance.data ?? 0n)}, {t('and the buy-in is', 'а взнос составляет')}{' '}
                                    {formatTokens(pool.config.buyIn)}.{' '}
                                    {t(
                                        'tUSDT is a testnet token with no value — take some from the faucet.',
                                        'tUSDT — тестовый жетон без ценности; получите его из крана.',
                                    )}
                                </span>
                                <FaucetButton
                                    jettonMaster={pool.config.jettonMasterAddress}
                                    onMinted={balance.reload}
                                />
                            </div>
                        </Notice>
                    ) : null}

                    <div className="row">
                        <button
                            className="btn primary"
                            onClick={join}
                            disabled={!verdict.data.allowed || joining || shortOfTokens}
                        >
                            {joining ? <Spinner /> : null}{' '}
                            {t(
                                `Join for ${formatTokens(pool.config.buyIn)}`,
                                `Войти за ${formatTokens(pool.config.buyIn)}`,
                            )}
                        </button>
                        <button className="btn small" onClick={verdict.reload} disabled={verdict.loading}>
                            {t('Check again', 'Проверить снова')}
                        </button>
                    </div>

                    <p className="hint" style={{ marginTop: 0 }}>
                        {t(
                            'One signature: a jetton transfer carrying the permit the oracle just signed. The permit names this pool, this wallet and your account, and expires when registration closes.',
                            'Одна подпись: перевод жетонов с разрешением, подписанным оракулом. Разрешение привязано к этому пулу, кошельку и аккаунту и истекает при закрытии регистрации.',
                        )}
                    </p>
                </div>
            ) : null}

            {notLinked ? <LichessAccountCard /> : null}
        </div>
    );
}
