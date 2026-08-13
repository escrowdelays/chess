import { useState } from 'react';
import type { Address } from '@ton/core';

import { formatTokens } from '../chain/amount';
import { FAUCET_AMOUNT, faucetMessage } from '../chain/messages';
import { useI18n } from '../i18n';
import { Spinner } from '../ui/primitives';
import { useToasts } from '../ui/toasts';
import { useWallet } from '../wallet';

/**
 * The one place a player can get the tokens a buy-in is paid in.
 *
 * Without it the only way to fund a wallet is to run a script from the contracts package with
 * that wallet's mnemonic, which is not something a participant of a demo can do — and the pool
 * they were sent a link to would simply refuse them with "not enough tokens". The faucet opcode
 * is permissionless, so this is a button and not a request to anybody.
 *
 * The mint travels master → jetton wallet, so the balance is not readable the moment the wallet
 * confirms; `onMinted` is called on a delay for the same reason a join reloads late.
 */
export function FaucetButton({ jettonMaster, onMinted }: { jettonMaster: Address; onMinted?: () => void }) {
    const { t } = useI18n();
    const { send } = useWallet();
    const toasts = useToasts();
    const [sending, setSending] = useState(false);

    const claim = async () => {
        setSending(true);
        try {
            await send([faucetMessage(jettonMaster)]);
            toasts.ok(
                t(
                    `${formatTokens(FAUCET_AMOUNT)} on the way. It lands in a few seconds.`,
                    `${formatTokens(FAUCET_AMOUNT)} отправлены и придут через несколько секунд.`,
                ),
            );
            if (onMinted) setTimeout(onMinted, 6000);
        } catch (error) {
            toasts.error(error instanceof Error ? error.message : String(error));
        } finally {
            setSending(false);
        }
    };

    return (
        <button className="btn small" onClick={claim} disabled={sending}>
            {sending ? <Spinner /> : null}{' '}
            {t(`Get ${formatTokens(FAUCET_AMOUNT)}`, `Получить ${formatTokens(FAUCET_AMOUNT)}`)}
        </button>
    );
}
