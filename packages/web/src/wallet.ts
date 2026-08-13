import { useCallback, useMemo } from 'react';
import { Address } from '@ton/core';
import { useTonAddress, useTonConnectUI } from '@tonconnect/ui-react';

import type { TonConnectMessage } from './chain/messages';
import { useI18n } from './i18n';

/**
 * The wallet, as the rest of the app wants to see it: an address and a way to ask for a
 * signature.
 *
 * Every write in this app goes through the player's own wallet. The app holds no key, the
 * oracle holds no key of the player's, and a permit is only usable by a buy-in sent from the
 * address it was issued to — so the worst a compromised page can do is ask for a signature the
 * wallet will show before granting.
 */

export class WalletRejectedError extends Error {
    constructor(message = 'The wallet declined the transaction') {
        super(message);
        this.name = 'WalletRejectedError';
    }
}

/** How long a wallet has to sign before the message stops being valid. */
const SIGNING_WINDOW_SECONDS = 300;

export function useWallet() {
    const { t } = useI18n();
    const friendly = useTonAddress();
    const [tonConnectUI] = useTonConnectUI();

    const address = useMemo(() => {
        try {
            return friendly ? Address.parse(friendly) : null;
        } catch {
            return null;
        }
    }, [friendly]);

    const send = useCallback(
        async (messages: TonConnectMessage[]) => {
            try {
                await tonConnectUI.sendTransaction({
                    validUntil: Math.floor(Date.now() / 1000) + SIGNING_WINDOW_SECONDS,
                    messages,
                });
            } catch (error) {
                // TON Connect reports a refusal as an error class whose name is stable while
                // its message is not, so the name is what gets matched.
                if (error instanceof Error && /UserReject/i.test(error.name)) {
                    throw new WalletRejectedError(
                        t('The wallet declined the transaction', 'Кошелёк отклонил транзакцию'),
                    );
                }
                throw error;
            }
        },
        [t, tonConnectUI],
    );

    const connect = useCallback(() => tonConnectUI.openModal(), [tonConnectUI]);
    const disconnect = useCallback(() => tonConnectUI.disconnect(), [tonConnectUI]);

    return { address, connected: !!address, send, connect, disconnect };
}
