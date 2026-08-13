import { Address } from '@ton/core';
import { NetworkProvider } from '@ton/blueprint';

import { ChallengePool } from '../wrappers/ChallengePool';
import { parsePoolConfig } from '../wrappers/pool-config';
import { PerfType, PoolState } from '../wrappers/pool-opcodes';

/**
 * Prints what a deployed pool actually holds.
 *
 * A pool's configuration is written once by the factory and never rewritten, so the minutes
 * between creation and the first buy-in are the only chance to notice that it says something
 * other than what was meant. The schedule is where that goes wrong quietly: a start on the
 * wrong day or an end a week out produces a pool that behaves perfectly and scores nothing,
 * and nothing about it looks broken until the games do not count.
 */
export async function run(provider: NetworkProvider, args: string[] = []) {
    const ui = provider.ui();
    const address = Address.parse(args[0] ?? (await ui.input('ChallengePool address')));
    const pool = provider.open(ChallengePool.createFromAddress(address));

    const state = await pool.getPoolState();
    if (state.state === PoolState.UNINITIALIZED) {
        ui.write(`Pool ${address.toString()} is deployed but the factory's InitPool has not landed yet.`);
        return;
    }

    const config = parsePoolConfig(await pool.getPoolConfig());
    const participants = await pool.getParticipants();

    ui.write(`Pool:               ${address.toString()}`);
    ui.write(`State:              ${nameOf(PoolState, state.state)}`);
    ui.write(`Factory:            ${state.factoryAddress.toString()}`);
    ui.write(`Creator:            ${state.creatorAddress.toString()}`);
    ui.write(`Pool seqno:         ${state.poolSeqno}`);
    ui.write(`Jetton wallet:      ${state.poolJettonWallet?.toString() ?? 'unknown — TEP-89 unanswered, deposits refused'}`);
    ui.write('');
    ui.write(`Buy-in:             ${tokens(config.buyIn)}`);
    ui.write(`Pot:                ${tokens(state.pot)} (sponsor ${tokens(state.sponsorDeposited)})`);
    ui.write(`Participants:       ${state.participantCount} of ${config.minParticipants}–${config.maxParticipants}`);
    ui.write(`Whitelist:          ${config.whitelistEnabled ? `on, ${config.whitelist?.size ?? 0} address(es)` : 'off'}`);
    ui.write('');
    ui.write(`Registration until: ${at(config.registrationDeadline)}`);
    ui.write(`Starts:             ${at(config.startsAt)}`);
    ui.write(`Ends:               ${at(config.endsAt)}`);
    ui.write(`Oracle deadline:    ${config.oracleDeadline} seconds after the end`);
    ui.write(`Quarantine:         ${config.quarantinePeriod} seconds after the score`);
    ui.write('');
    const rules = config.gameRules;
    ui.write(`Games counted:      first ${rules.gameLimit} ${nameOf(PerfType, rules.perfType).toLowerCase()} games`);
    ui.write(`Clock:              ${rules.clockInitial}+${rules.clockIncrement}`);
    ui.write(`Rating corridor:    ${rules.minRating}–${rules.maxRating}, drop at most ${rules.maxRatingDrop}`);
    ui.write('');
    ui.write(`Oracle address:     ${config.oracleAddress.toString()}`);
    ui.write(`Oracle public key:  ${config.oraclePublicKey.toString(16).padStart(64, '0')}`);

    if (participants.size > 0) {
        ui.write('');
        ui.write(`Roster (${participants.size}):`);
        for (const seat of participants.keys()) {
            const entry = participants.get(seat)!;
            const flags = [
                entry.scoreReported ? 'scored' : 'awaiting score',
                entry.disqualified ? 'disqualified' : null,
                entry.claimed ? 'claimed' : null,
            ].filter(Boolean);
            ui.write(
                `  ${seat.toString()}  paid ${tokens(entry.buyInPaid)}  ${entry.scorePoints} points  ${flags.join(', ')}`,
            );
        }
    }
}

/** Six decimals, printed without floating point so a buy-in never reads as 9.999999. */
function tokens(units: bigint): string {
    return `${units / 1_000_000n}.${(units % 1_000_000n).toString().padStart(6, '0')} tUSDT`;
}

function at(unix: number): string {
    return unix === 0 ? 'not set' : `${new Date(unix * 1000).toISOString().replace('T', ' ').slice(0, 16)} UTC`;
}

function nameOf(names: Record<string, number>, value: number): string {
    return Object.entries(names).find(([, candidate]) => candidate === value)?.[0] ?? `unknown (${value})`;
}
