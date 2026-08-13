import './polyfills';

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { THEME, TonConnectUIProvider } from '@tonconnect/ui-react';

import App from './App';
import { manifestUrl } from './config';
import { LanguageProvider, useI18n } from './i18n';
import { ToastProvider } from './ui/toasts';
import './styles.css';

function TonApp() {
    const { language } = useI18n();

    return (
        <TonConnectUIProvider
            manifestUrl={manifestUrl}
            language={language}
            uiPreferences={{ theme: THEME.DARK }}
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
