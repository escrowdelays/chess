/// <reference types="vite/client" />

interface ImportMetaEnv {
    readonly VITE_FACTORY_ADDRESS?: string;
    readonly VITE_ORACLE_URL?: string;
    readonly VITE_NETWORK?: string;
    readonly VITE_TON_ENDPOINT?: string;
    readonly VITE_TON_API_KEY?: string;
    readonly VITE_EXPLORER_BASE?: string;
    readonly VITE_TONCONNECT_MANIFEST?: string;
}

interface ImportMeta {
    readonly env: ImportMetaEnv;
}
