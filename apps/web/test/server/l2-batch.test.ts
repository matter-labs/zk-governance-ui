import { l1MessengerEventAbi, l2GovernorAbi, upgradeHandlerAbi } from "@/common/abis";
import { upgradeProposalId } from "@/common/proposal";
import { clearCache } from "@/.server/cache";
import { findL2ProposalInBatch, upgradeMessagePlace, L1_MESSENGER } from "@/.server/flows/l2-batch";
import { findL2ProposalForUpgrade } from "@/.server/flows/l2";
import { RpcError } from "@/.server/chain/jsonrpc";
import {
  type PublicClient,
  type Hex,
  encodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
} from "viem";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({
  logs: [] as unknown[],
  receipt: {} as unknown,
  unsupported: false,
  input: "0x" as Hex,
  request: vi.fn(),
  scans: vi.fn(),
  // The handler's L2_PROTOCOL_GOVERNOR from this block on (else always `governor`): a handler
  // upgrade that moves it to another timelock.
  senderChangedAt: null as bigint | null,
  // No state before this block: reads there fail as a pruned node's do.
  prunedBefore: null as bigint | null,
  senderReads: [] as (bigint | undefined)[],
  devNode: true,
}));
const governor = "0x0000000000000000000000000000000000000001" as const;
const handler = "0x0000000000000000000000000000000000000002" as const;
const txHash = `0x${"ab".repeat(32)}` as Hex;
const proposal = { calls: [], executor: governor, salt: `0x${"cd".repeat(32)}` as Hex };
const id = upgradeProposalId(proposal);
// The handler's L2_PROTOCOL_GOVERNOR: the one sender whose messages startUpgrade proves.
const sender = async () => governor;
// Where the start call below put the message: batch 12, its transaction 0.
const place = { batch: 12, tx: 0 };
vi.mock("@/.server/logs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/.server/logs")>()),
  findBlockByTimestamp: async () => 100n,
  getLogs: async (_client: unknown, filter: { address: string }, from: bigint, to: bigint) => {
    state.scans(filter, from, to);
    return filter.address === L1_MESSENGER
      ? state.logs
      : (state.receipt as { logs: unknown[] }).logs
          .filter((l: any) => l.address === governor)
          .map((l: any) => ({ ...l, transactionHash: txHash }));
  },
}));
const client = {
  request: async (r: unknown) => {
    state.request(r);
    if (state.unsupported) throw new Error("method unavailable");
    return ["0x64", "0x65"];
  },
  getTransactionReceipt: async () => state.receipt,
  getBlock: async () => ({ number: 1000n, timestamp: 100000n }),
} as unknown as PublicClient;
vi.mock("@/.server/rpc", () => ({
  network: async () => ({
    isDevNode: state.devNode,
    upgradeHandler: handler,
    l2Governors: { protocol: governor },
  }),
  l2: async () => client,
  l1: {
    getTransaction: async () => ({ to: handler, input: state.input }),
    readContract: async ({
      functionName,
      blockNumber,
    }: {
      functionName: string;
      blockNumber?: bigint;
    }) => {
      if (functionName !== "L2_PROTOCOL_GOVERNOR") throw new Error(`unexpected ${functionName}`);
      state.senderReads.push(blockNumber);
      if (
        blockNumber !== undefined &&
        state.prunedBefore !== null &&
        blockNumber < state.prunedBefore
      )
        throw new Error("missing trie node");
      const changed =
        state.senderChangedAt !== null &&
        (blockNumber === undefined || blockNumber >= state.senderChangedAt);
      return changed ? handler : governor;
    },
  },
  lanes: () => ({
    call: {
      request: async (method: string, [, block]: [string, Hex]) => {
        if (state.prunedBefore !== null && BigInt(block) < state.prunedBefore)
          throw new RpcError(-32000, "missing trie node", null, "call", method);
        return "0x0";
      },
    },
  }),
}));
function messageLog(body: Hex = "0x1234", from: Hex = governor) {
  return {
    address: L1_MESSENGER,
    transactionHash: txHash,
    topics: encodeEventTopics({
      abi: l1MessengerEventAbi,
      eventName: "L1MessageSent",
      args: { _sender: from, _hash: id },
    }),
    data: encodeAbiParameters([{ type: "bytes" }], [body]),
  };
}
beforeEach(async () => {
  clearCache();
  state.unsupported = false;
  state.senderChangedAt = null;
  state.prunedBefore = null;
  state.senderReads = [];
  state.devNode = true;
  state.request.mockClear();
  state.scans.mockClear();
  state.input = encodeFunctionData({
    abi: upgradeHandlerAbi,
    functionName: "startUpgrade",
    args: [12n, 0n, 0, [], proposal],
  });
  const { encodeUpgradeProposal } = await import("@/common/proposal");
  const message = messageLog(encodeUpgradeProposal(proposal));
  state.logs = [message];
  state.receipt = {
    status: "success",
    blockNumber: 100n,
    logs: [
      message,
      {
        address: governor,
        topics: encodeEventTopics({ abi: l2GovernorAbi, eventName: "ProposalExecuted" }),
        data: encodeAbiParameters([{ type: "uint256" }], [42n]),
      },
    ],
  };
});
afterEach(() => {
  vi.useRealTimers();
});
it("uses only a startUpgrade batch whose proposal recomputes to the requested id", () => {
  expect(upgradeMessagePlace(state.input, id)).toEqual(place);
  expect(upgradeMessagePlace(state.input, txHash)).toBeNull();
  expect(upgradeMessagePlace("0x", id)).toBeNull();
  expect(
    upgradeMessagePlace(
      encodeFunctionData({
        abi: upgradeHandlerAbi,
        functionName: "startUpgrade",
        args: [0n, 0n, 0, [], proposal],
      }),
      id
    )
  ).toBeNull();
});
it("finds the matching message and governor execution within the exact batch", async () => {
  expect(await findL2ProposalInBatch(client, id, governor, place, sender)).toEqual({
    governor,
    proposalId: "42",
    executedTx: txHash,
  });
  expect(state.request).toHaveBeenCalledWith({ method: "zks_getL1BatchBlockRange", params: [12] });
  expect(state.scans.mock.calls[0]?.slice(1)).toEqual([100n, 101n]);
  expect(state.scans.mock.calls[0]?.[0].topics[2]).toBe(id);
});
it("rejects a matching indexed hash with a different message body", async () => {
  state.logs = [messageLog()];
  expect(await findL2ProposalInBatch(client, id, governor, place, sender)).toBeNull();
});
it("rejects a receipt outside the batch and a different executing governor", async () => {
  (state.receipt as any).blockNumber = 102n;
  expect(await findL2ProposalInBatch(client, id, governor, place, sender)).toBeNull();
  (state.receipt as any).blockNumber = 100n;
  expect(await findL2ProposalInBatch(client, id, handler, place, sender)).toBeNull();
});
it("rejects the same body sent to L1 by another sender than the upgrade's", async () => {
  const { encodeUpgradeProposal } = await import("@/common/proposal");
  // A governor execution whose message comes from another contract: not what startUpgrade proved.
  const other = messageLog(encodeUpgradeProposal(proposal), handler);
  state.logs = [other];
  (state.receipt as { logs: unknown[] }).logs[0] = other;
  expect(await findL2ProposalInBatch(client, id, governor, place, sender)).toBeNull();
  // Nor on the discovery path, where it was the only execution.
  expect(await findL2ProposalForUpgrade(id, 1000, { startedTxHash: txHash })).toBeNull();
});
it("uses the previous discovery path when the batch RPC is unsupported", async () => {
  state.unsupported = true;
  expect(await findL2ProposalForUpgrade(id, 1000, { startedTxHash: txHash })).toEqual({
    governor,
    proposalId: "42",
    executedTx: txHash,
    title: null,
    summary: null,
  });
  expect(state.scans.mock.calls.some(([filter]) => filter.address === governor)).toBe(true);
});

it("falls back when the exact batch contains no matching message", async () => {
  state.logs = [];
  expect(await findL2ProposalForUpgrade(id, 1000, { startedTxHash: txHash })).toEqual({
    governor,
    proposalId: "42",
    executedTx: txHash,
    title: null,
    summary: null,
  });
  expect(state.scans.mock.calls.some(([filter]) => filter.address === governor)).toBe(true);
});

it("does not trust batch metadata from a start call for another proposal", async () => {
  state.input = encodeFunctionData({
    abi: upgradeHandlerAbi,
    functionName: "startUpgrade",
    args: [12n, 0n, 0, [], { ...proposal, salt: txHash }],
  });
  expect(await findL2ProposalForUpgrade(id, 1000, { startedTxHash: txHash })).toEqual({
    governor,
    proposalId: "42",
    executedTx: txHash,
    title: null,
    summary: null,
  });
  expect(state.request).not.toHaveBeenCalled();
});

it("takes the sender startUpgrade checked, not one a later handler upgrade set", async () => {
  // Started in block 400; the handler moved L2_PROTOCOL_GOVERNOR to another timelock in block 500.
  state.senderChangedAt = 500n;
  const found = {
    governor,
    proposalId: "42",
    executedTx: txHash,
    title: null,
    summary: null,
  };
  expect(
    await findL2ProposalForUpgrade(id, 1000, { startedTxHash: txHash, startedBlock: 400n })
  ).toEqual(found);
  // Read in the state the start transaction ran on.
  expect(state.senderReads).toEqual([399n]);
  // On the discovery path too.
  clearCache();
  state.unsupported = true;
  expect(
    await findL2ProposalForUpgrade(id, 1000, { startedTxHash: txHash, startedBlock: 400n })
  ).toEqual(found);
  // The current sender alone is not this upgrade's.
  clearCache();
  expect(await findL2ProposalForUpgrade(id, 1000, { startedTxHash: txHash })).toBeNull();
});

it("takes the current sender on a node without state at the start", async () => {
  state.prunedBefore = 450n;
  expect(
    await findL2ProposalForUpgrade(id, 1000, { startedTxHash: txHash, startedBlock: 400n })
  ).toEqual({ governor, proposalId: "42", executedTx: txHash, title: null, summary: null });
  expect(state.senderReads).toEqual([399n, undefined]);
});

/** The test's execution receipt, at a place in an L1 batch as Era's receipts say. */
function placeReceipt(batch: bigint, tx: bigint) {
  Object.assign(state.receipt as object, { l1BatchNumber: batch, l1BatchTxIndex: tx });
}
const found = { governor, proposalId: "42", executedTx: txHash, title: null, summary: null };

it("takes the transaction startUpgrade proved without its sender on a node without state there", async () => {
  // Started in block 400; the handler moved L2_PROTOCOL_GOVERNOR to another timelock in block 420;
  // the node keeps no state before block 450.
  state.senderChangedAt = 420n;
  state.prunedBefore = 450n;
  placeReceipt(12n, 0n);
  const options = { startedTxHash: txHash, startedBlock: 400n };
  expect(await findL2ProposalForUpgrade(id, 1000, options)).toEqual(found);
  // L1 checked the sender of the message at that place: it is not read.
  expect(state.senderReads).toEqual([]);
  // On the discovery path too.
  clearCache();
  state.unsupported = true;
  expect(await findL2ProposalForUpgrade(id, 1000, options)).toEqual(found);
  expect(state.senderReads).toEqual([]);
});

it("never takes a message at another place than the one startUpgrade proved", async () => {
  // The same body from the upgrade's sender, in the batch's next transaction: not the one proven.
  placeReceipt(12n, 1n);
  const options = { startedTxHash: txHash, startedBlock: 400n };
  expect(await findL2ProposalForUpgrade(id, 1000, options)).toBeNull();
  placeReceipt(13n, 0n);
  clearCache();
  state.unsupported = true;
  expect(await findL2ProposalForUpgrade(id, 1000, options)).toBeNull();
  expect(state.senderReads).toEqual([]);
});

it("tries again later a miss on a sender guessed on a node without state at the start", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  state.devNode = false;
  state.senderChangedAt = 420n;
  state.prunedBefore = 450n;
  // A receipt that does not say where it is: only the sender can tell, and here it is guessed.
  const options = { startedTxHash: txHash, startedBlock: 400n };
  expect(await findL2ProposalForUpgrade(id, 1000, options)).toBeNull();
  expect(state.senderReads).toEqual([399n, undefined]);
  // The node (or the next behind the same URL) keeps that state now.
  state.prunedBefore = null;
  expect(await findL2ProposalForUpgrade(id, 1000, options)).toBeNull();
  vi.setSystemTime(Date.now() + 10 * 60_000 + 1);
  expect(await findL2ProposalForUpgrade(id, 1000, options)).toEqual(found);
  expect(state.senderReads).toEqual([399n, undefined, 399n]);
  // A miss on the sender read where startUpgrade ran is an answer, kept for good.
  state.input = encodeFunctionData({
    abi: upgradeHandlerAbi,
    functionName: "startUpgrade",
    args: [12n, 0n, 0, [], { ...proposal, salt: txHash }],
  });
  const other = upgradeProposalId({ ...proposal, salt: txHash });
  expect(await findL2ProposalForUpgrade(other, 1000, options)).toBeNull();
  vi.setSystemTime(Date.now() + 365 * 24 * 60 * 60_000);
  state.scans.mockClear();
  expect(await findL2ProposalForUpgrade(other, 1000, options)).toBeNull();
  expect(state.scans).not.toHaveBeenCalled();
});
