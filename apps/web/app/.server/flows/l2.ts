import { l1MessengerEventAbi, l2GovernorAbi, upgradeHandlerAbi } from "@/common/abis";
import type { L2Proposal } from "@/common/execution";
import { proposalSummary, proposalTitle } from "@/common/proposal-title";
import { STARTABLE_DAYS } from "@/common/startable";
import {
  type Address,
  type Hex,
  type Log,
  type PublicClient,
  decodeEventLog,
  encodeAbiParameters,
  getAddress,
  isAddressEqual,
  isHex,
  keccak256,
  numberToHex,
  toHex,
} from "viem";
import { getLogProof } from "viem/zksync";
import { FOREVER, cached, cachedUntil } from "../cache";
import {
  ERA_PAGE_MAX_AGE_MS,
  type L2GovernorEvent,
  eventsInWindow,
  isIndexedL2Governor,
  l2GovernorIndex,
  l2IndexHead,
} from "../chain/l2-index";
import { findBlockByTimestamp, getLogs } from "../logs";
import { type L2Head, l1, l2, network, servedHead } from "../rpc";
import { callTo, hasArchiveState, topicOf } from "./common";
import {
  L1_MESSENGER,
  type UpgradeMessagePlace,
  findL2ProposalInBatch,
  isAtPlace,
  upgradeMessagePlace,
} from "./l2-batch";

// ZKsync Era side of governance: the protocol governor whose executed proposals start L1 upgrades.
// Its logs come from the L2 governor log index while it is the pinned one; a governor replaced
// through env, or any while Era lacks the 'finalized' tag, is scanned on demand. Results near the
// head are never cached for good. (The Token and GovOps governors are not read: since ZIP-19 the
// ZK Foundation vetoes their proposals with its own Safe on Era, nothing signed on L1.)

const DAY = 86_400n;
// An upgrade's L2 execution, before its L1 creation (legacy discovery).
const DISCOVERY_WINDOW = 21n * DAY;
// How long a miss is kept when the upgrade's sender was guessed (the node keeps no state where
// startUpgrade ran): as long as the node's answer that it keeps none (hasArchiveState).
const GUESSED_MISS_MS = 10 * 60_000;
// A proposal's state() read at an Era head is served while that head is (4 s).
const STATE_TTL_MS = 4_000;

// IGovernor.ProposalState
export const L2_PROPOSAL_STATES = [
  "Pending",
  "Active",
  "Canceled",
  "Defeated",
  "Succeeded",
  "Queued",
  "Expired",
  "Executed",
] as const;
export type L2ProposalStateName = (typeof L2_PROPOSAL_STATES)[number];

export type L2GovernorKind = "protocol";

export async function knownGovernors(): Promise<
  { kind: L2GovernorKind; name: string; address: Address }[]
> {
  const { l2Governors } = await network();
  return [
    { kind: "protocol" as const, name: "ZkProtocolGovernor", address: l2Governors.protocol },
  ].filter(
    (g): g is { kind: L2GovernorKind; name: string; address: Address } => g.address !== null
  );
}

// ---- governors that are not indexed: on-demand scans ----

async function l2Head(client: PublicClient) {
  return cached("l2-head", 4_000, () => client.getBlock({ blockTag: "latest" }));
}

async function l2BlockAt(client: PublicClient, timestamp: bigint) {
  const head = await l2Head(client);
  if (timestamp >= head.timestamp) return head.number;
  return findBlockByTimestamp(client, timestamp, 1n, head.number, {
    key: "l2",
    safeHead: head.number - 1_000n,
  });
}

/** `name` logs of `governor` in [from block, head] (scanned on demand, never cached). */
async function scanWindow(
  client: PublicClient,
  governor: Address,
  name: "ProposalCreated" | "ProposalExecuted",
  since: bigint
) {
  const head = await l2Head(client);
  const from = await l2BlockAt(client, head.timestamp - since);
  return getLogs(
    client,
    { address: governor, topics: [topicOf(l2GovernorAbi, name)] },
    from,
    head.number,
    { safeHead: -1n }
  );
}

// ---- proposals ----

export type L2ProposalView = L2Proposal & {
  governor: Address;
  governorName: string | null;
  proposalId: string;
  proposer: Address;
  state: L2ProposalStateName | null;
  voteStart: string;
  voteEnd: string;
  // hashProposal recomputed locally: must equal the id.
  idMatchesLocal: boolean;
  createdTx: Hex;
};

function hashL2Proposal(p: L2Proposal): bigint {
  return BigInt(
    keccak256(
      encodeAbiParameters(
        [{ type: "address[]" }, { type: "uint256[]" }, { type: "bytes[]" }, { type: "bytes32" }],
        [p.targets, p.values.map(BigInt), p.calldatas, keccak256(toHex(p.description))]
      )
    )
  );
}

type CreatedLog = Pick<Log, "data" | "topics" | "transactionHash" | "blockHash" | "logIndex">;

type Created = {
  proposal: L2Proposal;
  proposalId: bigint;
  proposer: Address;
  voteStart: bigint;
  voteEnd: bigint;
  localId: bigint;
  createdTx: Hex;
};

function decodeCreated(log: CreatedLog): Created {
  const { args } = decodeEventLog({
    abi: l2GovernorAbi,
    eventName: "ProposalCreated",
    data: log.data,
    topics: log.topics as [Hex, ...Hex[]],
  });
  const proposal: L2Proposal = {
    targets: args.targets.map((t) => getAddress(t)),
    values: args.values.map((v) => v.toString()),
    calldatas: [...args.calldatas],
    description: args.description,
  };
  return {
    proposal,
    proposalId: args.proposalId,
    proposer: getAddress(args.proposer),
    voteStart: args.voteStart,
    voteEnd: args.voteEnd,
    localId: hashL2Proposal(proposal),
    createdTx: log.transactionHash as Hex,
  };
}

/** decodeCreated, once per log: a block hash and a log index name one log for good. */
function createdOf(log: CreatedLog): Promise<Created> {
  if (!isHex(log.blockHash) || typeof log.logIndex !== "number")
    return Promise.resolve(decodeCreated(log));
  return cached(`l2-created:${log.blockHash.toLowerCase()}:${log.logIndex}`, FOREVER, async () =>
    decodeCreated(log)
  );
}

/** A log `fromLastRun` (not read in this run yet) is decoded for this answer only, never kept. */
async function viewOf(
  client: PublicClient,
  governor: Address,
  log: CreatedLog,
  at: L2Head | null,
  { fromLastRun = false, page = false }: { fromLastRun?: boolean; page?: boolean } = {}
): Promise<L2ProposalView> {
  const created = fromLastRun ? decodeCreated(log) : await createdOf(log);
  const readState = () =>
    client
      .readContract({
        address: governor,
        abi: l2GovernorAbi,
        functionName: "state",
        args: [created.proposalId],
      })
      // null only for a value outside IGovernor.ProposalState. A failed read fails the caller
      // (viem reports Era's code-3 revert and -32603 alike, so no failure here is an answer).
      .then((s) => L2_PROPOSAL_STATES[s] ?? null);
  const [state, governorName] = await Promise.all([
    at
      ? cached(
          // A page's read is kept apart from JSON's, for as long as pages answer at that head.
          `l2-state${page ? "-page" : ""}:${governor.toLowerCase()}:${created.proposalId}:${at.head.hash}`,
          page ? ERA_PAGE_MAX_AGE_MS : STATE_TTL_MS,
          readState
        )
      : readState(),
    knownGovernors().then(
      (gs) => gs.find((g) => isAddressEqual(g.address, governor))?.name ?? null
    ),
  ]);
  return {
    ...created.proposal,
    governor,
    governorName,
    proposalId: created.proposalId.toString(),
    proposer: created.proposer,
    state,
    voteStart: created.voteStart.toString(),
    voteEnd: created.voteEnd.toString(),
    idMatchesLocal: created.localId === created.proposalId,
    createdTx: created.createdTx,
  };
}

export const eraHeadOf = (at: L2Head | null) =>
  at && { number: at.head.number.toString(), readAt: new Date(at.answeredAt).toISOString() };

/** A specific L2 proposal's content, from its ProposalCreated log, with its state read now. */
export async function getL2Proposal(
  governor: Address,
  proposalId: bigint,
  options: { page?: boolean } = {}
): Promise<L2ProposalView | null> {
  return (await getL2ProposalAnswer(governor, proposalId, options)).proposal;
}

export async function getL2ProposalAnswer(
  governor: Address,
  proposalId: bigint,
  { page = false }: { page?: boolean } = {}
): Promise<{
  proposal: L2ProposalView | null;
  eraHead: { number: string; readAt: string } | null;
}> {
  const client = await l2();
  if (!client) return { proposal: null, eraHead: null };
  const net = await network();
  const at = isIndexedL2Governor(net, governor) ? await l2IndexHead(net, { page }) : null;
  if (at) {
    // The index holds every ProposalCreated of this governor up to the head: none for this id
    // means the governor has no such proposal, unless the Era RPC's log history is incomplete.
    const { head, events, historyMissing } = await l2GovernorIndex().read({ head: at });
    const event = events.find(
      (e) =>
        e.eventName === "ProposalCreated" &&
        isAddressEqual(e.governor, governor) &&
        e.proposalId === proposalId
    );
    if (!event && historyMissing !== null)
      throw new Error(
        `The ZKsync Era RPC returned no governor log at block ${historyMissing}, where they start: its log history is incomplete, so the proposal not being in it is no answer`
      );
    return {
      proposal: event ? await viewOf(client, governor, event.log, head, { page }) : null,
      eraHead: eraHeadOf(head),
    };
  }
  // Not indexed: found from its on-chain snapshot time.
  const proposal = await cached(`l2-proposal:${governor}:${proposalId}`, 5 * 60_000, async () => {
    const [snapshot, votingDelay] = await Promise.all([
      client.readContract({
        address: governor,
        abi: l2GovernorAbi,
        functionName: "proposalSnapshot",
        args: [proposalId],
      }),
      client.readContract({ address: governor, abi: l2GovernorAbi, functionName: "votingDelay" }),
    ]);
    if (snapshot === 0n) return null;
    // Created at snapshot - votingDelay, unless the delay changed since; widen the window for that.
    const from = await l2BlockAt(client, snapshot - votingDelay - 7n * DAY);
    const to = await l2BlockAt(client, snapshot);
    const logs = await getLogs(
      client,
      { address: governor, topics: [topicOf(l2GovernorAbi, "ProposalCreated")] },
      from,
      to,
      { safeHead: -1n }
    );
    // Only the matching proposal is read: another's failed state() read must not fail this one.
    const log = logs.find(
      (l) =>
        decodeEventLog({
          abi: l2GovernorAbi,
          eventName: "ProposalCreated",
          data: l.data,
          topics: l.topics,
        }).args.proposalId === proposalId
    );
    return log ? viewOf(client, governor, log, null) : null;
  });
  return { proposal, eraHead: null };
}

async function executedFromIndex(
  governor: Address,
  at: L2Head,
  since: bigint,
  until?: bigint
): Promise<L2GovernorEvent[]> {
  const { events } = await l2GovernorIndex().read({ head: at });
  const executed = events.filter(
    (e) => e.eventName === "ProposalExecuted" && isAddressEqual(e.governor, governor)
  );
  return eventsInWindow(executed, since, until);
}

/**
 * ZkProtocolGovernor proposal whose L2 → L1 message is the upgrade `l1Id` (for the Tally link),
 * with its title: the first line of its description (null when it cannot be read now).
 */
export async function findL2ProposalForUpgrade(
  l1Id: Hex,
  creationTimestamp: number,
  options: {
    startedTxHash?: Hex;
    startedBlock?: bigint;
    strategy?: "batch" | "legacy";
    page?: boolean;
  } = {}
) {
  const match = await matchL2ProposalForUpgrade(l1Id, creationTimestamp, options);
  if (!match) return null;
  const description = await l2ProposalDescription(match.governor, BigInt(match.proposalId), {
    page: options.page,
  }).catch(() => null);
  return {
    ...match,
    title: description === null ? null : proposalTitle(description),
    summary: description === null ? null : proposalSummary(description),
  };
}

/**
 * From its ProposalCreated log: the index's when the governor is indexed, else read for it. A page
 * reads the index at Era's head as pages keep it (ERA_PAGE_MAX_AGE_MS), JSON at the newest.
 */
export async function l2ProposalTitle(
  governor: Address,
  proposalId: bigint,
  { page = false }: { page?: boolean } = {}
): Promise<string | null> {
  const description = await l2ProposalDescription(governor, proposalId, { page });
  return description === null ? null : proposalTitle(description);
}

async function l2ProposalDescription(
  governor: Address,
  proposalId: bigint,
  { page = false }: { page?: boolean } = {}
): Promise<string | null> {
  const net = await network();
  const at = isIndexedL2Governor(net, governor) ? await l2IndexHead(net, { page }) : null;
  if (!at) return (await getL2Proposal(governor, proposalId))?.description ?? null;
  const { events } = await l2GovernorIndex().read({ head: at });
  const event = events.find(
    (e) =>
      e.eventName === "ProposalCreated" &&
      isAddressEqual(e.governor, governor) &&
      e.proposalId === proposalId
  );
  return event ? (await createdOf(event.log)).proposal.description : null;
}

/** When an Era transaction was included: its block's time (seconds). */
export async function l2TxTime(txHash: Hex): Promise<number | null> {
  const client = await l2();
  if (!client) return null;
  return cached(`l2-tx-time:${txHash.toLowerCase()}`, 10 * 60_000, async () => {
    const receipt = await client.getTransactionReceipt({ hash: txHash });
    return Number((await client.getBlock({ blockNumber: receipt.blockNumber })).timestamp);
  });
}

async function matchL2ProposalForUpgrade(
  l1Id: Hex,
  creationTimestamp: number,
  {
    startedTxHash,
    startedBlock,
    strategy = "batch",
  }: { startedTxHash?: Hex; startedBlock?: bigint; strategy?: "batch" | "legacy" } = {}
) {
  const client = await l2();
  const net = await network();
  const { l2Governors, isDevNode, upgradeHandler } = net;
  if (!client || !l2Governors.protocol) return null;
  const governor = l2Governors.protocol;
  // Found once and kept; on a dev node (rewound at will, which /resources/refresh follows) for a
  // minute, as pages read Era. A miss on a guessed sender is tried again after GUESSED_MISS_MS.
  return cachedUntil(`l2-for-upgrade:${strategy}:${l1Id}`, async () => {
    // Where startUpgrade's proof put the message: the transaction there is the upgrade's, its
    // sender checked on L1. Null when the start call cannot be read (a contract other than a Safe
    // sent it): then the sender is read instead.
    const place = startedTxHash
      ? await startedAt(startedTxHash, upgradeHandler, l1Id).catch(() => null)
      : null;
    // Only a message from it can be the upgrade: read once, when a message's body matches.
    let sender: Promise<{ address: Address; exact: boolean }> | undefined;
    let guessed = false;
    const upgradeSent = async () => {
      sender ??= senderAtStart(upgradeHandler, startedBlock);
      const { address, exact } = await sender;
      if (!exact) guessed = true;
      return address;
    };
    const value = await (async () => {
      if (strategy === "batch" && place) {
        try {
          const match = await findL2ProposalInBatch(client, l1Id, governor, place, upgradeSent);
          if (match) return match;
        } catch {
          // Unsupported RPC methods or unavailable batch history retain the existing discovery path.
        }
      }
      const created = BigInt(creationTimestamp);
      // Executions in the 21 days before the upgrade's creation on L1. (Its own execution was
      // proven on L1 before then, so it is in a block timed before the creation.)
      const at = isIndexedL2Governor(net, governor) ? await l2IndexHead(net) : null;
      const logs: { log: Log; final: boolean }[] = at
        ? await executedFromIndex(governor, at, created - DISCOVERY_WINDOW, created)
        : await windowLogs(client, governor, created);
      for (const { log, final } of logs) {
        // An execution may send several messages: any of them from the upgrade's sender can be
        // this upgrade.
        const { messages, receipt } = await l1MessagesOf(client, log.transactionHash as Hex, final);
        const bodies = messages.filter((m) => keccak256(m.body) === l1Id);
        if (bodies.length === 0) continue;
        // The transaction startUpgrade proved, or else one with a message from its sender.
        const proven = place ? isAtPlace(receipt, place) : null;
        if (proven === false) continue;
        if (proven === null) {
          const from = await upgradeSent();
          if (!bodies.some((m) => isAddressEqual(m.sender, from))) continue;
        }
        const { args } = decodeEventLog({
          abi: l2GovernorAbi,
          eventName: "ProposalExecuted",
          data: log.data,
          topics: log.topics,
        });
        return {
          governor,
          proposalId: args.proposalId.toString(),
          executedTx: log.transactionHash as Hex,
        };
      }
      return null;
    })();
    const ttlMs = isDevNode ? 60_000 : value === null && guessed ? GUESSED_MISS_MS : FOREVER;
    return { value, ttlMs };
  });
}

/** Where the start call put the upgrade's message (see upgradeMessagePlace). */
async function startedAt(
  txHash: Hex,
  handler: Address,
  l1Id: Hex
): Promise<UpgradeMessagePlace | null> {
  const call = await callTo(txHash, handler);
  return call ? upgradeMessagePlace(call.data, l1Id) : null;
}

async function windowLogs(client: PublicClient, governor: Address, created: bigint) {
  const from = await l2BlockAt(client, created - DISCOVERY_WINDOW);
  const to = await l2BlockAt(client, created);
  const logs = await getLogs(
    client,
    { address: governor, topics: [topicOf(l2GovernorAbi, "ProposalExecuted")] },
    from,
    to,
    { safeHead: -1n }
  );
  return logs.map((log) => ({ log, final: false }));
}

/**
 * The one L2 sender whose messages startUpgrade proves: the handler's L2_PROTOCOL_GOVERNOR (the
 * protocol governor's timelock). A withdrawal or another contract's sendToL1 is never an upgrade.
 */
function upgradeSender(handler: Address, at: { blockNumber?: bigint } = {}) {
  return l1.readContract({
    address: handler,
    abi: upgradeHandlerAbi,
    functionName: "L2_PROTOCOL_GOVERNOR",
    ...at,
  });
}

/**
 * The sender startUpgrade checked when it ran in block `startedBlock`: L2_PROTOCOL_GOVERNOR in the
 * state before that block (a handler upgrade may change it later). Without the block, or on a node
 * that keeps no state there, the current one, a guess (`exact` false). Rejects when the node gives
 * no answer.
 */
async function senderAtStart(
  handler: Address,
  startedBlock?: bigint
): Promise<{ address: Address; exact: boolean }> {
  const current = async () => ({ address: await upgradeSender(handler), exact: false });
  if (startedBlock === undefined || startedBlock <= 0n) return current();
  const before = startedBlock - 1n;
  try {
    return { address: await upgradeSender(handler, { blockNumber: before }), exact: true };
  } catch (error) {
    if (await hasArchiveState(handler, before)) throw error;
    return current();
  }
}

/** Kept for good only when the execution is final: its receipt never changes. */
function l1MessagesOf(client: PublicClient, txHash: Hex, final = false) {
  return final
    ? cached(`l2-messages:${txHash.toLowerCase()}`, FOREVER, () => readL1Messages(client, txHash))
    : readL1Messages(client, txHash);
}

/** An L2 → L1 log as Era's receipts list them (zksync formatters on the L2 client). */
type EraL2ToL1Log = { sender: Address; key: Hex; value: Hex };

/**
 * Every message the transaction sent to L1, from any sender, in order. `logIndex` is the message's
 * place among the transaction's L2 → L1 logs, the index zks_getL2ToL1LogProof takes (null when the
 * receipt lists L2 → L1 logs but not this message's). L1Messenger.sendToL1 makes one log per
 * message: from the messenger, keyed by the message's sender, valued by its hash.
 */
async function readL1Messages(client: PublicClient, txHash: Hex) {
  const receipt = await client.getTransactionReceipt({ hash: txHash });
  const l2ToL1Logs = (receipt as { l2ToL1Logs?: readonly EraL2ToL1Log[] }).l2ToL1Logs ?? [];
  const taken = new Set<number>();
  const messages = receipt.logs
    .filter(
      (l) =>
        isAddressEqual(l.address, L1_MESSENGER) &&
        l.topics[0] === topicOf(l1MessengerEventAbi, "L1MessageSent")
    )
    .map((log, position) => {
      const { args } = decodeEventLog({
        abi: l1MessengerEventAbi,
        data: log.data,
        topics: log.topics,
      });
      const sent = { body: args._message, sender: args._sender };
      // A receipt without L2 → L1 logs (an RPC that leaves them out; a message always makes one):
      // the message's place among the messages, its log's index unless the transaction made other
      // L2 → L1 logs before it (0 for a single message, as before the logs were read).
      if (l2ToL1Logs.length === 0) return { ...sent, logIndex: position };
      const hash = keccak256(args._message);
      // The same message sent twice has two logs: each message takes the first one left.
      const index = l2ToL1Logs.findIndex(
        (l, i) =>
          !taken.has(i) &&
          isAddressEqual(l.sender, L1_MESSENGER) &&
          l.value.toLowerCase() === hash.toLowerCase() &&
          BigInt(l.key) === BigInt(args._sender)
      );
      if (index >= 0) taken.add(index);
      return { ...sent, logIndex: index >= 0 ? index : null };
    });
  return { messages, receipt };
}

// Kept once Era has it (it never changes once the batch is sealed), not while it is missing.
// Never rejects.
function logProofOf(client: PublicClient, txHash: Hex, index: number) {
  return cachedUntil(`l2-log-proof:${txHash.toLowerCase()}:${index}`, async () => {
    const proof = await getLogProof(client as never, { txHash, index }).catch(() => null);
    return { value: proof, ttlMs: proof ? FOREVER : 0 };
  });
}

export type NotStartedUpgrade = {
  l2ProposalId: Hex;
  executedTx: Hex;
  /**
   * Which of the execution's upgrade messages this is (from 0), of how many: an execution may send
   * several, each its own upgrade. Only the messages startUpgrade takes count (those from the
   * handler's L2_PROTOCOL_GOVERNOR). Null for what holds for the whole execution.
   */
  message: { index: number; of: number } | null;
} & (
  | {
      ok: true;
      l1ProposalId: Hex;
      data: {
        l2BatchNumber: Hex;
        l2MessageIndex: Hex;
        l2TxNumberInBatch: Hex | null;
        proof: Hex[];
        proposal: Hex;
      };
    }
  | { ok: false; error: string }
);

/**
 * Executed ZkProtocolGovernor proposals whose L1 upgrade has not been started yet, among those
 * executed in the last `days` days. With `page` (never JSON): at the Era head pages answer at,
 * kept for as long as they do.
 */
export async function notStartedUpgrades({
  page = false,
  days = STARTABLE_DAYS,
}: { page?: boolean; days?: number } = {}): Promise<NotStartedUpgrade[]> {
  const client = await l2();
  const net = await network();
  if (!client || !net.l2Governors.protocol) return [];
  const governor = net.l2Governors.protocol;
  const at = isIndexedL2Governor(net, governor) ? await l2IndexHead(net, { page }) : null;
  if (page && at)
    return cached(`startable-page:${days}:${at.head.hash.toLowerCase()}`, ERA_PAGE_MAX_AGE_MS, () =>
      readNotStarted(client, net, governor, at, days)
    );
  return readNotStarted(client, net, governor, at, days);
}

async function readNotStarted(
  client: PublicClient,
  net: Awaited<ReturnType<typeof network>>,
  governor: Address,
  at: L2Head | null,
  days: number
): Promise<NotStartedUpgrade[]> {
  const window = BigInt(days) * DAY;
  const logs: { log: Log; final: boolean }[] = at
    ? await executedFromIndex(governor, at, at.head.timestamp - window)
    : (await scanWindow(client, governor, "ProposalExecuted", window)).map((log) => ({
        log,
        final: false,
      }));
  // Read once, when an execution sent a message: the L1 head requests read at (not asking the
  // node; 'latest' when none is known), and there the one L2 sender whose messages startUpgrade
  // proves, so a message from any other sender is never an upgrade.
  let readOnL1: Promise<{ at: { blockNumber?: bigint }; sender: Address }> | undefined;
  const onL1 = () => {
    readOnL1 ??= (async () => {
      const head = await (servedHead() ?? Promise.resolve(null)).catch(() => null);
      const at: { blockNumber?: bigint } =
        head && !net.isDevNode ? { blockNumber: head.number } : {};
      return { at, sender: await upgradeSender(net.upgradeHandler, at) };
    })();
    return readOnL1;
  };
  const results = await Promise.all(
    logs.map(async ({ log, final }): Promise<NotStartedUpgrade[]> => {
      const { args } = decodeEventLog({
        abi: l2GovernorAbi,
        eventName: "ProposalExecuted",
        data: log.data,
        topics: log.topics,
      });
      const l2ProposalId = numberToHex(args.proposalId);
      const executedTx = log.transactionHash as Hex;
      const { messages: sent, receipt: read } = await l1MessagesOf(client, executedTx, final);
      const none = (error: string): NotStartedUpgrade[] => [
        { l2ProposalId, executedTx, message: null, ok: false, error },
      ];
      if (sent.length === 0) return none("No L2 → L1 message in the execution");
      const { at, sender } = await onL1();
      // A withdrawal or another contract's sendToL1 in the same execution is not an upgrade.
      const messages = sent.filter((m) => isAddressEqual(m.sender, sender));
      if (messages.length === 0)
        return none("No L2 → L1 message from the protocol governor's timelock in the execution");
      // Each message is its own upgrade; one sent twice is listed once.
      const unique = messages
        .map((m, index) => ({ ...m, index, l1ProposalId: keccak256(m.body) }))
        .filter((m, i, all) => all.findIndex((n) => n.l1ProposalId === m.l1ProposalId) === i);
      const states = await Promise.all(
        unique.map((m) =>
          l1.readContract({
            address: net.upgradeHandler,
            abi: upgradeHandlerAbi,
            functionName: "upgradeState",
            args: [m.l1ProposalId],
            ...at,
          })
        )
      );
      const waiting = unique.filter((_, i) => states[i] === 0);
      if (waiting.length === 0) return [];
      // Era receipts carry batch fields (zksync formatters on the L2 client).
      const receipt = read as typeof read & {
        l1BatchNumber: bigint | null;
        l1BatchTxIndex: bigint | null;
      };
      const l2BatchNumber = receipt.l1BatchNumber;
      if (l2BatchNumber === null) return none("Not included in an L1 batch yet");
      return Promise.all(
        waiting.map(async (m): Promise<NotStartedUpgrade> => {
          const about = {
            l2ProposalId,
            executedTx,
            message: { index: m.index, of: messages.length },
          };
          if (m.logIndex === null)
            return {
              ...about,
              ok: false,
              error: "The execution's receipt lists no L2 → L1 log for this message",
            };
          const proof = await logProofOf(client, executedTx, m.logIndex);
          if (!proof) return { ...about, ok: false, error: "L2 → L1 log proof not available yet" };
          return {
            ...about,
            ok: true,
            l1ProposalId: m.l1ProposalId,
            data: {
              l2BatchNumber: numberToHex(l2BatchNumber),
              l2MessageIndex: numberToHex(proof.id),
              l2TxNumberInBatch:
                receipt.l1BatchTxIndex !== null ? numberToHex(receipt.l1BatchTxIndex) : null,
              proof: proof.proof,
              proposal: m.body,
            },
          };
        })
      );
    })
  );
  return results.flat();
}
