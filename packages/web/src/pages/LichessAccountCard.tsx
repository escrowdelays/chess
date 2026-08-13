import { useCallback, useState } from 'react';

import { useResource } from '../hooks';
import { useI18n } from '../i18n';
import { describeOracleError, linkOf, startLink } from '../oracle/api';
import { rememberReturnPath } from '../oauth-return';
import { useToasts } from '../ui/toasts';
import { useWallet } from '../wallet';
import { Notice, Spinner } from '../ui/primitives';

/**
 * The Lichess side of an entry: which account this wallet plays as.
 *
 * OAuth proves the account, not the wallet — the wallet is named by the app when the flow
 * starts. That asymmetry is why a repeated login moves an account to a new wallet instead of
 * being refused: otherwise anyone could park their own account on somebody else's address and
 * keep them out for good. Nothing can be spent either way, because a permit only works for a
 * buy-in sent from the address it was issued to.
 */
export function LichessAccountCard() {
    const { language, t } = useI18n();
    const { address, connected, connect } = useWallet();
    const toasts = useToasts();
    const [hint, setHint] = useState('');
    const [starting, setStarting] = useState(false);

    const load = useCallback(() => linkOf(address!), [address]);
    const link = useResource(address ? load : null, [address?.toString()]);

    const begin = async () => {
        if (!address) return;
        setStarting(true);
        try {
            const started = await startLink(address, hint.trim() || undefined);
            // Kept so the callback, which can only return to one fixed URL, still lands the
            // player back on the page they left.
            rememberReturnPath();
            window.location.href = started.authorizationUrl;
        } catch (error) {
            toasts.error(describeOracleError(error, language));
            setStarting(false);
        }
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
