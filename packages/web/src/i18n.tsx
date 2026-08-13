import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';

export type Language = 'en' | 'ru';
export type Translate = (english: string, russian: string) => string;

const STORAGE_KEY = 'chesscrow.language';

type I18nValue = {
    language: Language;
    setLanguage: (language: Language) => void;
    t: Translate;
};

const I18nContext = createContext<I18nValue | null>(null);

function initialLanguage(): Language {
    try {
        const stored = localStorage.getItem(STORAGE_KEY);
        if (stored === 'en' || stored === 'ru') return stored;
    } catch {
        // Storage may be unavailable in a locked-down browser; the browser language still works.
    }
    return navigator.language.toLowerCase().startsWith('ru') ? 'ru' : 'en';
}

export function LanguageProvider({ children }: { children: ReactNode }) {
    const [language, setLanguageState] = useState<Language>(initialLanguage);

    const setLanguage = useCallback((next: Language) => {
        setLanguageState(next);
        try {
            localStorage.setItem(STORAGE_KEY, next);
        } catch {
            // The switch still works for this tab when persistent storage is unavailable.
        }
    }, []);

    useEffect(() => {
        document.documentElement.lang = language;
        document.title = language === 'ru' ? 'ChessCrow — турнирные пулы' : 'ChessCrow — Challenge Pool';
        document
            .querySelector('meta[name="description"]')
            ?.setAttribute(
                'content',
                language === 'ru'
                    ? 'Асинхронные шахматные турнирные пулы в TON с результатами партий из Lichess'
                    : 'Asynchronous chess tournament pools on TON, settled from Lichess games',
            );
    }, [language]);

    const t = useCallback<Translate>(
        (english, russian) => (language === 'ru' ? russian : english),
        [language],
    );
    const value = useMemo(() => ({ language, setLanguage, t }), [language, setLanguage, t]);

    return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nValue {
    const value = useContext(I18nContext);
    if (!value) throw new Error('useI18n must be used inside LanguageProvider');
    return value;
}

