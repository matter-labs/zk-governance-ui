import { l1MessengerEventAbi, l2GovernorAbi, upgradeHandlerAbi } from "@/common/abis";
import { fromAbi, upgradeProposalId } from "@/common/proposal";
import {
  type Address,
  type Hex,
  type PublicClient,
  decodeFunctionData,
  decodeEventLog,
  isAddressEqual,
  keccak256,
} from "viem";
import { getL1BatchBlockRange } from "viem/zksync";
import { getLogs } from "../logs";
import { topicOf } from "./common";

export const L1_MESSENGER: Address = "0x0000000000000000000000000000000000008008";

/**
 * Where startUpgrade's proof put the upgrade's message: its L2 batch and its transaction's place in
 * that batch (both in the leaf L1 checked).
 */
export type UpgradeMessagePlace = { batch: number; tx: number };

/** The place a startUpgrade call proved; null for any other call, or one for another proposal. */
export function upgradeMessagePlace(data: Hex, id: Hex): UpgradeMessagePlace | null {
  try {
    const decoded = decodeFunctionData({ abi: upgradeHandlerAbi, data });
    if (decoded.functionName !== "startUpgrade") return null;
    if (upgradeProposalId(fromAbi(decoded.args[4])).toLowerCase() !== id.toLowerCase()) return null;
    const batch = decoded.args[0];
    if (batch <= 0n || batch > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return { batch: Number(batch), tx: decoded.args[2] };
  } catch {
    return null;
  }
}

/**
 * Whether `receipt` is the transaction at `place`, the one startUpgrade proved a message of: then
 * that message's sender was checked on L1, whatever L2_PROTOCOL_GOVERNOR has become since. Null when
 * the receipt does not say where it is (Era's l1BatchNumber and l1BatchTxIndex).
 */
export function isAtPlace(receipt: unknown, place: UpgradeMessagePlace): boolean | null {
  const { l1BatchNumber, l1BatchTxIndex } = receipt as {
    l1BatchNumber?: bigint | null;
    l1BatchTxIndex?: bigint | null;
  };
  if (typeof l1BatchNumber !== "bigint" || typeof l1BatchTxIndex !== "bigint") return null;
  return l1BatchNumber === BigInt(place.batch) && l1BatchTxIndex === BigInt(place.tx);
}

/**
 * Correlate a message and governor execution within the exact batch referenced by L1: the message
 * of the transaction at `place`. When a receipt does not say where it is, only a message from
 * `sender` (the handler's L2_PROTOCOL_GOVERNOR when startUpgrade ran, read then) counts.
 */
export async function findL2ProposalInBatch(
  client: PublicClient,
  id: Hex,
  governor: Address,
  place: UpgradeMessagePlace,
  sender: () => Promise<Address>
) {
  const range = await getL1BatchBlockRange(client as Parameters<typeof getL1BatchBlockRange>[0], {
    l1BatchNumber: place.batch,
  });
  if (!range || !range.every(Number.isSafeInteger) || range[0] < 0 || range[1] < range[0])
    return null;
  const [from, to] = range.map(BigInt) as [bigint, bigint];
  const messages = await getLogs(
    client,
    {
      address: L1_MESSENGER,
      // The sender is the governor's timelock; bind the governor using its execution event.
      topics: [topicOf(l1MessengerEventAbi, "L1MessageSent"), null, id],
    },
    from,
    to,
    { safeHead: -1n }
  );
  for (const message of messages) {
    const decoded = decodeEventLog({
      abi: l1MessengerEventAbi,
      eventName: "L1MessageSent",
      data: message.data,
      topics: message.topics,
    });
    if (
      keccak256(decoded.args._message).toLowerCase() !== id.toLowerCase() ||
      !message.transactionHash
    )
      continue;
    const receipt = await client.getTransactionReceipt({ hash: message.transactionHash });
    if (receipt.status !== "success" || receipt.blockNumber < from || receipt.blockNumber > to)
      continue;
    // Another transaction's message, or another contract's sendToL1 of the same body, is not the
    // message startUpgrade proved.
    const proven = isAtPlace(receipt, place);
    if (proven === false) continue;
    if (proven === null && !isAddressEqual(decoded.args._sender, await sender())) continue;
    if (
      !receipt.logs.some(
        (log) =>
          isAddressEqual(log.address, L1_MESSENGER) &&
          log.data === message.data &&
          log.topics[0] === message.topics[0] &&
          log.topics[1] === message.topics[1] &&
          log.topics[2] === message.topics[2]
      )
    )
      continue;
    for (const log of receipt.logs) {
      if (
        !isAddressEqual(log.address, governor) ||
        log.topics[0] !== topicOf(l2GovernorAbi, "ProposalExecuted")
      )
        continue;
      const { args } = decodeEventLog({
        abi: l2GovernorAbi,
        eventName: "ProposalExecuted",
        data: log.data,
        topics: log.topics,
      });
      return {
        governor,
        proposalId: args.proposalId.toString(),
        executedTx: message.transactionHash,
      };
    }
  }
  return null;
}
