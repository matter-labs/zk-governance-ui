import {
  type PayloadCheck,
  checkEmergencyPayload,
  checkForPage,
  upgradeProposalId,
} from "@/common/proposal";
import { ChainContext } from "@/components/governance-context";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import "@testing-library/jest-dom";
import { RouterProvider, createHashRouter, defer } from "react-router-dom";
import { type Hex, getAddress } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";

// An emergency upgrade's page says "The payload hashes to this id" only for the id on screen. The
// single-file build keeps the page mounted when only the id in the URL fragment changes: a payload
// checked against one id must not carry over to the next, and the page's warnings and the Execute
// section must read as for an id nothing was checked against.

// As the single-file build runs it (standalone/vite.config.ts): Remix's client APIs from React
// Router's data router.
vi.mock("@remix-run/react", () => import("../../standalone/shims/remix-react"));
// The pages' server modules (the loader below stands in for the page's own).
vi.mock("@/.server/flows/emergency", () => ({ loadEmergencyUpgrade: vi.fn() }));
vi.mock("@/.server/flows/common", () => ({ freshAfter: vi.fn() }));
vi.mock("@/.server/governance", () => ({ governance: vi.fn() }));
vi.mock("@/.server/signatures", () => ({ simulate: vi.fn() }));
// The signing review, reduced to the caution the page hands it; the sets' cards to nothing.
vi.mock("@/components/verification/your-signature", () => ({
  YourSignature: ({ caution }: { caution: ReactNode }) => (
    <div data-testid="your-signature">{caution}</div>
  ),
}));
vi.mock("@/components/verification/signature-set", () => ({
  ApprovalGroups: ({ children }: { children: ReactNode }) => <>{children}</>,
  SignatureSetCard: () => null,
}));

const { default: EmergencyPage } = await import("@/routes/app/emergency/$id/_route");

const BOARD = getAddress("0xECE8e30bFc92c2A8e11e6cb2e17B70868572E3f6");
const OTHER_BOARD = getAddress("0x00000000000000000000000000000000000000b0");
const TARGET = getAddress("0x00000000000000000000000000000000000000aa");
const payload = (data: Hex, salt: Hex) => ({ salt, calls: [{ target: TARGET, value: "0", data }] });
const PAYLOAD_A = payload("0x1234", `0x${"11".repeat(32)}`);
const PAYLOAD_B = payload("0x5678", `0x${"22".repeat(32)}`);
const idOf = (p: typeof PAYLOAD_A, executor: Hex = BOARD) =>
  upgradeProposalId({ ...p, executor: getAddress(executor) });
const ID_A = idOf(PAYLOAD_A);
const ID_B = idOf(PAYLOAD_B);

const CHAIN = {
  chainId: 1,
  label: "Ethereum Mainnet",
  isDevNode: false,
  explorerUrl: "https://etherscan.io",
  l2ExplorerUrl: null,
};
const governance = {
  network: { name: "mainnet", label: "Ethereum Mainnet", chainId: 1 },
  upgradeHandler: getAddress("0xE30Dca3047B37dc7d88849dE4A4Dc07937ad5Ab3"),
  emergencyUpgradeBoard: { address: BOARD },
};
// Not executed, nobody has signed: neither group meets its threshold.
const role = (key: string) => ({
  key,
  title: key,
  set: { valid: [], members: [{ status: "missing" }], thresholdCheck: { status: "not-met" } },
  used: null,
});
const pending = () => new Promise<never>(() => {});

function openPage(id: Hex) {
  window.location.hash = `#/app/emergency/${id}`;
  const router = createHashRouter([
    {
      path: "/app/emergency/:id",
      loader: ({ params }) => {
        const id = params.id as Hex;
        return defer({
          id,
          lastShown: null,
          lastShownRoles: Promise.resolve(null),
          detail: Promise.resolve({ id, state: 2, governance }),
          executed: pending(),
          executedCheck: pending(),
          executedHistorical: pending(),
          verified: Promise.resolve({
            id,
            state: 2,
            roles: [role("securityCouncil"), role("zkFoundation")],
            executed: null,
            governance,
          }),
          verifiedFresh: pending(),
        });
      },
      Component: EmergencyPage,
    },
  ]);
  render(
    <ChainContext.Provider value={CHAIN}>
      <RouterProvider router={router} />
    </ChainContext.Provider>
  );
  return router;
}

/** What a signer reads in the address bar: only the fragment changes, the page stays mounted. */
async function changeFragment(id: Hex) {
  await act(async () => {
    window.location.hash = `#/app/emergency/${id}`;
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
}

async function pastePayload(value: unknown) {
  const box = await screen.findByLabelText(
    "Paste the payload JSON or a transaction-simulator file, or drop either here"
  );
  fireEvent.change(box, { target: { value: JSON.stringify(value) } });
  await act(async () => fireEvent.click(screen.getByTestId("check-payload")));
}

/** The page reads as for an id nothing was checked against: as when it is opened fresh. */
async function expectUnchecked(id: Hex) {
  expect(await screen.findByTestId("unchecked-payload")).toHaveAttribute("data-kind", "missing");
  expect(screen.getByText(id)).toBeInTheDocument();
  expect(screen.queryByTestId("payload-ok")).toBeNull();
  expect(document.body).not.toHaveTextContent("The payload hashes to this id");
  expect(
    within(screen.getByTestId("your-signature")).getByTestId("unchecked-payload-note")
  ).toHaveTextContent("You have not checked this upgrade's payload");
  expect(screen.getByTestId("execute-waiting")).toHaveTextContent(
    "Load the payload above to build the execution transaction."
  );
}

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  localStorage.clear();
  window.location.hash = "";
});

describe("an emergency upgrade's payload check, when the id on the page changes", () => {
  it("a payload checked under one id is not shown as checked under the next, and the warnings come back", async () => {
    openPage(ID_A);
    await expectUnchecked(ID_A);
    await pastePayload(PAYLOAD_A);
    expect(screen.getByTestId("payload-ok")).toHaveTextContent("The payload hashes to this id");
    expect(screen.queryByTestId("unchecked-payload")).toBeNull();
    expect(screen.queryByTestId("unchecked-payload-note")).toBeNull();
    expect(screen.getByTestId("execute-waiting")).toHaveTextContent(
      "once both signer groups above reach their thresholds"
    );

    // The id in the fragment changes; nothing was checked against B in this browser.
    await changeFragment(ID_B);
    await expectUnchecked(ID_B);
    // A's calls are not shown as B's.
    expect(document.body).not.toHaveTextContent(PAYLOAD_A.salt);

    // B's payload checks against B as it would on a fresh page; A's would not.
    await pastePayload(PAYLOAD_A);
    expect(screen.getByTestId("payload-error")).toHaveTextContent(
      `Payload hashes to ${ID_A}, not to the signed id ${ID_B}`
    );
    expect(screen.getByTestId("unchecked-payload")).toHaveAttribute("data-kind", "mismatch");
    await pastePayload(PAYLOAD_B);
    expect(screen.getByTestId("payload-ok")).toHaveTextContent("The payload hashes to this id");
  });

  it("back and forward between two ids: each shows only the payload kept for it", async () => {
    const router = openPage(ID_A);
    await pastePayload(PAYLOAD_A);
    await changeFragment(ID_B);
    await expectUnchecked(ID_B);

    // Back to A: the payload kept for A in this tab, checked against A again.
    await act(async () => router.navigate(-1));
    expect(await screen.findByTestId("payload-ok")).toHaveTextContent(
      "The payload hashes to this id"
    );
    expect(screen.getByText(ID_A)).toBeInTheDocument();
    expect(screen.queryByTestId("unchecked-payload")).toBeNull();

    // Forward to B: still nothing checked for it.
    await act(async () => router.navigate(1));
    await expectUnchecked(ID_B);
  });

  it("a payload loaded again on the same id: the check follows it, and the warnings with it", async () => {
    openPage(ID_A);
    await pastePayload(PAYLOAD_A);
    expect(screen.getByTestId("payload-ok")).toBeInTheDocument();

    // Load another: nothing checked until it is.
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Load another" })));
    await expectUnchecked(ID_A);

    // One that hashes elsewhere: refused, and both warnings say so.
    await pastePayload(PAYLOAD_B);
    expect(screen.queryByTestId("payload-ok")).toBeNull();
    expect(screen.getByTestId("unchecked-payload")).toHaveAttribute("data-kind", "mismatch");
    expect(screen.getByTestId("unchecked-payload-note")).toHaveTextContent(
      "The payload you loaded does not match this id"
    );
    expect(screen.getByTestId("execute-waiting")).toHaveTextContent(
      "The payload above does not match this id, so there is nothing to execute."
    );
  });
});

describe("checkForPage", () => {
  const passed = checkEmergencyPayload(PAYLOAD_A, ID_A, BOARD);

  it("keeps a pass for the id and board it was made against", () => {
    expect(passed.ok).toBe(true);
    expect(checkForPage(passed, ID_A, BOARD)).toBe(passed);
    expect(checkForPage(passed, ID_A.toUpperCase().replace("0X", "0x") as Hex, BOARD)).toBe(passed);
  });

  it("is no pass for another id, or for another board as executor", () => {
    expect(checkForPage(passed, ID_B, BOARD)).toBeNull();
    expect(checkForPage(passed, ID_A, OTHER_BOARD)).toBeNull();
    // A pass whose id field was made to read B: its calls and salt still hash to A.
    const relabelled = { ...passed, id: ID_B } as PayloadCheck;
    expect(checkForPage(relabelled, ID_B, BOARD)).toBeNull();
  });

  it("keeps a failure and nothing as they are", () => {
    const failed = checkEmergencyPayload(PAYLOAD_B, ID_A, BOARD);
    expect(failed.ok).toBe(false);
    expect(checkForPage(failed, ID_A, BOARD)).toBe(failed);
    expect(checkForPage(null, ID_A, BOARD)).toBeNull();
  });
});
