// Deploys Challenge Pools and holds the parts of their configuration that a creator is
// not allowed to choose.
//
// A pool could be deployed straight from a user's wallet — the address is a hash of the
// initial state either way. The factory exists so that "this pool runs the canonical code,
// under the oracle the protocol currently names, with a quarantine no shorter than policy
// allows" is verifiable from the address alone, rather than from an explorer and trust.

import "errors"
import "params"
import "storage"
import "messages"

contract PoolFactory {
    incomingMessages: AllowedMessageToFactory
    storage: FactoryStorage
}

type AllowedMessageToFactory =
    | CreatePool
    | SetOracle
    | SetPoolCode
    | SetFactoryAdmin

fun onInternalMessage(in: InMessage) {
    val msg = lazy AllowedMessageToFactory.fromSlice(in.body);

    match (msg) {
        CreatePool => {
            var storage = FactoryStorage.load();
            val terms = msg.terms.load();

            // Policy the creator cannot opt out of. Lichess asks for at least 72 hours
            // between a result and a payout because its cheat detection is not instant;
            // a testnet factory sets this to zero so a demo does not take three days.
            assert (terms.quarantinePeriod >= storage.minQuarantinePeriod) throw ERR_QUARANTINE_TOO_SHORT;

            val config: PoolConfig = {
                oracle: storage.oracle,
                gameRules: terms.gameRules,
                jettonMasterAddress: storage.jettonMasterAddress,
                buyIn: terms.buyIn,
                minParticipants: terms.minParticipants,
                maxParticipants: terms.maxParticipants,
                registrationDeadline: terms.registrationDeadline,
                startsAt: terms.startsAt,
                endsAt: terms.endsAt,
                oracleDeadline: terms.oracleDeadline,
                quarantinePeriod: terms.quarantinePeriod,
                whitelistEnabled: terms.whitelistEnabled,
                whitelist: terms.whitelist,
            };

            storage.poolsCreated += 1;
            storage.save();

            // The creator picks the seqno, so a client can derive the pool address before
            // the pool exists. Reusing one is harmless: the deploy lands on the pool that
            // is already there, which refuses a second InitPool.
            val deployMsg = createMessage({
                bounce: BounceMode.Only256BitsOfBody,
                dest: calcDeployedPool(contract.getAddress(), in.senderAddress, msg.poolSeqno, storage.poolCode),
                value: 0,
                body: InitPool {
                    queryId: msg.queryId,
                    config: config.toCell(),
                }
            });
            deployMsg.send(SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE);
        }

        SetOracle => {
            var storage = FactoryStorage.load();
            assert (in.senderAddress == storage.adminAddress) throw ERR_NOT_FROM_ADMIN;
            // Only affects pools created from now on: every pool keeps the snapshot it was
            // born with, so nobody's rules change after they have paid.
            storage.oracle = msg.oracle;
            storage.save();
        }

        SetPoolCode => {
            var storage = FactoryStorage.load();
            assert (in.senderAddress == storage.adminAddress) throw ERR_NOT_FROM_ADMIN;
            // Existing pools are untouched — this is not an upgrade mechanism, it only
            // changes what the next pool is deployed from.
            storage.poolCode = msg.poolCode;
            storage.save();
        }

        SetFactoryAdmin => {
            var storage = FactoryStorage.load();
            assert (in.senderAddress == storage.adminAddress) throw ERR_NOT_FROM_ADMIN;
            storage.adminAddress = msg.newAdminAddress;
            storage.save();
        }

        else => {
            assert (in.body.isEmpty()) throw ERR_WRONG_STATE
        }
    }
}

struct FactoryDataReply {
    adminAddress: address
    jettonMasterAddress: address
    poolsCreated: uint32
    minQuarantinePeriod: uint32
    oracleAddress: address
    oraclePublicKey: uint256
    poolCode: cell
}

get fun get_factory_data(): FactoryDataReply {
    val storage = FactoryStorage.load();
    val oracle = storage.oracle.load();

    return {
        adminAddress: storage.adminAddress,
        jettonMasterAddress: storage.jettonMasterAddress,
        poolsCreated: storage.poolsCreated,
        minQuarantinePeriod: storage.minQuarantinePeriod,
        oracleAddress: oracle.oracleAddress,
        oraclePublicKey: oracle.oraclePublicKey,
        poolCode: storage.poolCode,
    }
}

/// Lets a client show a pool's address before it is created, and lets anyone enumerate a
/// creator's pools without an indexer.
get fun get_pool_address(creatorAddress: address, poolSeqno: uint32): address {
    val storage = FactoryStorage.load();
    return calcDeployedPool(contract.getAddress(), creatorAddress, poolSeqno, storage.poolCode).calculateAddress()
}
