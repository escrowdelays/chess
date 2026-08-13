import { useState } from 'react';

import { AmountError, formatAmount, formatTokens, parseAmount } from '../chain/amount';
import { sponsorMessage } from '../chain/messages';
import { jettonWalletOf } from '../chain/reader';
import type { PoolView } from '../chain/pool';
import { useI18n } from '../i18n';
import { clearPendingSponsor, pendingSponsor } from './sponsor-handoff';
import { FaucetButton } from './FaucetButton';
import { Notice, Spinner } from '../ui/primitives';
import { useToasts } from '../ui/toasts';
import { useWallet } from '../wallet';

/**
 * The creator's own money into the pot.
 *
 * It is a plain jetton transfer with a `sponsor` payload rather than part of pool creation,
 * because the pool cannot hold tokens until TEP-89 discovery has told it which jetton wallet is
 * its own. Until that answer arrives the button waits: a deposit sent early is not lost, it is
 * refunded, but a creator watching a pot that stays empty has no way to know that.
 */
export function SponsorPanel({ pool, onSent }: { pool: PoolView; onSent: () => void }) {
    const { t } = useI18n();
    const { address, send } = useWallet();
    const toasts = useToasts();

    const promised = pendingSponsor(pool.address.toString());
    const [amount, setAmount] = useState(() => (promised ? formatAmount(promised) : ''));
    const [error, setError] = useState<string | null>(null);
    const [sending, setSending] = useState(false);

    const ready = pool.poolJettonWallet !== null;

    const submit = async () => {
        if (!address) return;

        let value: bigint;
        try {
            value = parseAmount(amount);
        } catch (failure) {
            setError(
                failure instanceof AmountError
                    ? t(failure.message, 'Введите сумму в формате 25 или 25.5')
                    : t('Invalid amount', 'Некорректная сумма'),
            );
            return;
        }
        if (value <= 0n) {
            setError(t('Nothing to send', 'Нечего отправлять'));
            return;
        }

        setSending(true);
        try {
            const wallet = await jettonWalletOf(pool.config.jettonMasterAddress, address);
            await send([
                sponsorMessage({ creatorJettonWallet: wallet, pool: pool.address, amount: value, creator: address }),
            ]);
            clearPendingSponsor(pool.address.toString());
            toasts.ok(t(`${formatTokens(value)} on its way into the pot`, `${formatTokens(value)} отправлены в банк`));
            setTimeout(onSent, 4000);
        } catch (failure) {
            toasts.error(failure instanceof Error ? failure.message : String(failure));
        } finally {
            setSending(false);
        }
    };

    return (
        <div className="card">
            <h3>{t('Sponsor deposit', 'Спонсорский депозит')}</h3>

            {promised ? (
                <Notice kind="warn">
                    {t('You set a sponsor deposit of', 'При создании пула вы указали спонсорский депозит')}{' '}
                    {formatTokens(promised)}.{' '}
                    {t(
                        'It is a second transfer, and it has not been sent yet.',
                        'Это отдельный перевод, и он ещё не отправлен.',
                    )}
                </Notice>
            ) : null}

            {!ready ? (
                <div className="row" style={{ marginTop: 12 }}>
                    <Spinner />
                    <span className="muted">
                        {t(
                            'The pool is still asking the jetton master which wallet is its own. Deposits sent before that answer arrives are sent straight back, so the button waits.',
                            'Пул ещё запрашивает у мастера жетона адрес собственного кошелька. Депозиты, отправленные раньше ответа, сразу возвращаются, поэтому кнопка пока недоступна.',
                        )}
                    </span>
                </div>
            ) : (
                <>
                    <div className="row" style={{ marginTop: 12 }}>
                        <input
                            style={{ maxWidth: 200 }}
                            inputMode="decimal"
                            placeholder="0"
                            value={amount}
                            onChange={(event) => {
                                setAmount(event.target.value);
                                setError(null);
                            }}
                        />
                        <span className="muted small">tUSDT</span>
                        <button className="btn" onClick={submit} disabled={sending || !amount.trim()}>
                            {sending ? <Spinner /> : null} {t('Add to the pot', 'Добавить в банк')}
                        </button>
                        <FaucetButton jettonMaster={pool.config.jettonMasterAddress} />
                    </div>
                    {error ? <div className="field-error">{error}</div> : null}
                    <p className="hint">
                        {t(
                            'Sponsored money is divided with everything else and comes back to you in full if the pool is cancelled.',
                            'Спонсорские средства делятся вместе с остальным банком и полностью возвращаются вам при отмене пула.',
                        )}{' '}
                        {t('Currently in the pot', 'Сейчас в банке')}: {formatTokens(pool.pot)},{' '}
                        {t('of which yours', 'из них ваши')}: {formatTokens(pool.sponsorDeposited)}.
                    </p>
                </>
            )}
        </div>
    );
}
