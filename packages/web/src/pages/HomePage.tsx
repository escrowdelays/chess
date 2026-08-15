import { useCallback, useMemo, useState } from 'react';
import { Address } from '@ton/core';

import { formatTokens } from '../chain/amount';
import { phaseOf } from '../chain/pool';
import { readFactory, readPool } from '../chain/reader';
import { factoryAddress, resetSettings, saveSettings, settings } from '../config';
import { pluralize, shortAddress } from '../format';
import { useResource } from '../hooks';
import { useI18n } from '../i18n';
import { forgetPool, rememberedPools } from '../pools-store';
import { hrefFor, navigate } from '../router';
import { AddressChip, Figure, Notice, StateBadge } from '../ui/primitives';
import { useToasts } from '../ui/toasts';
import { LichessAccountCard } from './LichessAccountCard';
import { PublicPools } from './PublicPools';

export function HomePage() {
    const { t } = useI18n();
    const factory = factoryAddress();
    const [remembered, setRemembered] = useState(() => rememberedPools());
    // A browser that has seen nothing opens on the oracle's list instead of on an empty one: an
    // empty list is the least useful thing a first screen can show, and it is the state every
    // newcomer arrives in.
    const [tab, setTab] = useState<'mine' | 'public'>(() => (remembered.length > 0 ? 'mine' : 'public'));

    return (
        <div className="stack">
            <div className="page-head">
                <h1>{t('Challenge pools', 'Турнирные пулы')}</h1>
                <p className="muted">
                    {t(
                        'Play your own games, at your own hours, against whoever the Lichess queue finds. The pot is divided in proportion to the points everyone brought back.',
                        'Играйте в удобное время с соперниками, которых найдёт очередь Lichess. Банк делится пропорционально очкам, набранным участниками.',
                    )}
                </p>
            </div>

            {!factory && (
                <Notice kind="warn">
                    {t(
                        'No pool factory is configured, so nothing can be created or opened yet. Paste its address in the settings below — the contracts are deployed in Stage 6 of the roadmap.',
                        'Фабрика пулов не настроена, поэтому пока нельзя создать или открыть пул. Вставьте её адрес в настройках ниже — контракты разворачиваются на Этапе 6 дорожной карты.',
                    )}
                </Notice>
            )}

            <OpenPoolCard />

            <div className="card">
                <div className="row">
                    <div className="tabs" aria-label={t('Which pools to list', 'Какие пулы показывать')}>
                        <button className={tab === 'mine' ? 'active' : ''} onClick={() => setTab('mine')}>
                            {t('Pools you have opened', 'Открытые вами')}
                        </button>
                        <button className={tab === 'public' ? 'active' : ''} onClick={() => setTab('public')}>
                            {t('Public pools', 'Публичные пулы')}
                        </button>
                    </div>
                    <div className="spacer" />
                    <a className="btn small" href={hrefFor({ name: 'create' })}>
                        {t('Create a pool', 'Создать пул')}
                    </a>
                </div>

                {tab === 'mine' ? (
                    <>
                        <p className="hint" style={{ marginTop: 12 }}>
                            {t(
                                'What this browser has seen, kept in it and nowhere else: a pool is a contract at an address, and forgetting one here loses the shortcut, not the pool.',
                                'То, что видел этот браузер, и больше нигде: пул — это контракт по своему адресу, и «забыть» его здесь значит потерять ссылку, а не пул.',
                            )}
                        </p>
                        {remembered.length === 0 ? (
                            <div className="list-empty">{t('Nothing yet.', 'Пока ничего нет.')}</div>
                        ) : (
                            remembered.map((pool) => (
                                <PoolRow
                                    key={pool.address}
                                    address={pool.address}
                                    role={pool.role}
                                    onForget={() => {
                                        forgetPool(pool.address);
                                        setRemembered(rememberedPools());
                                    }}
                                />
                            ))
                        )}
                    </>
                ) : (
                    <PublicPools />
                )}
            </div>

            <LichessAccountCard />
            <FactoryCard />
            <SettingsCard />
        </div>
    );
}

function OpenPoolCard() {
    const { t } = useI18n();
    const [value, setValue] = useState('');
    const [error, setError] = useState<string | null>(null);

    const open = () => {
        try {
            navigate({ name: 'pool', address: Address.parse(value.trim()).toString() });
        } catch {
            setError(t('That is not a TON address', 'Это не адрес TON'));
        }
    };

    return (
        <div className="card">
            <h3>{t('Open a pool by address', 'Открыть пул по адресу')}</h3>
            <div className="row">
                <input
                    style={{ flex: 1, minWidth: 260 }}
                    className="mono"
                    placeholder="EQ…"
                    value={value}
                    onChange={(event) => {
                        setValue(event.target.value);
                        setError(null);
                    }}
                    onKeyDown={(event) => event.key === 'Enter' && open()}
                />
                <button className="btn" onClick={open} disabled={!value.trim()}>
                    {t('Open', 'Открыть')}
                </button>
            </div>
            {error && <div className="field-error">{error}</div>}
        </div>
    );
}

function PoolRow({
    address,
    role,
    onForget,
}: {
    address: string;
    role: string;
    onForget: () => void;
}) {
    const { t } = useI18n();
    const parsed = useMemo(() => {
        try {
            return Address.parse(address);
        } catch {
            return null;
        }
    }, [address]);

    const load = useCallback(() => readPool(parsed!), [parsed]);
    const pool = useResource(parsed ? load : null, [address]);

    return (
        <div className="pool-row">
            <a className="mono" href={hrefFor({ name: 'pool', address })} style={{ flex: 1 }}>
                {shortAddress(address, 8)}
            </a>
            {pool.data ? (
                <>
                    <span className="muted small">
                        {t(
                            pluralize(pool.data.participantCount, 'player'),
                            `${pool.data.participantCount} ${
                                pool.data.participantCount % 10 === 1 && pool.data.participantCount % 100 !== 11
                                    ? 'игрок'
                                    : 'игроков'
                            }`,
                        )}{' '}
                        · {formatTokens(pool.data.pot)}
                    </span>
                    <StateBadge phase={phaseOf(pool.data)} />
                </>
            ) : pool.error ? (
                <span className="muted small">{t('unreachable', 'недоступен')}</span>
            ) : (
                <span className="muted small">{t('reading…', 'загрузка…')}</span>
            )}
            <span className="tag">
                {role === 'created' ? t('created', 'создан') : role === 'visited' ? t('visited', 'посещён') : role}
            </span>
            <button className="copy" onClick={onForget} title={t('Remove from this list', 'Убрать из списка')}>
                {t('forget', 'забыть')}
            </button>
        </div>
    );
}

/** What the configured factory says about itself, which is also how a misconfiguration shows up. */
function FactoryCard() {
    const { t } = useI18n();
    const factory = factoryAddress();
    const load = useCallback(() => readFactory(factory!), [factory]);
    const data = useResource(factory ? load : null, [factory?.toString()]);

    if (!factory) return null;

    return (
        <div className="card">
            <h3>{t('Factory', 'Фабрика')}</h3>
            {data.error ? (
                <Notice kind="error">
                    {t('Could not read the factory at', 'Не удалось прочитать фабрику по адресу')}{' '}
                    {shortAddress(factory.toString(), 6)}.{' '}
                    {t(
                        'Check the address and the chain endpoint in the settings.',
                        'Проверьте адрес и endpoint блокчейна в настройках.',
                    )}
                </Notice>
            ) : !data.data ? (
                <div className="list-empty">{t('Reading…', 'Загрузка…')}</div>
            ) : (
                <div className="grid three">
                    <Figure label={t('Pools created', 'Создано пулов')} value={data.data.poolsCreated} />
                    <Figure
                        label={t('Minimum quarantine', 'Минимальный карантин')}
                        value={
                            data.data.minQuarantinePeriod === 0
                                ? t('none', 'нет')
                                : `${data.data.minQuarantinePeriod}s`
                        }
                        hint={t(
                            'Set per factory, so a testnet demo need not take three days',
                            'Задаётся фабрикой, поэтому демонстрация в testnet не занимает три дня',
                        )}
                    />
                    <Figure label={t('Oracle', 'Оракул')} value={<AddressChip address={data.data.oracleAddress} />} />
                </div>
            )}
        </div>
    );
}

function SettingsCard() {
    const { t } = useI18n();
    const toasts = useToasts();
    const [form, setForm] = useState(() => settings());

    const field = (key: keyof typeof form, label: string, placeholder?: string) => (
        <label className="field">
            <span>{label}</span>
            <input
                className="mono"
                value={String(form[key] ?? '')}
                placeholder={placeholder}
                onChange={(event) => setForm({ ...form, [key]: event.target.value })}
            />
        </label>
    );

    return (
        <details className="card">
            <summary>{t('Settings — factory, oracle and chain endpoint', 'Настройки — фабрика, оракул и блокчейн')}</summary>
            <p className="hint" style={{ marginTop: 0 }}>
                {t(
                    'A factory names its oracle at creation, and pools refuse permits signed by any other key. Point these two at the same deployment or a join will fail after the tokens have already moved.',
                    'Оракул записывается в фабрику при создании, и пулы отклоняют разрешения, подписанные другим ключом. Фабрика и оракул должны относиться к одному развёртыванию, иначе вход завершится ошибкой уже после отправки жетонов.',
                )}
            </p>
            <div className="grid two">
                {field('factoryAddress', t('Pool factory', 'Фабрика пулов'), 'EQ…')}
                {field('oracleUrl', t('Oracle URL', 'URL оракула'), 'http://localhost:8787')}
                {field('tonEndpoint', t('Chain endpoint', 'Endpoint блокчейна'))}
                {field('tonApiKey', t('Chain API key (optional)', 'API-ключ блокчейна (необязательно)'))}
                {field('explorerBase', t('Explorer', 'Обозреватель'))}
            </div>
            <div className="row" style={{ marginTop: 16 }}>
                <button
                    className="btn primary"
                    onClick={() => {
                        saveSettings(form);
                        toasts.ok(t('Settings saved', 'Настройки сохранены'));
                        window.location.reload();
                    }}
                >
                    {t('Save', 'Сохранить')}
                </button>
                <button
                    className="btn"
                    onClick={() => {
                        setForm(resetSettings());
                        toasts.info(
                            t(
                                'Back to the values this build was made with',
                                'Возвращены значения, заданные при сборке',
                            ),
                        );
                        window.location.reload();
                    }}
                >
                    {t('Reset to build defaults', 'Сбросить к значениям сборки')}
                </button>
            </div>
        </details>
    );
}
