import { Address } from '@ton/core';

/**
 * Where this build points: a factory, an oracle and a chain endpoint.
 *
 * The three of them are a set. A factory names the oracle's address and key at creation, and a
 * permit signed by a different oracle is refused by every pool that factory made, so pointing
 * the app at a factory from one deployment and an oracle from another produces a join that
 * fails after the tokens have already moved.
 *
 * Defaults come from the build, but each can be overridden at runtime and kept in
 * localStorage. That is not a convenience feature: contracts are deployed in Stage 6 and demos
 * get redeployed, and re-running a production build to change one address is how a demo ends
 * up pointing at yesterday's factory.
 */

export type Settings = {
    factoryAddress: string;
    oracleUrl: string;
    tonEndpoint: string;
    tonApiKey: string;
    network: 'testnet' | 'mainnet';
    explorerBase: string;
};

const OVERRIDES_KEY = 'chesscrow.settings';

const fromBuild: Settings = {
    factoryAddress: import.meta.env.VITE_FACTORY_ADDRESS ?? '',
    oracleUrl: (import.meta.env.VITE_ORACLE_URL ?? 'http://localhost:8787').replace(/\/+$/, ''),
    tonEndpoint: import.meta.env.VITE_TON_ENDPOINT ?? 'https://testnet.toncenter.com/api/v2/jsonRPC',
    tonApiKey: import.meta.env.VITE_TON_API_KEY ?? '',
    network: import.meta.env.VITE_NETWORK === 'mainnet' ? 'mainnet' : 'testnet',
    explorerBase: (import.meta.env.VITE_EXPLORER_BASE ?? 'https://testnet.tonviewer.com').replace(/\/+$/, ''),
};

function readOverrides(): Partial<Settings> {
    try {
        const stored = localStorage.getItem(OVERRIDES_KEY);
        const parsed = stored ? (JSON.parse(stored) as Partial<Settings>) : {};
        // Saving writes every field at once, so one box left blank in the settings panel would
        // otherwise become a permanent override of what the build carries — which is how an API
        // key added to .env quietly fails to take effect for anyone who ever pressed Save.
        return Object.fromEntries(
            Object.entries(parsed).filter(([, value]) => typeof value === 'string' && value !== ''),
        ) as Partial<Settings>;
    } catch {
        return {};
    }
}

let current: Settings = { ...fromBuild, ...readOverrides() };

export function settings(): Settings {
    return current;
}

export function saveSettings(next: Partial<Settings>): Settings {
    current = { ...current, ...next };
    localStorage.setItem(OVERRIDES_KEY, JSON.stringify(current));
    return current;
}

export function resetSettings(): Settings {
    localStorage.removeItem(OVERRIDES_KEY);
    current = { ...fromBuild };
    return current;
}

/** Null rather than a throw: a build with no factory yet is a normal state, not a crash. */
export function factoryAddress(): Address | null {
    try {
        return current.factoryAddress ? Address.parse(current.factoryAddress) : null;
    } catch {
        return null;
    }
}

export function explorerLink(address: Address | string): string {
    return `${current.explorerBase}/${typeof address === 'string' ? address : address.toString()}`;
}

export const manifestUrl =
    import.meta.env.VITE_TONCONNECT_MANIFEST ??
    (typeof window === 'undefined' ? '' : `${window.location.origin}/tonconnect-manifest.json`);
