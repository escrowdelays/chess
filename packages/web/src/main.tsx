import './polyfills';

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { THEME, TonConnectUIProvider } from '@tonconnect/ui-react';

import App from './App';
import { manifestUrl } from './config';
import { LanguageProvider, useI18n } from './i18n';
import { ToastProvider } from './ui/toasts';
import './styles.css';

/**
 * The wallet button and the wallet dialog are rendered by TON Connect, outside our stylesheet and
 * out of reach of its variables, so the palette is repeated here as literals. Without this the
 * most prominent control on every page stays TON's blue, which in a warm brown theme reads as a
 * banner from another site. Values mirror the tokens at the top of `styles.css`.
 */
const walletColors = {
    connectButton: { background: '#6b8e78', foreground: '#16140f' },
    accent: '#6b8e78',
    telegramButton: '#6b8e78',
    background: {
        primary: '#2a2826',
        secondary: '#1e1c1a',
        segment: '#3d3833',
        tint: '#3d3833',
        qr: '#e8e4df',
    },
    text: { primary: '#fdfbf7', secondary: '#a39a90' },
    icon: {
        primary: '#e8e4df',
        secondary: '#a39a90',
        tertiary: '#5c554d',
        success: '#6b8e78',
        error: '#8a4545',
    },
};

function TonApp() {
    const { language } = useI18n();

    return (
        <TonConnectUIProvider
            manifestUrl={manifestUrl}
            language={language}
            uiPreferences={{
                theme: THEME.DARK,
                borderRadius: 'none',
                colorsSet: { [THEME.DARK]: walletColors, [THEME.LIGHT]: walletColors },
            }}
        >
            <ToastProvider>
                <App />
            </ToastProvider>
        </TonConnectUIProvider>
    );
}

createRoot(document.getElementById('root')!).render(
    <StrictMode>
        <LanguageProvider>
            <TonApp />
        </LanguageProvider>
    </StrictMode>,
);
