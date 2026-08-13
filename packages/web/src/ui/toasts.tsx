import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import { useI18n } from '../i18n';

/**
 * Short-lived messages, because most of what the app does ends somewhere else.
 *
 * A wallet signature is confirmed in the wallet, and the result of the transaction shows up in
 * the pool a few seconds later when the page next polls. What is left to say in between is
 * "the wallet has it now" — and, when something is refused, why.
 */

type Toast = { id: number; kind: 'ok' | 'error' | 'info'; text: string };

type ToastApi = {
    ok: (text: string) => void;
    error: (text: string) => void;
    info: (text: string) => void;
};

const ToastContext = createContext<ToastApi>({ ok: () => {}, error: () => {}, info: () => {} });

export const useToasts = () => useContext(ToastContext);

export function ToastProvider({ children }: { children: ReactNode }) {
    const { t } = useI18n();
    const [toasts, setToasts] = useState<Toast[]>([]);

    const dismiss = useCallback((id: number) => setToasts((all) => all.filter((toast) => toast.id !== id)), []);

    const push = useCallback(
        (kind: Toast['kind'], text: string) => {
            const id = Date.now() + Math.random();
            setToasts((all) => [...all, { id, kind, text }]);
            // Errors stay long enough to be read twice; a confirmation is a glance.
            setTimeout(() => dismiss(id), kind === 'error' ? 12000 : 5000);
        },
        [dismiss],
    );

    const api = useMemo<ToastApi>(
        () => ({
            ok: (text) => push('ok', text),
            error: (text) => push('error', text),
            info: (text) => push('info', text),
        }),
        [push],
    );

    return (
        <ToastContext.Provider value={api}>
            {children}
            <div className="toasts">
                {toasts.map((toast) => (
                    <div key={toast.id} className={`toast ${toast.kind}`}>
                        <div style={{ flex: 1 }}>{toast.text}</div>
                        <button onClick={() => dismiss(toast.id)} title={t('Dismiss', 'Закрыть')}>
                            ×
                        </button>
                    </div>
                ))}
            </div>
        </ToastContext.Provider>
    );
}
