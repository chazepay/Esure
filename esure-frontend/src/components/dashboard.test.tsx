import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, act } from "@testing-library/react";
import { Dashboard, RunView, filterScenario } from "./dashboard";
import * as api from "@/lib/api";
import { type RunReport } from "@/lib/api";
import { FAVORITES_STORAGE_KEY } from "@/lib/favorites";

// --- URL Restoration Mocks ---
const mockPush = vi.fn();
const mockReplace = vi.fn();
let mockSearchParams = new URLSearchParams();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, replace: mockReplace }),
  usePathname: () => "/dashboard",
  useSearchParams: () => mockSearchParams,
}));
// -----------------------------

const mockScenarios: api.ScenarioSummary[] = [
  {
    id: "xlm-payment",
    version: 1,
    name: "XLM payment",
    description: "Fund two Testnet accounts, send XLM, and verify the recipient balance.",
    contentHash: "hash1",
  },
  {
    id: "issued-asset-payment",
    version: 1,
    name: "Issued asset payment",
    description: "Issue TESTUSD and send it to a recipient through a trustline.",
    contentHash: "hash2",
  },
  {
    id: "missing-trustline",
    version: 1,
    name: "Missing trustline",
    description: "Verify that an asset payment fails when the recipient has no trustline.",
    contentHash: "hash3",
  },
];

const mockRun: RunReport = {
  id: "run-123",
  scenarioId: "test-scenario",
  scenarioVersion: 1,
  scenarioSchemaVersion: 1,
  scenarioContentHash: "hash",
  network: "testnet",
  status: "passed",
  createdAt: new Date().toISOString(),
  steps: [],
  assertions: [],
  summary: { stepsPassed: 0, stepsFailed: 0, assertionsPassed: 0, assertionsFailed: 0 },
};

function mockScenarioDetails() {
  vi.spyOn(api, "getScenario").mockResolvedValue({
    id: "xlm-payment",
    version: 1,
    steps: [],
    assertions: [],
  });
}

describe("filterScenario helper", () => {
  it("includes all scenarios when filter is 'all'", () => {
    mockScenarios.forEach((scenario) => {
      expect(filterScenario(scenario, "all")).toBe(true);
    });
  });


  it("filters XLM scenarios correctly", () => {
    expect(filterScenario(mockScenarios[0], "xlm")).toBe(true);
    expect(filterScenario(mockScenarios[1], "xlm")).toBe(false);
    expect(filterScenario(mockScenarios[2], "xlm")).toBe(false);
  });

  it("filters Issued Asset scenarios correctly", () => {
    expect(filterScenario(mockScenarios[0], "issued-asset")).toBe(false);
    expect(filterScenario(mockScenarios[1], "issued-asset")).toBe(true);
    expect(filterScenario(mockScenarios[2], "issued-asset")).toBe(false);
  });

  it("filters Expected Failure scenarios correctly", () => {
    expect(filterScenario(mockScenarios[0], "expected-failure")).toBe(false);
    expect(filterScenario(mockScenarios[1], "expected-failure")).toBe(false);
    expect(filterScenario(mockScenarios[2], "expected-failure")).toBe(true);
  });

  it("filters scenarios to saved favorites", () => {
    const favorites = new Set(["issued-asset-payment"]);
    expect(filterScenario(mockScenarios[0], "favorites", favorites)).toBe(false);
    expect(filterScenario(mockScenarios[1], "favorites", favorites)).toBe(true);
  });
});

describe("assertion evidence comparison", () => {
  it("matches reordered assertions by type and validated subject references", () => {
    const recipient: api.AssertionResult = {
      type: "accountExists",
      status: "passed",
      expected: true,
      actual: true,
      message: "Recipient exists.",
      subject: { account: "recipient" },
    };
    const issuer: api.AssertionResult = {
      type: "accountExists",
      status: "passed",
      expected: true,
      actual: true,
      message: "Issuer exists.",
      subject: { account: "issuer" },
    };
    const previous = [recipient, issuer];
    const reordered = [issuer, recipient];

    expect(api.findMatchingAssertion(previous, reordered[0], 0, reordered)).toBe(issuer);
    expect(api.findMatchingAssertion(previous, reordered[1], 1, reordered)).toBe(recipient);
  });

  it("keeps type-occurrence fallback for old reports without subject references", () => {
    const previous = [
      { type: "accountExists", status: "passed" as const, expected: true, actual: true, message: "Old first." },
      { type: "accountExists", status: "failed" as const, expected: true, actual: false, message: "Old second." },
    ];
    const current = [
      { type: "accountExists", status: "failed" as const, expected: true, actual: false, message: "New first." },
      { type: "accountExists", status: "passed" as const, expected: true, actual: true, message: "New second." },
    ];

    expect(api.findMatchingAssertion(previous, current[0], 0, current)).toBe(previous[0]);
    expect(api.findMatchingAssertion(previous, current[1], 1, current)).toBe(previous[1]);
  });

  it("compares nested JSON deterministically regardless of object key order", () => {
    const left = { beta: 2, alpha: { z: true, a: "100.0000000" } } as api.JsonValue;
    const right = { alpha: { a: "100.0000000", z: true }, beta: 2 } as api.JsonValue;

    expect(api.jsonValuesEqual(left, right)).toBe(true);
    expect(api.deterministicJsonString(left)).toBe(
      '{"alpha":{"a":"100.0000000","z":true},"beta":2}',
    );
  });

  it("reports equal status with changed expected and actual evidence separately", () => {
    const previous: api.AssertionResult = {
      type: "balanceEquals",
      status: "passed",
      expected: { balance: "100", nested: { b: 2, a: 1 } },
      actual: { balance: "99", nested: { b: 2, a: 1 } },
      message: "Balance matched.",
    };
    const current: api.AssertionResult = {
      type: "balanceEquals",
      status: "passed",
      expected: { balance: "101", nested: { b: 2, a: 1 } },
      actual: { balance: "100", nested: { b: 2, a: 1 } },
      message: "Balance matched.",
    };

    expect(api.compareAssertionEvidence(previous, current)).toEqual({
      statusChanged: false,
      expectedChanged: true,
      actualChanged: true,
      changed: true,
    });

    const previousRun: RunReport = {
      ...mockRun,
      assertions: [previous],
    };
    const currentRun: RunReport = {
      ...mockRun,
      assertions: [current],
    };
    const { container } = render(<RunView run={currentRun} previousRun={previousRun} />);

    expect(container.querySelectorAll(".assertion-evidence-changed")).toHaveLength(2);
    expect(container.querySelector(".assertion-status")?.textContent).toBe("Status: passed");
  });
});

describe("Dashboard component scenario filtering", () => {
  beforeEach(() => {
    mockSearchParams = new URLSearchParams();
    vi.spyOn(api, "listScenarios").mockResolvedValue(mockScenarios);
    mockScenarioDetails();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });


  it("renders all scenarios by default with 'All' filter active", async () => {
    render(<Dashboard />);
    await waitFor(() => {
      expect(screen.getByText("03 AVAILABLE")).toBeDefined();
    });

    const allTab = screen.getByRole("tab", { name: "All" });
    expect(allTab.getAttribute("aria-selected")).toBe("true");
    expect(allTab.getAttribute("tabindex")).toBe("0");
    expect(screen.getByRole("tab", { name: "XLM" }).getAttribute("tabindex")).toBe("-1");

    const panel = screen.getByRole("tabpanel");
    expect(panel.id).toBe(allTab.getAttribute("aria-controls"));
    expect(panel.getAttribute("aria-labelledby")).toBe(allTab.id);

    expect(screen.getAllByText("XLM payment").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Issued asset payment").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Missing trustline").length).toBeGreaterThan(0);
  });

  it("moves focus between filters with arrows without activating until Enter", async () => {
    const user = userEvent.setup();
    render(<Dashboard />);
    await waitFor(() => {
      expect(screen.getByText("03 AVAILABLE")).toBeDefined();
    });

    const allTab = screen.getByRole("tab", { name: "All" });
    const xlmTab = screen.getByRole("tab", { name: "XLM" });
    const failureTab = screen.getByRole("tab", { name: "Expected Failure" });

    allTab.focus();
    await user.keyboard("{ArrowLeft}");
    expect(document.activeElement).toBe(failureTab);
    expect(allTab.getAttribute("aria-selected")).toBe("true");

    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(allTab);
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(xlmTab);
    expect(allTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("03 AVAILABLE")).toBeDefined();

    await user.keyboard("{Enter}");
    expect(xlmTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("01 AVAILABLE")).toBeDefined();
  });

  it("moves focus to the first and last filter with Home and End, then activates with Space", async () => {
    const user = userEvent.setup();
    render(<Dashboard />);
    await waitFor(() => {
      expect(screen.getByText("03 AVAILABLE")).toBeDefined();
    });

    const allTab = screen.getByRole("tab", { name: "All" });
    const failureTab = screen.getByRole("tab", { name: "Expected Failure" });

    allTab.focus();
    await user.keyboard("{End}");
    expect(document.activeElement).toBe(failureTab);
    expect(allTab.getAttribute("aria-selected")).toBe("true");

    await user.keyboard("{Home}");
    expect(document.activeElement).toBe(allTab);
    await user.keyboard("{End}");
    await user.keyboard("{Space}");

    expect(failureTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("01 AVAILABLE")).toBeDefined();
    expect(screen.getAllByText("Missing trustline").length).toBeGreaterThan(0);
  });

  it("enters the tab list on its active filter when tabbing backward from search", async () => {
    const user = userEvent.setup();
    render(<Dashboard />);
    await waitFor(() => {
      expect(screen.getByText("03 AVAILABLE")).toBeDefined();
    });

    const xlmTab = screen.getByRole("tab", { name: "XLM" });
    await user.click(xlmTab);
    screen.getByRole("searchbox", { name: "Search scenarios by name, ID, or description" }).focus();
    await user.tab({ shift: true });

    expect(document.activeElement).toBe(xlmTab);
    expect(xlmTab.getAttribute("tabindex")).toBe("0");
  });

  it("filters scenarios when clicking 'XLM'", async () => {
    render(<Dashboard />);
    await waitFor(() => {
      expect(screen.getByText("03 AVAILABLE")).toBeDefined();
    });

    const xlmTab = screen.getByRole("tab", { name: "XLM" });
    fireEvent.click(xlmTab);

    expect(xlmTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("01 AVAILABLE")).toBeDefined();
    expect(screen.getAllByText("XLM payment").length).toBeGreaterThan(0);
    expect(screen.queryByText("Issued asset payment")).toBeNull();
    expect(screen.queryByText("Missing trustline")).toBeNull();
  });

  it("filters scenarios when clicking 'Issued Asset'", async () => {
    render(<Dashboard />);
    await waitFor(() => {
      expect(screen.getByText("03 AVAILABLE")).toBeDefined();
    });

    const issuedTab = screen.getByRole("tab", { name: "Issued Asset" });
    fireEvent.click(issuedTab);

    expect(issuedTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("01 AVAILABLE")).toBeDefined();
    expect(screen.queryByText("XLM payment")).toBeNull();
    expect(screen.getAllByText("Issued asset payment").length).toBeGreaterThan(0);
    expect(screen.queryByText("Missing trustline")).toBeNull();
  });

  it("filters scenarios when clicking 'Expected Failure'", async () => {
    render(<Dashboard />);
    await waitFor(() => {
      expect(screen.getByText("03 AVAILABLE")).toBeDefined();
    });
    const failureTab = screen.getByRole("tab", { name: "Expected Failure" });
    fireEvent.click(failureTab);

    expect(failureTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("01 AVAILABLE")).toBeDefined();
    expect(screen.queryByText("XLM payment")).toBeNull();
    expect(screen.queryByText("Issued asset payment")).toBeNull();
    expect(screen.getAllByText("Missing trustline").length).toBeGreaterThan(0);
  });

  it("persists favorites, filters to them, and removes them", async () => {
    render(<Dashboard />);
    await screen.findByText("03 AVAILABLE");

    fireEvent.click(screen.getByRole("button", { name: "Add XLM payment to favorites" }));
    await waitFor(() => {
      expect(window.localStorage.getItem(FAVORITES_STORAGE_KEY)).toBe(JSON.stringify(["xlm-payment"]));
    });

    fireEvent.click(screen.getByRole("tab", { name: "Favorites" }));
    expect(screen.getByText("01 AVAILABLE")).toBeDefined();
    expect(screen.getAllByText("XLM payment").length).toBeGreaterThan(0);
    expect(screen.queryByText("Issued asset payment")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Remove XLM payment from favorites" }));
    await waitFor(() => expect(screen.getByText("00 AVAILABLE")).toBeDefined());
    expect(window.localStorage.getItem(FAVORITES_STORAGE_KEY)).toBe("[]");
  });

  it("restores favorites and tolerates unavailable browser storage", async () => {
    window.localStorage.setItem(FAVORITES_STORAGE_KEY, JSON.stringify(["issued-asset-payment"]));
    const { unmount } = render(<Dashboard />);
    await screen.findByText("03 AVAILABLE");
    fireEvent.click(screen.getByRole("tab", { name: "Favorites" }));
    expect(screen.getAllByText("Issued asset payment").length).toBeGreaterThan(0);
    unmount();

    const getItem = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage unavailable");
    });
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("storage unavailable");
    });
    expect(() => render(<Dashboard />)).not.toThrow();
    await screen.findByText("03 AVAILABLE");
    fireEvent.click(screen.getByRole("button", { name: "Add XLM payment to favorites" }));
    expect(screen.getByRole("button", { name: "Remove XLM payment from favorites" })).toBeDefined();
    getItem.mockRestore();
    setItem.mockRestore();
  });

  it("displays empty results message when no scenarios match filter", async () => {
    vi.spyOn(api, "listScenarios").mockResolvedValue([mockScenarios[0]]); // Only XLM scenario

    render(<Dashboard />);
    await waitFor(() => {
      expect(screen.getByText("01 AVAILABLE")).toBeDefined();
    });

    const failureTab = screen.getByRole("tab", { name: "Expected Failure" });
    fireEvent.click(failureTab);

    expect(screen.getByText("00 AVAILABLE")).toBeDefined();
    expect(screen.getByText("No scenarios found")).toBeDefined();
    expect(screen.getByRole("status", { name: "No matching Testnet scenarios" })).toBeDefined();
    expect(screen.getByText(/No Testnet scenarios match "Expected Failure"/)).toBeDefined();

    const clearButton = screen.getByRole("button", { name: "Clear scenario filter: Expected Failure" });
    expect(clearButton).toBeDefined();
  });

  it("clears the active filter and preserves unrelated URL parameters", async () => {
    mockSearchParams = new URLSearchParams("?category=expected-failure&runId=run-456&view=compact");
    vi.spyOn(api, "listScenarios").mockResolvedValue([mockScenarios[0]]);
    vi.spyOn(api, "getRun").mockResolvedValue({ ...mockRun, id: "run-456" });

    render(<Dashboard />);

    const clearButton = await screen.findByRole("button", { name: "Clear scenario filter: Expected Failure" });
    expect(clearButton.tabIndex).toBe(0);
    fireEvent.click(clearButton);

    expect(screen.getByText("01 AVAILABLE")).toBeDefined();
    expect(screen.queryByText("No scenarios found")).toBeNull();
    expect(mockReplace).toHaveBeenCalledWith("/dashboard?runId=run-456&view=compact", { scroll: false });
  });

  it("shows collapsible, read-only scenario details without changing amount precision", async () => {
    vi.spyOn(api, "getScenario").mockResolvedValue({
      id: "xlm-payment",
      version: 1,
      steps: [
        { id: "send-payment", type: "payment", from: "sender", to: "recipient", asset: "xlm", amount: "12.3400000" },
      ],
      assertions: [
        { type: "balanceEquals", account: "recipient", asset: "xlm", amount: "12.3400000" },
      ],
    });

    const { container } = render(<Dashboard />);

    await waitFor(() => expect(container.querySelectorAll("summary")).toHaveLength(2));
    const [operationsToggle, assertionsToggle] = container.querySelectorAll("summary");
    expect(operationsToggle).toBeDefined();
    expect(assertionsToggle).toBeDefined();
    expect(operationsToggle!.tagName).toBe("SUMMARY");
    expect(operationsToggle!.tabIndex).toBe(0);
    expect(operationsToggle!.closest("details")?.open).toBe(false);
    expect(assertionsToggle!.closest("details")?.open).toBe(false);

    fireEvent.click(operationsToggle!);
    fireEvent.click(assertionsToggle!);

    expect(screen.getByText("Send Payment")).toBeDefined();
    expect(screen.getAllByText("12.3400000")).toHaveLength(2);
    expect(screen.getByText("From")).toBeDefined();
    expect(screen.getByText("Balance Equals")).toBeDefined();
  });

  it("caps preview lists at twenty items and reports when items are omitted", async () => {
    vi.spyOn(api, "getScenario").mockResolvedValue({
      id: "xlm-payment",
      version: 1,
      steps: Array.from({ length: 21 }, (_, index) => ({
        id: `step-${index + 1}`,
        type: "payment",
        amount: "1",
      })),
      assertions: Array.from({ length: 21 }, (_, index) => ({
        type: "accountExists",
        account: `account-${index + 1}`,
      })),
    });

    const { container } = render(<Dashboard />);

    await waitFor(() => expect(container.querySelectorAll("summary")).toHaveLength(2));
    const [operationsToggle, assertionsToggle] = container.querySelectorAll("summary");
    expect(operationsToggle).toBeDefined();
    expect(assertionsToggle).toBeDefined();
    fireEvent.click(operationsToggle!);
    fireEvent.click(assertionsToggle!);

    expect(screen.getByText("Step 20")).toBeDefined();
    expect(screen.queryByText("Step 21")).toBeNull();
    expect(screen.getByText("Showing the first 20 of 21 operations.")).toBeDefined();
    expect(screen.getByText("Showing the first 20 of 21 assertions.")).toBeDefined();
  });
});

describe("Dashboard filter URL synchronization", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockSearchParams = new URLSearchParams();
    mockReplace.mockClear();
    vi.spyOn(api, "listScenarios").mockResolvedValue(mockScenarios);
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    mockSearchParams = new URLSearchParams();
  });

  it("filters immediately and debounces URL replacement", async () => {
    render(<Dashboard />);
    await act(async () => {
      await Promise.resolve();
    });

    const xlmTab = screen.getByRole("tab", { name: "XLM" });
    fireEvent.click(xlmTab);
    expect(xlmTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("01 AVAILABLE")).toBeDefined();
    expect(mockReplace).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(299));
    expect(mockReplace).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(1));
    expect(mockReplace).toHaveBeenCalledWith("/dashboard?filter=xlm", { scroll: false });
  });

  it("follows back and forward filter navigation and cancels a pending URL write", async () => {
    const { rerender } = render(<Dashboard />);
    await act(async () => {
      await Promise.resolve();
    });

    fireEvent.click(screen.getByRole("tab", { name: "Expected Failure" }));
    expect(screen.getByText("01 AVAILABLE")).toBeDefined();

    mockSearchParams = new URLSearchParams("?filter=xlm");
    rerender(<Dashboard />);
    expect(screen.getByRole("tab", { name: "XLM" }).getAttribute("aria-selected")).toBe("true");

    mockSearchParams = new URLSearchParams("?filter=issued-asset");
    rerender(<Dashboard />);
    expect(screen.getByRole("tab", { name: "Issued Asset" }).getAttribute("aria-selected")).toBe("true");

    act(() => vi.advanceTimersByTime(300));
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it("cancels a pending URL write on unmount", async () => {
    const { unmount } = render(<Dashboard />);
    await act(async () => {
      await Promise.resolve();
    });

    fireEvent.click(screen.getByRole("tab", { name: "XLM" }));
    unmount();

    act(() => vi.advanceTimersByTime(300));
    expect(mockReplace).not.toHaveBeenCalled();
  });
});

describe("Dashboard component catalogue loading and retry", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockScenarioDetails();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("handles initial failure and repeated failure", async () => {
    const listScenariosMock = vi.spyOn(api, "listScenarios").mockRejectedValue(new Error("Network Error"));

    render(<Dashboard />);
    
    // Wait for the failure to render
    await waitFor(() => {
      expect(screen.getByText("Couldn't load scenarios")).toBeDefined();
    });
    expect(screen.getByText("Network Error")).toBeDefined();
    
    const retryButton = screen.getByRole("button", { name: "Retry" });
    
    // Repeated failure
    listScenariosMock.mockRejectedValueOnce(new Error("Still Failed"));
    fireEvent.click(retryButton);
    
    await waitFor(() => {
      expect(screen.getByText("Still Failed")).toBeDefined();
    });
  });

  it("handles successful retry after failure", async () => {
    const listScenariosMock = vi.spyOn(api, "listScenarios").mockRejectedValueOnce(new Error("Network Error"));
    
    render(<Dashboard />);
    
    await waitFor(() => {
      expect(screen.getByText("Couldn't load scenarios")).toBeDefined();
    });
    
    // Setup for success
    listScenariosMock.mockResolvedValueOnce(mockScenarios);
    
    const retryButton = screen.getByRole("button", { name: "Retry" });
    fireEvent.click(retryButton);
    
    // Should clear error and show scenarios
    await waitFor(() => {
      expect(screen.queryByText("Couldn't load scenarios")).toBeNull();
      expect(screen.getAllByText("XLM payment").length).toBeGreaterThan(0);
    });
  });

  it("displays distinct empty success state", async () => {
    vi.spyOn(api, "listScenarios").mockResolvedValue([]);
    
    render(<Dashboard />);
    
    await waitFor(() => {
      expect(screen.getByText("No scenarios found")).toBeDefined();
      expect(screen.getByText(/No Testnet scenarios match "All"/)).toBeDefined();
      expect(screen.queryByText("Couldn't load scenarios")).toBeNull();
    });
  });

  it("aborts requests on unmount", () => {
    const abortSpy = vi.spyOn(AbortController.prototype, "abort");
    const { unmount } = render(<Dashboard />);
    unmount();
    expect(abortSpy).toHaveBeenCalled();
  });
});

describe("Dashboard URL Restoration", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockSearchParams = new URLSearchParams();
    vi.spyOn(api, "listScenarios").mockResolvedValue([mockScenarios[0]]);
    mockScenarioDetails();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("updates URL with runId without reloading when startRun is called", async () => {
    const startRunMock = vi.spyOn(api, "startRun").mockResolvedValue(mockRun);
    
    render(<Dashboard />);
    
    // Wait for scenarios to load
    const elements = await screen.findAllByText("XLM payment");
    
    // Click scenario to select it
    fireEvent.click(elements[0]);
    
    // Click run
    const runButton = screen.getByRole("button", { name: /Run on Testnet/i });
    fireEvent.click(runButton);
    
    await waitFor(() => {
      expect(startRunMock).toHaveBeenCalledWith("xlm-payment", 1, expect.any(String));
    });
    
    expect(mockReplace).toHaveBeenCalledWith("/dashboard?runId=run-123", { scroll: false });
  });

  it("restores run when runId is in URL", async () => {
    mockSearchParams = new URLSearchParams("?runId=run-456");
    const getRunMock = vi.spyOn(api, "getRun").mockResolvedValue({ ...mockRun, id: "run-456" });
    const startRunMock = vi.spyOn(api, "startRun");
    
    render(<Dashboard />);
    
    // Should show restoring state immediately
    expect(screen.getByText("Restoring run...")).toBeDefined();
    
    // Should call getRun
    expect(getRunMock).toHaveBeenCalledWith("run-456", expect.any(AbortSignal));
    
    // Should display the run ID eventually
    await screen.findByText("run-456");
    expect(startRunMock).not.toHaveBeenCalled(); // Absense of POST request on restore
  });

  it("displays large charged fees exactly in stroops", async () => {
    mockSearchParams = new URLSearchParams("?runId=run-fee");
    vi.spyOn(api, "getRun").mockResolvedValue({
      ...mockRun,
      id: "run-fee",
      feeCharged: "9007199254740993",
    });

    render(<Dashboard />);

    expect(await screen.findByText("FEE CHARGED")).toBeDefined();
    expect(screen.getByText("9007199254740993 stroops")).toBeDefined();
  });

  it("omits charged fee metadata for older reports", async () => {
    mockSearchParams = new URLSearchParams("?runId=run-old");
    vi.spyOn(api, "getRun").mockResolvedValue({ ...mockRun, id: "run-old" });

    render(<Dashboard />);

    await screen.findByText("run-old");
    expect(screen.queryByText("FEE CHARGED")).toBeNull();
  });

  it("renders valid step timing and ignores invalid timing values", async () => {
    mockSearchParams = new URLSearchParams("?runId=run-timing");
    const timestamp = "2026-12-23T04:30:00.000Z";
    vi.spyOn(api, "getRun").mockResolvedValue({
      ...mockRun,
      id: "run-timing",
      steps: [
        {
          id: "timed-step",
          type: "payment",
          status: "passed",
          timestamp,
          durationMs: 125,
          message: "Completed.",
        },
        {
          id: "invalid-timing",
          type: "payment",
          status: "failed",
          timestamp: "not-a-timestamp",
          durationMs: -1,
          message: "Failed.",
        },
      ],
    });

    const { container } = render(<Dashboard />);

    expect(await screen.findByText("Duration: 125 ms")).toBeDefined();
    expect(container.querySelector(`time[datetime="${timestamp}"]`)).not.toBeNull();
    expect(screen.getAllByLabelText("Step timing")).toHaveLength(1);
    expect(screen.queryByText("Duration: -1 ms")).toBeNull();
    expect(screen.queryByText("Timestamp: not-a-timestamp")).toBeNull();
  });

  it("supports older reports without step timing fields", async () => {
    mockSearchParams = new URLSearchParams("?runId=run-legacy");
    vi.spyOn(api, "getRun").mockResolvedValue({
      ...mockRun,
      id: "run-legacy",
      steps: [{ id: "legacy-step", type: "payment", status: "passed", message: "Completed." }],
    });

    render(<Dashboard />);

    await screen.findByText("Completed.");
    expect(screen.queryByLabelText("Step timing")).toBeNull();
  });

  it("renders valid assertion references and links only to existing steps", async () => {
    mockSearchParams = new URLSearchParams("?runId=run-assertions");
    vi.spyOn(api, "getRun").mockResolvedValue({
      ...mockRun,
      id: "run-assertions",
      steps: [{ id: "payment-step", type: "payment", status: "passed", message: "Paid." }],
      assertions: [
        {
          type: "balanceEquals",
          status: "passed",
          account: "primary-account",
          asset: "native-xlm",
          step: "payment-step",
          expected: "10",
          actual: "10",
          message: "Balance matched.",
        },
        {
          type: "stepSucceeded",
          status: "failed",
          account: "invalid reference",
          asset: "",
          step: "missing-step",
          expected: true,
          actual: false,
          message: "Step did not succeed.",
        },
        {
          type: "accountExists",
          status: "passed",
          expected: true,
          actual: true,
          message: "Legacy assertion.",
        },
      ],
    });

    const { container } = render(<Dashboard />);

    expect(await screen.findByText("Balance matched.")).toBeDefined();
    expect(screen.getByText("Account: Primary Account")).toBeDefined();
    expect(screen.getByText("Asset: Native Xlm")).toBeDefined();
    const stepLink = screen.getByRole("link", { name: "Step: Payment Step" });
    expect(stepLink.getAttribute("href")).toBe("#step-payment-step");
    expect(container.querySelector("#step-payment-step")).not.toBeNull();
    expect(screen.getAllByLabelText("Assertion references")).toHaveLength(1);
    expect(screen.getByText("Legacy assertion.")).toBeDefined();
  });

  it("shows unavailable state for missing run", async () => {
    mockSearchParams = new URLSearchParams("?runId=invalid-run");
    const getRunMock = vi.spyOn(api, "getRun").mockRejectedValue(new Error("Not found"));
    
    render(<Dashboard />);
    
    // Should show error state
    await screen.findByText("Run unavailable");
    expect(screen.getByText("Not found")).toBeDefined();
    
    // Clicking dismiss clears URL
    const dismissButton = screen.getByRole("button", { name: /Dismiss/i });
    fireEvent.click(dismissButton);
    
    expect(mockReplace).toHaveBeenCalledWith("/dashboard", { scroll: false });
  });
});

describe("Dashboard Sequential Polling and Recovery", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockSearchParams = new URLSearchParams("?runId=run-123");
    vi.spyOn(api, "listScenarios").mockResolvedValue([mockScenarios[0]]);
    mockScenarioDetails();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    cleanup();
    Reflect.deleteProperty(document, "visibilityState");
    Reflect.deleteProperty(navigator, "onLine");
    vi.restoreAllMocks();
  });

  it("polls sequentially with exponential backoff on transient failures", async () => {
    const getRunMock = vi.spyOn(api, "getRun")
      .mockResolvedValueOnce({ ...mockRun, status: "pending" })
      .mockRejectedValueOnce(new Error("Network glitch 1"))
      .mockRejectedValueOnce(new Error("Network glitch 2"))
      .mockResolvedValueOnce({ ...mockRun, status: "passed" });

    render(<Dashboard />);

    await act(async () => { await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(1);
    expect(screen.getByText("run-123")).toBeDefined(); 

    await act(async () => { vi.advanceTimersByTime(1000); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(2); 

    expect(screen.getByText("Monitoring paused")).toBeDefined();
    expect(screen.getByText("Network glitch 1")).toBeDefined();

    await act(async () => { vi.advanceTimersByTime(1000); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(3); 

    expect(screen.getByText("Network glitch 2")).toBeDefined();

    await act(async () => { vi.advanceTimersByTime(2000); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(4); 

    expect(screen.queryByText("Monitoring paused")).toBeNull();
  });

  it("retains the failed report filter when polling updates the run", async () => {
    const initialRun = { ...mixedOutcomeRun, status: "running" as const };
    const updatedRun = {
      ...initialRun,
      steps: [...initialRun.steps, { id: "verify-ledger", type: "ledger", status: "passed" as const, message: "POLLING UPDATE PASS MESSAGE" }],
    };
    const getRunMock = vi.spyOn(api, "getRun")
      .mockResolvedValueOnce(initialRun)
      .mockResolvedValueOnce(updatedRun);

    render(<Dashboard />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByText("PASSING STEP MESSAGE")).toBeDefined();

    const reportFilters = within(screen.getByRole("group", { name: "Report filter" }));
    fireEvent.click(reportFilters.getByRole("button", { name: "Failed" }));
    expect(screen.getByText("FAILING STEP MESSAGE")).toBeDefined();
    expect(screen.getByText("PASSING STEP MESSAGE").closest(".report-row")).toHaveAttribute("hidden");

    await act(async () => { vi.advanceTimersByTime(1000); await Promise.resolve(); });

    expect(getRunMock).toHaveBeenCalledTimes(2);
    expect(reportFilters.getByRole("button", { name: "Failed" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("FAILING STEP MESSAGE")).toBeDefined();
    expect(screen.getByText("POLLING UPDATE PASS MESSAGE").closest(".report-row")).toHaveAttribute("hidden");
  });

  it("stops scheduling while hidden and refreshes immediately when visible", async () => {
    const getRunMock = vi.spyOn(api, "getRun")
      .mockResolvedValueOnce({ ...mockRun, status: "pending" })
      .mockResolvedValueOnce({ ...mockRun, status: "pending", createdAt: "2026-01-01T00:00:00.000Z" })
      .mockResolvedValueOnce({ ...mockRun, status: "pending", createdAt: "2026-01-02T00:00:00.000Z" });

    render(<Dashboard />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(1);

    act(() => { changeDocumentVisibility("hidden"); });
    await act(async () => { vi.advanceTimersByTime(5000); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(1);

    await act(async () => { changeDocumentVisibility("visible"); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(2);

    await act(async () => { vi.advanceTimersByTime(999); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(2);
    await act(async () => { vi.advanceTimersByTime(1); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(3);
  });

  it("pauses polling offline and performs one immediate refresh when reconnected", async () => {
    const getRunMock = vi.spyOn(api, "getRun")
      .mockResolvedValueOnce({ ...mockRun, status: "pending" })
      .mockResolvedValueOnce({ ...mockRun, status: "pending", createdAt: "2026-01-01T00:00:00.000Z" })
      .mockResolvedValueOnce({ ...mockRun, status: "pending", createdAt: "2026-01-02T00:00:00.000Z" });

    render(<Dashboard />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(1);

    act(() => { changeConnectionState(false); });
    const offlineMessage = screen.getByText(/You are offline/);
    expect(offlineMessage.getAttribute("role")).toBe("status");

    await act(async () => { vi.advanceTimersByTime(5000); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(1);
    expect(screen.getByText("run-123")).toBeDefined();

    await act(async () => { changeConnectionState(true); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/You are offline/)).toBeNull();

    await act(async () => { vi.advanceTimersByTime(999); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(2);
    await act(async () => { vi.advanceTimersByTime(1); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(3);
  });

  it("aborts an in-flight poll when offline and does not apply its stale result", async () => {
    let resolveInFlight!: (value: RunReport) => void;
    let inFlightSignal: AbortSignal | undefined;
    const getRunMock = vi.spyOn(api, "getRun")
      .mockResolvedValueOnce({ ...mockRun, status: "pending" })
      .mockImplementationOnce((_runId, signal) => {
        inFlightSignal = signal;
        return new Promise((resolve) => { resolveInFlight = resolve; });
      })
      .mockResolvedValueOnce({ ...mockRun, status: "passed" });

    render(<Dashboard />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    await act(async () => { vi.advanceTimersByTime(1000); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(2);

    act(() => { changeConnectionState(false); });
    expect(inFlightSignal?.aborted).toBe(true);

    await act(async () => {
      resolveInFlight({ ...mockRun, id: "stale-run", status: "failed" });
      await Promise.resolve();
    });
    expect(screen.queryByText("stale-run")).toBeNull();
    expect(screen.getByText("run-123")).toBeDefined();

    await act(async () => { changeConnectionState(true); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(3);
    expect(screen.getAllByText("Passed").length).toBeGreaterThan(0);
  });

  it("aborts an in-flight refresh on hide and ignores its stale result", async () => {
    let resolveInFlight!: (value: RunReport) => void;
    let inFlightSignal: AbortSignal | undefined;
    const getRunMock = vi.spyOn(api, "getRun")
      .mockResolvedValueOnce({ ...mockRun, status: "pending" })
      .mockImplementationOnce((_runId, signal) => {
        inFlightSignal = signal;
        return new Promise((resolve) => { resolveInFlight = resolve; });
      })
      .mockResolvedValueOnce({ ...mockRun, status: "passed" });

    render(<Dashboard />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    await act(async () => { vi.advanceTimersByTime(1000); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(2);

    act(() => { changeDocumentVisibility("hidden"); });
    expect(inFlightSignal?.aborted).toBe(true);

    await act(async () => {
      resolveInFlight({ ...mockRun, id: "stale-run", status: "failed" });
      await Promise.resolve();
    });
    expect(screen.getAllByText("Pending").length).toBeGreaterThan(0);
    expect(screen.queryByText("stale-run")).toBeNull();

    await act(async () => { changeDocumentVisibility("visible"); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(3);
    expect(screen.getAllByText("Passed").length).toBeGreaterThan(0);

    act(() => { changeDocumentVisibility("hidden"); });
    act(() => { changeDocumentVisibility("visible"); });
    await act(async () => { vi.advanceTimersByTime(5000); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(3);
  });

  it("removes the visibility listener and scheduled timer on unmount", async () => {
    const addListener = vi.spyOn(document, "addEventListener");
    const removeListener = vi.spyOn(document, "removeEventListener");
    const addWindowListener = vi.spyOn(window, "addEventListener");
    const removeWindowListener = vi.spyOn(window, "removeEventListener");
    const getRunMock = vi.spyOn(api, "getRun").mockResolvedValue({ ...mockRun, status: "pending" });
    const { unmount } = render(<Dashboard />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const visibilityListener = addListener.mock.calls.find(([type]) => type === "visibilitychange")?.[1];
    expect(visibilityListener).toBeDefined();
    const offlineListener = addWindowListener.mock.calls.find(([type]) => type === "offline")?.[1];
    const onlineListener = addWindowListener.mock.calls.find(([type]) => type === "online")?.[1];
    expect(offlineListener).toBeDefined();
    expect(onlineListener).toBeDefined();
    const callsBeforeUnmount = getRunMock.mock.calls.length;

    unmount();
    expect(removeListener).toHaveBeenCalledWith("visibilitychange", visibilityListener);
    expect(removeWindowListener).toHaveBeenCalledWith("offline", offlineListener);
    expect(removeWindowListener).toHaveBeenCalledWith("online", onlineListener);
    await act(async () => { vi.advanceTimersByTime(5000); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(callsBeforeUnmount);
  });

  it("stops polling and clears run when RUN_NOT_FOUND occurs", async () => {
    const notFoundError = new api.ApiError("Not Found", "RUN_NOT_FOUND");
    const getRunMock = vi.spyOn(api, "getRun")
      .mockResolvedValueOnce({ ...mockRun, status: "pending" })
      .mockRejectedValueOnce(notFoundError);

    render(<Dashboard />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByText("run-123")).toBeDefined();

    await act(async () => { vi.advanceTimersByTime(1000); await Promise.resolve(); });

    expect(screen.getByText("Couldn't complete the request")).toBeDefined();
    expect(screen.getByText("The requested run could not be found. It may have expired.")).toBeDefined();

    expect(mockReplace).toHaveBeenCalledWith("/dashboard", { scroll: false });

    const callCount = getRunMock.mock.calls.length;
    await act(async () => { vi.advanceTimersByTime(10000); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(callCount);
  });

  it("exposes Resume Monitoring button when retries are exhausted", async () => {
    const getRunMock = vi.spyOn(api, "getRun")
      .mockResolvedValueOnce({ ...mockRun, status: "pending" });

    for (let i = 0; i < 5; i++) {
      getRunMock.mockRejectedValueOnce(new Error(`Fail ${i}`));
    }

    render(<Dashboard />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByText("run-123")).toBeDefined();

    await act(async () => { vi.advanceTimersByTime(1000); await Promise.resolve(); });
    await act(async () => { vi.advanceTimersByTime(1000); await Promise.resolve(); });
    await act(async () => { vi.advanceTimersByTime(2000); await Promise.resolve(); });
    await act(async () => { vi.advanceTimersByTime(4000); await Promise.resolve(); });
    await act(async () => { vi.advanceTimersByTime(8000); await Promise.resolve(); });

    const resumeBtn = screen.getByRole("button", { name: "Resume Monitoring" });
    expect(resumeBtn).toBeDefined();
    
    const callCount = getRunMock.mock.calls.length;
    expect(callCount).toBe(6); 
    await act(async () => { vi.advanceTimersByTime(20000); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(6); 

    getRunMock.mockResolvedValueOnce({ ...mockRun, status: "pending" });
    act(() => { fireEvent.click(resumeBtn); });

    await act(async () => { vi.advanceTimersByTime(1000); await Promise.resolve(); });
    expect(getRunMock).toHaveBeenCalledTimes(7);
  });

});
describe("Scenario definition preview, rate limiting, and ARIA announcements (#32, #39, #42)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockSearchParams = new URLSearchParams();
    vi.spyOn(api, "listScenarios").mockResolvedValue(mockScenarios);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders polite ARIA live region for screen readers (#42)", async () => {
    render(<Dashboard />);
    await act(async () => { await Promise.resolve(); });

    const liveRegion = document.getElementById("run-live-region");
    expect(liveRegion).not.toBeNull();
    expect(liveRegion?.getAttribute("role")).toBe("status");
    expect(liveRegion?.getAttribute("aria-live")).toBe("polite");
  });

  it("opens scenario preview panel and fetches detail when Details button is clicked (#32)", async () => {
    const mockDetail: api.ScenarioDetail = {
      id: "xlm-payment",
      version: 1,
      name: "XLM payment",
      description: "Detailed description of XLM payment.",
      contentHash: "hash-full-123456789",
      network: "testnet",
      schemaVersion: 1,
      accounts: [{ id: "acc1", generate: true, fund: true }],
      assets: [{ id: "xlm", type: "native", code: "XLM", issuer: "native" }],
      steps: [{ id: "step1", type: "payment", description: "Send payment" }],
      assertions: [{ type: "stepSucceeded", step: "step1" }],
    };
    vi.spyOn(api, "getScenario").mockResolvedValueOnce(mockDetail);
    if (!window.URL.createObjectURL) window.URL.createObjectURL = vi.fn();
    if (!window.URL.revokeObjectURL) window.URL.revokeObjectURL = vi.fn();
    const createUrlSpy = vi.spyOn(window.URL, "createObjectURL").mockReturnValue("blob:scenario-json");
    const revokeUrlSpy = vi.spyOn(window.URL, "revokeObjectURL").mockImplementation(() => {});
    const anchorClickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.download).toBe("xlm-payment-v1.json");
    });

    render(<Dashboard />);
    await act(async () => { await Promise.resolve(); });

    const detailsBtn = screen.getByLabelText("Preview definition for XLM payment");
    expect(detailsBtn).toBeDefined();

    await act(async () => {
      fireEvent.click(detailsBtn);
    });

    expect(screen.getByRole("dialog", { name: "Scenario definition preview" })).toBeDefined();
    await waitFor(() => {
      expect(screen.getByText("Detailed description of XLM payment.")).toBeDefined();
      expect(screen.getByText("hash-full-123456789")).toBeDefined();
    });

    fireEvent.click(screen.getByRole("button", { name: "Download JSON" }));
    expect(createUrlSpy).toHaveBeenCalledWith(expect.any(Blob));
    expect(anchorClickSpy).toHaveBeenCalledTimes(1);
    expect(revokeUrlSpy).toHaveBeenCalledWith("blob:scenario-json");
  });

  it("runs the exact preview version and shows it before execution", async () => {
    const latest: api.ScenarioDetail = {
      id: "xlm-payment",
      version: 2,
      name: "XLM payment",
      description: "Latest definition.",
      contentHash: "latest-hash",
      network: "testnet",
      schemaVersion: 1,
      accounts: [],
      assets: [],
      steps: [],
      assertions: [],
    };
    vi.spyOn(api, "getScenario").mockResolvedValue(latest);
    vi.spyOn(api, "getScenarioVersions").mockResolvedValue({
      items: [
        { version: 2, schemaVersion: 1, contentHash: "latest-hash", createdAt: "2026-10-16T00:00:00.000Z" },
        { version: 1, schemaVersion: 1, contentHash: "older-hash", createdAt: "2026-10-15T00:00:00.000Z" },
      ],
    });
    vi.spyOn(api, "getScenarioVersion").mockResolvedValue({ ...latest, version: 1, contentHash: "older-hash" });
    const startRunMock = vi.spyOn(api, "startRun").mockResolvedValue(mockRun);

    render(<Dashboard />);
    await act(async () => { await Promise.resolve(); });
    fireEvent.click(screen.getByLabelText("Preview definition for XLM payment"));
    await screen.findByText("Version history");
    fireEvent.click(await screen.findByRole("button", { name: /v1 ·/ }));

    await screen.findByText("xlm-payment · version 1");
    fireEvent.click(screen.getByRole("button", { name: /Run on Testnet/i }));

    await waitFor(() => {
      expect(startRunMock).toHaveBeenCalledWith("xlm-payment", 1, expect.any(String));
    });
  });

  it("does not fall back when a selected historical version has been removed", async () => {
    const latest: api.ScenarioDetail = {
      id: "xlm-payment",
      version: 2,
      name: "XLM payment",
      description: "Latest definition.",
      contentHash: "latest-hash",
      network: "testnet",
      schemaVersion: 1,
      accounts: [],
      assets: [],
      steps: [],
      assertions: [],
    };
    vi.spyOn(api, "getScenario").mockResolvedValue(latest);
    vi.spyOn(api, "getScenarioVersions").mockResolvedValue({
      items: [{ version: 1, schemaVersion: 1, contentHash: "old-hash", createdAt: "2026-10-15T00:00:00.000Z" }],
    });
    vi.spyOn(api, "getScenarioVersion").mockRejectedValue(
      new api.ApiError("The requested scenario version is not available.", "SCENARIO_VERSION_NOT_FOUND", 404),
    );
    const startRunMock = vi.spyOn(api, "startRun");

    render(<Dashboard />);
    await act(async () => { await Promise.resolve(); });
    fireEvent.click(screen.getByLabelText("Preview definition for XLM payment"));
    fireEvent.click(await screen.findByRole("button", { name: /v1 ·/ }));

    expect(await screen.findByRole("alert")).toHaveTextContent("SCENARIO_VERSION_NOT_FOUND");
    expect(startRunMock).not.toHaveBeenCalled();
  });

  it("handles 429 RateLimitError with retry countdown (#39)", async () => {
    vi.spyOn(api, "startRun").mockRejectedValueOnce(
      new api.RateLimitError("Rate limit reached", 429, 15)
    );

    render(<Dashboard />);
    await act(async () => { await Promise.resolve(); });

    // Click the scenario card by ID
    const card = document.getElementById("scenario-card-xlm-payment");
    expect(card).not.toBeNull();
    await act(async () => {
      fireEvent.click(card!);
    });

    const runBtn = screen.getByRole("button", { name: /Run on Testnet/i });
    await act(async () => {
      fireEvent.click(runBtn);
    });

    expect(screen.getByText(/Rate limited. Retry in 15s./i)).toBeDefined();
    expect(screen.getByRole("button", { name: /Retry in 15s/i })).toBeDefined();
  });
});

describe("Dashboard Live Elapsed Timer (#41)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(api, "listScenarios").mockResolvedValue(mockScenarios);
    mockSearchParams = new URLSearchParams({ runId: "run-active" });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    mockSearchParams = new URLSearchParams();
  });

  it("displays live ticking elapsed timer for active run and freezes when terminal", async () => {
    const baseTime = new Date("2026-10-16T12:00:00.000Z").getTime();
    vi.setSystemTime(baseTime);

    const activeRun: RunReport = {
      ...mockRun,
      id: "run-active",
      status: "running",
      createdAt: new Date(baseTime).toISOString(),
      completedAt: undefined,
    };

    const terminalRun: RunReport = {
      ...mockRun,
      id: "run-active",
      status: "passed",
      createdAt: new Date(baseTime).toISOString(),
      completedAt: new Date(baseTime + 5000).toISOString(),
    };

    let currentRun: RunReport = activeRun;
    vi.spyOn(api, "getRun").mockImplementation(async () => ({ ...currentRun }));

    render(<Dashboard />);
    await act(async () => { await Promise.resolve(); });

    const timer = screen.getByTestId("run-duration");
    expect(timer.textContent).toBe("0s");

    // Advance 3 seconds
    await act(async () => {
      vi.advanceTimersByTime(3000);
      await Promise.resolve();
    });
    expect(timer.textContent).toBe("3s");

    // Transition to terminal run
    currentRun = terminalRun;
    await act(async () => {
      vi.advanceTimersByTime(1000);
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(1000);
      await Promise.resolve();
    });

    // Terminal run duration should freeze at 5s
    expect(screen.getByTestId("run-duration").textContent).toBe("5s");

    // Advancing more time should keep it frozen at 5s
    await act(async () => {
      vi.advanceTimersByTime(10000);
      await Promise.resolve();
    });
    expect(screen.getByTestId("run-duration").textContent).toBe("5s");
  });

  it("safely clamps invalid or future timestamps to 0s", async () => {
    const baseTime = new Date("2026-10-16T12:00:00.000Z").getTime();
    vi.setSystemTime(baseTime);

    const futureRun: RunReport = {
      ...mockRun,
      id: "run-future",
      status: "running",
      createdAt: new Date(baseTime + 60000).toISOString(),
      completedAt: undefined,
    };

    vi.spyOn(api, "getRun").mockResolvedValue(futureRun);

    render(<Dashboard />);
    await act(async () => { await Promise.resolve(); });

    expect(screen.getByTestId("run-duration").textContent).toBe("0s");
  });

  it("does not show an expiry hint when metadata is absent", async () => {
    vi.setSystemTime(new Date("2026-10-16T12:00:00.000Z"));
    vi.spyOn(api, "getRun").mockResolvedValue(mockRun);

    render(<Dashboard />);
    await screen.findByText("run-123");

    expect(screen.queryByText(/Best-effort report retention deadline/)).toBeNull();
    expect(screen.getByRole("heading", { name: "Execution report" })).toBeDefined();
  });

  it("shows a localized best-effort expiry hint for a future deadline", async () => {
    vi.setSystemTime(new Date("2026-10-16T12:00:00.000Z"));
    const expiresAt = "2026-10-16T13:00:00.000Z";
    vi.spyOn(api, "getRun").mockResolvedValue({ ...mockRun, expiresAt });

    render(<Dashboard />);
    await screen.findByText("run-123");

    const hint = screen.getByText(/Best-effort report retention deadline/);
    expect(hint.textContent).toContain(
      new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(expiresAt)),
    );
    expect(hint.querySelector("time")?.getAttribute("dateTime")).toBe(expiresAt);
    expect(hint.textContent).toContain("local time");
    expect(hint.textContent).toContain("Retention is not guaranteed");
  });

  it("keeps the loaded report visible and shows the hint after its deadline", async () => {
    vi.setSystemTime(new Date("2026-10-16T12:00:00.000Z"));
    const expiresAt = "2026-10-16T11:00:00.000Z";
    vi.spyOn(api, "getRun").mockResolvedValue({ ...mockRun, expiresAt });

    render(<Dashboard />);
    await screen.findByText("run-123");

    expect(screen.getByText(/Best-effort report retention deadline/)).toBeDefined();
    expect(screen.getByRole("heading", { name: "Execution report" })).toBeDefined();
  });

  it("ignores malformed expiry metadata without hiding the report", async () => {
    vi.setSystemTime(new Date("2026-10-16T12:00:00.000Z"));
    vi.spyOn(api, "getRun").mockResolvedValue({ ...mockRun, expiresAt: "not-a-date" });

    render(<Dashboard />);
    await screen.findByText("run-123");

    expect(screen.queryByText(/Best-effort report retention deadline/)).toBeNull();
    expect(screen.getByRole("heading", { name: "Execution report" })).toBeDefined();
  });
});

describe("Dashboard Skip Link (#44)", () => {
  beforeEach(() => {
    vi.spyOn(api, "listScenarios").mockResolvedValue(mockScenarios);
    mockSearchParams = new URLSearchParams();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders a skip link pointing to #main-content and moves focus on activation", async () => {
    render(<Dashboard />);
    await act(async () => { await Promise.resolve(); });

    const skipLink = screen.getByRole("link", { name: "Skip to main content" });
    expect(skipLink).toBeDefined();
    expect(skipLink.getAttribute("href")).toBe("#main-content");

    const mainContent = document.getElementById("main-content");
    expect(mainContent).toBeDefined();
    expect(mainContent?.getAttribute("tabindex")).toBe("-1");

    const focusSpy = vi.spyOn(mainContent!, "focus");
    fireEvent.click(skipLink);
    expect(focusSpy).toHaveBeenCalled();
  });
});

describe("Dashboard Report Download Feedback (#45)", () => {
  beforeEach(() => {
    vi.spyOn(api, "listScenarios").mockResolvedValue(mockScenarios);
    mockSearchParams = new URLSearchParams({ runId: "run-123" });
    if (!window.URL.createObjectURL) {
      window.URL.createObjectURL = vi.fn();
    }
    if (!window.URL.revokeObjectURL) {
      window.URL.revokeObjectURL = vi.fn();
    }
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("handles successful download and releases object URL", async () => {
    vi.spyOn(api, "getRun").mockResolvedValue(mockRun);
    const downloadMock = vi.spyOn(api, "downloadReport").mockResolvedValue(mockRun);

    const createUrlSpy = vi.spyOn(window.URL, "createObjectURL").mockReturnValue("blob:mock-url");
    const revokeUrlSpy = vi.spyOn(window.URL, "revokeObjectURL").mockImplementation(() => {});

    render(<Dashboard />);
    await screen.findByText("run-123");

    const downloadButton = screen.getByRole("button", { name: /download json report/i });
    expect(downloadButton).toBeDefined();

    await act(async () => {
      fireEvent.click(downloadButton);
      await Promise.resolve();
    });

    expect(downloadMock).toHaveBeenCalledWith("run-123");
    expect(createUrlSpy).toHaveBeenCalled();
    expect(revokeUrlSpy).toHaveBeenCalledWith("blob:mock-url");
  });

  it("handles 404, 409, and 503 download errors with distinct feedback", async () => {
    vi.spyOn(api, "getRun").mockResolvedValue(mockRun);
    const downloadMock = vi.spyOn(api, "downloadReport");

    // 404 error
    downloadMock.mockRejectedValueOnce(new api.ApiError("Not found", "RUN_NOT_FOUND", 404));

    render(<Dashboard />);
    await screen.findByText("run-123");

    const downloadButton = screen.getByRole("button", { name: /download json report/i });

    await act(async () => {
      fireEvent.click(downloadButton);
      await Promise.resolve();
    });

    expect(screen.getByText("Report expired or not found. Please run the scenario again.")).toBeDefined();

    // 409 error
    downloadMock.mockRejectedValueOnce(new api.ApiError("Incomplete", "RUN_NOT_COMPLETE", 409));
    await act(async () => {
      fireEvent.click(downloadButton);
      await Promise.resolve();
    });
    expect(screen.getByText("Report is not complete yet. Please wait for the run to finish.")).toBeDefined();

    // 503 error
    downloadMock.mockRejectedValueOnce(new api.ApiError("Service unavailable", "DATABASE_UNAVAILABLE", 503));
    await act(async () => {
      fireEvent.click(downloadButton);
      await Promise.resolve();
    });
    expect(screen.getByText("Backend service is temporarily unavailable. Please try again shortly.")).toBeDefined();
  });
});

describe("Dashboard bulk scenario export (#366)", () => {
  beforeEach(() => {
    vi.spyOn(api, "listScenarios").mockResolvedValue(mockScenarios);
    mockSearchParams = new URLSearchParams();
    if (!window.URL.createObjectURL) window.URL.createObjectURL = vi.fn();
    if (!window.URL.revokeObjectURL) window.URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("exports only selected Testnet scenarios and releases the generated file URL", async () => {
    const detailFor = (id: string): api.ScenarioDetail => {
      const summary = mockScenarios.find((scenario) => scenario.id === id);
      if (!summary) throw new Error(`Unknown scenario ${id}`);
      return {
        ...summary,
        network: "testnet",
        schemaVersion: 1,
        accounts: [],
        assets: [],
        steps: [{ id: "payment", type: "payment", amount: "12.0000001" }],
        assertions: [],
      };
    };
    const getScenarioMock = vi.spyOn(api, "getScenario")
      .mockImplementation(async (id) => detailFor(id));
    const createUrlSpy = vi.spyOn(window.URL, "createObjectURL").mockReturnValue("blob:scenario-bundle");
    const revokeUrlSpy = vi.spyOn(window.URL, "revokeObjectURL").mockImplementation(() => {});
    const anchorClickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    render(<Dashboard />);
    await screen.findByText("03 AVAILABLE");

    fireEvent.click(screen.getByRole("button", { name: "Select XLM payment for export" }));
    fireEvent.click(screen.getByRole("button", { name: "Select Issued asset payment for export" }));
    fireEvent.click(screen.getByRole("button", { name: "Export selected JSON" }));

    await waitFor(() => expect(createUrlSpy).toHaveBeenCalledWith(expect.any(Blob)));
    expect(getScenarioMock.mock.calls.map(([id]) => id)).toEqual(["xlm-payment", "issued-asset-payment"]);
    expect(anchorClickSpy).toHaveBeenCalledTimes(1);
    expect(revokeUrlSpy).toHaveBeenCalledWith("blob:scenario-bundle");
  });

  it("shows malformed detail errors and does not create a partial export", async () => {
    vi.spyOn(api, "getScenario").mockRejectedValue(
      new api.ApiError("The server returned an invalid response. Please try again.", "INVALID_RESPONSE", 200),
    );
    const createUrlSpy = vi.spyOn(window.URL, "createObjectURL").mockReturnValue("blob:unused");

    render(<Dashboard />);
    await screen.findByText("03 AVAILABLE");
    fireEvent.click(screen.getByRole("button", { name: "Select XLM payment for export" }));
    fireEvent.click(screen.getByRole("button", { name: "Export selected JSON" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("INVALID_RESPONSE");
    expect(createUrlSpy).not.toHaveBeenCalled();
  });
});

