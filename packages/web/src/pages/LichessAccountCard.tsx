import { useCallback, useState } from 'react';

import { useResource } from '../hooks';
import { useI18n } from '../i18n';
import { describeOracleError, linkOf, startLink } from '../oracle/api';
import { rememberReturnPath } from '../oauth-return';
import { useToasts } from '../ui/toasts';
import { useWallet } from '../wallet';
import { forgetHeldProof, useHeldProof } from '../wallet-proof';
import { Notice, Spinner } from '../ui/primitives';

/**
 * The Lichess side of an entry: which account this wallet plays as.
 *
 * Both halves are proved: OAuth proves the Lichess account, and the `ton_proof` the wallet signed
 * when it connected proves the address. A repeated login still moves an account to a new wallet
 * rather than being refused — a player who changes wallets has to be able to bring their account
 * along — but it can only be moved to a wallet whose key signed for it.
 */
export function LichessAccountCard() {
    const { language, t } = useI18n();
    const { address, connected, connect, disconnect } = useWallet();
    const toasts = useToasts();
    const [hint, setHint] = useState('');
    const [starting, setStarting] = useState(false);

    const load = useCallback(() => linkOf(address!), [address]);
    const link = useResource(address ? load : null, [address?.toString()]);

    // A session the browser restored was never signed, and a wallet cannot be asked to sign after
    // the fact — so binding needs a reconnect, and saying so beats a refusal from the oracle.
    const proof = useHeldProof(address);

    const begin = async () => {
        if (!address || !proof) return;
        setStarting(true);
        try {
            const started = await startLink(address, proof, hint.trim() || undefined);
            // Kept so the callback, which can only return to one fixed URL, still lands the
            // player back on the page they left.
            rememberReturnPath();
            window.location.href = started.authorizationUrl;
        } catch (error) {
            // The proof is spent either way, since the oracle consumes the challenge whether or
            // not it liked the signature. Dropping it puts the card into "reconnect to bind".
            forgetHeldProof();
            toasts.error(describeOracleError(error, language));
            setStarting(false);
        }
    };

    const reconnect = async () => {
        await disconnect();
        await connect();
    };

    return (
        <div className="card">
            <h3>{t('Lichess account', 'Аккаунт Lichess')}</h3>

            {!connected ? (
                <div className="row">
                    <span className="muted">
                        {t(
                            'Connect a wallet to bind a Lichess account to it.',
                            'Подключите кошелёк, чтобы привязать к нему аккаунт Lichess.',
                        )}
                    </span>
                    <button className="btn small" onClick={connect}>
                        {t('Connect', 'Подключить')}
                    </button>
                </div>
            ) : link.initial ? (
                <div className="row">
                    <Spinner /> <span className="muted">{t('Asking the oracle…', 'Запрашиваем оракул…')}</span>
                </div>
            ) : link.error ? (
                <Notice kind="error">{describeOracleError(link.error, language)}</Notice>
            ) : (
                <>
                    {link.data ? (
                        <div className="row">
                            <span>
                                {t('Playing as', 'Игрок')}{' '}
                                <a
                                    href={`https://lichess.org/@/${link.data.username}`}
                                    target="_blank"
                                    rel="noreferrer"
                                >
                                    {link.data.username}
                                </a>
                            </span>
                            <span className="tag">{t('bound', 'привязан')}</span>
                        </div>
                    ) : (
                        <p className="muted" style={{ marginTop: 0 }}>
                            {t(
                                'This wallet has no Lichess account bound to it yet.',
                                'К этому кошельку пока не привязан аккаунт Lichess.',
                            )}
                        </p>
                    )}

                    {proof ? (
                        <div className="row" style={{ marginTop: 12 }}>
                            <input
                                style={{ flex: 1, minWidth: 200 }}
                                placeholder={t(
                                    'Lichess username (optional, prefills the login form)',
                                    'Имя пользователя Lichess (необязательно)',
                                )}
                                value={hint}
                                onChange={(event) => setHint(event.target.value)}
                            />
                            <button className="btn" onClick={begin} disabled={starting}>
                                {starting ? <Spinner /> : null}
                                {link.data
                                    ? t('Bind a different account', 'Привязать другой аккаунт')
                                    : t('Bind a Lichess account', 'Привязать аккаунт Lichess')}
                            </button>
                        </div>
                    ) : (
                        <div className="row" style={{ marginTop: 12 }}>
                            <span className="muted">
                                {t(
                                    'To bind an account, the wallet has to sign for this address. Reconnect it and approve the signature request.',
                                    'Чтобы привязать аккаунт, кошелёк должен подписать этот адрес. Переподключите его и подтвердите запрос подписи.',
                                )}
                            </span>
                            <button className="btn small" onClick={reconnect}>
                                {t('Reconnect wallet', 'Переподключить кошелёк')}
                            </button>
                        </div>
                    )}
                    <div className="hint">
                        {t(
                            'The oracle reads your username and immediately revokes the token it was given. Binding an account that is already bound elsewhere moves it to this wallet.',
                            'Оракул читает имя пользователя и сразу отзывает выданный ему токен. Если аккаунт уже привязан к другому адресу, новая привязка перенесёт его на этот кошелёк.',
                        )}
                    </div>
                </>
            )}
        </div>
    );
}
