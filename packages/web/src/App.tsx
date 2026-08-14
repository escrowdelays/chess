import { useEffect } from 'react';
import { TonConnectButton, useTonConnectUI } from '@tonconnect/ui-react';

import { settings } from './config';
import { useI18n } from './i18n';
import { takeReturnPath } from './oauth-return';
import { hrefFor, useRoute } from './router';
import { CreatePoolPage } from './pages/CreatePoolPage';
import { HomePage } from './pages/HomePage';
import { PoolPage } from './pages/PoolPage';
import { useToasts } from './ui/toasts';
import { watchWalletProof } from './wallet-proof';

/**
 * Picks up the outcome of a Lichess login.
 *
 * The oracle appends the outcome to the query string of the one URL it is allowed to return to,
 * and the app puts the player back on the page they left. The query is wiped afterwards so a
 * reload does not announce the same login twice.
 */
function useLichessReturn(): void {
    const toasts = useToasts();
    const { t } = useI18n();

    useEffect(() => {
        const query = new URLSearchParams(window.location.search);
        const linked = query.get('linked');
        const error = query.get('linkError');
        if (!linked && !error) return;

        if (linked) {
            toasts.ok(
                t(
                    `Lichess account ${linked} is now bound to this wallet`,
                    `Аккаунт Lichess ${linked} теперь привязан к этому кошельку`,
                ),
            );
        } else {
            toasts.error(
                query.get('linkErrorMessage') ??
                    t(`Lichess login failed: ${error}`, `Не удалось войти через Lichess: ${error}`),
            );
        }

        window.history.replaceState(null, '', `${window.location.pathname}${takeReturnPath()}`);
        window.dispatchEvent(new HashChangeEvent('hashchange'));
    }, [t, toasts]);
}

export default function App() {
    const route = useRoute();
    const { language, setLanguage, t } = useI18n();
    const [tonConnectUI, setTonConnectOptions] = useTonConnectUI();
    useLichessReturn();

    const { network, oracleUrl } = settings();

    useEffect(() => {
        setTonConnectOptions({ language });
    }, [language, setTonConnectOptions]);

    // Set up here rather than on the binding card: a wallet signs only while it connects, and the
    // connect button lives in this header, on every page.
    useEffect(() => watchWalletProof(tonConnectUI), [tonConnectUI]);

    return (
        <div className="app">
            <header className="topbar">
                <a className="brand" href={hrefFor({ name: 'home' })}>
                    ChessCrow <span>{t('challenge pool', 'турнирные пулы')}</span>
                </a>
                <nav>
                    <a className={route.name === 'home' ? 'active' : ''} href={hrefFor({ name: 'home' })}>
                        {t('Pools', 'Пулы')}
                    </a>
                    <a className={route.name === 'create' ? 'active' : ''} href={hrefFor({ name: 'create' })}>
                        {t('Create', 'Создать')}
                    </a>
                </nav>
                <div className="spacer" />
                <span className="tag">{network}</span>
                <div className="language-switch" aria-label={t('Interface language', 'Язык интерфейса')}>
                    <button
                        className={language === 'ru' ? 'active' : ''}
                        onClick={() => setLanguage('ru')}
                        aria-pressed={language === 'ru'}
                    >
                        RU
                    </button>
                    <button
                        className={language === 'en' ? 'active' : ''}
                        onClick={() => setLanguage('en')}
                        aria-pressed={language === 'en'}
                    >
                        EN
                    </button>
                </div>
                <TonConnectButton />
            </header>

            <main>
                {route.name === 'home' && <HomePage />}
                {route.name === 'create' && <CreatePoolPage />}
                {route.name === 'pool' && <PoolPage address={route.address} />}
                {route.name === 'unknown' && (
                    <div className="card">
                        <h2>{t('No such page', 'Такой страницы нет')}</h2>
                        <p className="muted">
                            {t('Nothing is routed at', 'Для адреса')}{' '}
                            <code className="mono">{route.path}</code>{' '}
                            {t('there is no route.', 'маршрут не найден.')}{' '}
                            <a href={hrefFor({ name: 'home' })}>{t('Back to the pools', 'Вернуться к пулам')}</a>.
                        </p>
                    </div>
                )}
            </main>

            <footer>
                <span>{t('Oracle', 'Оракул')}: {oracleUrl}</span>
                <span className="spacer" />
                <span>
                    {t(
                        'One trusted oracle, no fees, test jettons only. The known limits are in docs/SPEC.md §5 and §11.',
                        'Один доверенный оракул, без комиссий, только тестовые жетоны. Известные ограничения описаны в docs/SPEC.md §5 и §11.',
                    )}
                </span>
            </footer>
        </div>
    );
}
