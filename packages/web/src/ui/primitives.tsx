import { useState, type ReactNode } from 'react';
import type { Address } from '@ton/core';

import { explorerLink } from '../config';
import { formatCountdown, shortAddress } from '../format';
import { useI18n } from '../i18n';
import type { PoolPhase } from '../chain/pool';

export function StateBadge({ phase }: { phase: PoolPhase }) {
    const { language, t } = useI18n();
    const names: Record<PoolPhase, string> = {
        UNINITIALIZED: t('uninitialized', 'не инициализирован'),
        REGISTRATION: t('registration', 'регистрация'),
        RUNNING: t('running', 'идёт'),
        AWAITING_RESULTS: t('awaiting results', 'ожидание результатов'),
        QUARANTINE: t('quarantine', 'карантин'),
        FINALIZED: t('finalized', 'завершён'),
        CANCELLED: t('cancelled', 'отменён'),
    };
    return (
        <span className={`badge ${phase.toLowerCase()}`} lang={language}>
            {names[phase]}
        </span>
    );
}

export function Figure({
    label,
    value,
    hint,
    accent,
}: {
    label: string;
    value: ReactNode;
    hint?: ReactNode;
    accent?: boolean;
}) {
    return (
        <div className={`figure${accent ? ' accent' : ''}`}>
            <div className="label">{label}</div>
            <div className="value">{value}</div>
            {hint ? <div className="hint">{hint}</div> : null}
        </div>
    );
}

export function Notice({ kind = 'info', children }: { kind?: 'info' | 'warn' | 'error' | 'ok' | 'locked'; children: ReactNode }) {
    return <div className={`notice ${kind}`}>{children}</div>;
}

export function AddressChip({ address, label }: { address: Address | string; label?: string }) {
    const { t } = useI18n();
    const text = typeof address === 'string' ? address : address.toString();
    const [copied, setCopied] = useState(false);

    const copy = async () => {
        try {
            await navigator.clipboard.writeText(text);
            setCopied(true);
            setTimeout(() => setCopied(false), 1200);
        } catch {
            setCopied(false);
        }
    };

    return (
        <span className="row" style={{ gap: 6 }}>
            <a className="mono" href={explorerLink(text)} target="_blank" rel="noreferrer" title={text}>
                {label ?? shortAddress(text, 6)}
            </a>
            <button className="copy" onClick={copy} title={t('Copy the full address', 'Скопировать полный адрес')}>
                {copied ? t('copied', 'скопировано') : t('copy', 'копировать')}
            </button>
        </span>
    );
}

export function Countdown({ target, now }: { target: number; now: number }) {
    const { language } = useI18n();
    return <span className="countdown">{formatCountdown(target, now, language)}</span>;
}

export function Field({
    label,
    hint,
    error,
    children,
}: {
    label: string;
    hint?: ReactNode;
    error?: string;
    children: ReactNode;
}) {
    return (
        <label className="field">
            <span>{label}</span>
            {children}
            {error ? <div className="field-error">{error}</div> : hint ? <div className="hint">{hint}</div> : null}
        </label>
    );
}

export function Spinner() {
    return <span className="spinner" />;
}

export function KeyValue({ items }: { items: [string, ReactNode][] }) {
    return (
        <table>
            <tbody>
                {items.map(([key, value]) => (
                    <tr key={key}>
                        <td className="muted small" style={{ width: '45%' }}>
                            {key}
                        </td>
                        <td>{value}</td>
                    </tr>
                ))}
            </tbody>
        </table>
    );
}
