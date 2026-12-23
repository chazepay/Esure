"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter, usePathname, useSearchParams } from "next/navigation";
import { ApiError, compareAssertionEvidence, deterministicJsonString, findMatchingAssertion, getRun, getScenario, listScenarios, startRun, type AssertionResult, type JsonValue, type RunReport, type ScenarioPreview, type ScenarioPreviewEntry, type ScenarioSummary } from "@/lib/api";

const terminalStatuses = new Set(["passed", "failed"]);
const scenarioPreviewItemLimit = 20;

interface RecentRunEntry { id: string; scenarioId: string; timestamp: number; }

function getRecentRuns(): RecentRunEntry[] {
  try {
    return parseFavoriteIds(localStorage.getItem(FAVORITES_STORAGE_KEY));
  } catch {
    return [];
  }
}

function saveRecentRun(entry: RecentRunEntry): void {
  try {
    const existing = getRecentRuns().filter((r) => r.id !== entry.id);
    const updated = [entry, ...existing].slice(0, RECENT_RUNS_MAX);
    localStorage.setItem(RECENT_RUNS_STORAGE_KEY, JSON.stringify(updated));
  } catch {
    // ignore storage errors
  }
}

function clearRecentRuns(): void {
  try { localStorage.removeItem(RECENT_RUNS_STORAGE_KEY); } catch { /* ignore */ }
}

function getFavorites(): Set<string> {
  try {
    const stored = localStorage.getItem(FAVORITES_STORAGE_KEY);
    return new Set(stored ? JSON.parse(stored) : []);
  } catch {
    return new Set();
  }
}

export type ScenarioFilter = "all" | "xlm" | "issued-asset" | "expected-failure" | "favorites";
export type ReportFilter = "all" | "failed";
export type SortOrder = "name-asc" | "name-desc" | "id-asc";

export const TERMINAL_STATUSES: Set<RunReport["status"]> = new Set(["passed", "failed"]);

const CATALOGUE_FILTER_PARAMS = ["filter", "category", "scenarioFilter"] as const;

export const FILTER_OPTIONS: { key: ScenarioFilter; label: string }[] = [
  { key: "all", label: "All" },
  { key: "xlm", label: "XLM" },
  { key: "issued-asset", label: "Issued Asset" },
  { key: "expected-failure", label: "Expected Failure" },
  { key: "favorites", label: "Favorites" },
];

const FILTER_DEBOUNCE_MS = 300;

function readScenarioFilter(value: string | null): ScenarioFilter {
  return FILTER_OPTIONS.find((option) => option.key === value)?.key ?? "all";
}

export function filterScenario(scenario: ScenarioSummary, filter: ScenarioFilter): boolean {
  if (filter === "all") return true;
  const text = `${scenario.id} ${scenario.name} ${scenario.description}`.toLowerCase();
  if (filter === "xlm") return text.includes("xlm");
  if (filter === "issued-asset") return text.includes("issued") || text.includes("testusd") || scenario.id === "issued-asset-payment";
  if (filter === "expected-failure") return text.includes("fail") || text.includes("missing-trustline") || scenario.id === "missing-trustline";
  if (filter === "favorites") return favoriteIds.has(scenario.id);
  return true;
}

export function getCatalogueFilterFromParams(params: URLSearchParams): ScenarioFilter {
  for (const key of CATALOGUE_FILTER_PARAMS) {
    const value = params.get(key);
    if (value && FILTER_OPTIONS.some((option) => option.key === value)) {
      return value as ScenarioFilter;
    }
  }
  return "all";
}

export function Dashboard() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const searchParamsString = searchParams?.toString() ?? "";
  const filterParam = new URLSearchParams(searchParamsString).get("filter");

  const [scenarios, setScenarios] = useState<ScenarioSummary[]>([]);
  const [filter, setFilter] = useState<ScenarioFilter>(() => readScenarioFilter(filterParam));
  const [selectedId, setSelectedId] = useState<string>("");
  const [run, setRun] = useState<RunReport | null>(null);
  const previousRunRef = useRef<RunReport | null>(null);
  const [scenarioPreview, setScenarioPreview] = useState<ScenarioPreview | null>(null);
  const [scenarioPreviewLoading, setScenarioPreviewLoading] = useState(false);
  const [scenarioPreviewError, setScenarioPreviewError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [catalogueError, setCatalogueError] = useState<string | null>(null);
  const [pollingError, setPollingError] = useState<string | null>(null);
  const [consecutiveFailures, setConsecutiveFailures] = useState(0);
  const [isOffline, setIsOffline] = useState(false);
  const [isBrowserOffline, setIsBrowserOffline] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<"report" | "compare">("report");
  // #32 — Scenario preview panel
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [previewScenario, setPreviewScenario] = useState<ScenarioDetail | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewDownloadError, setPreviewDownloadError] = useState<string | null>(null);
  const previewAbortRef = useRef<AbortController | null>(null);
  // #198 — Scenario definition download
  const [defDownloading, setDefDownloading] = useState(false);
  const [defDownloadError, setDefDownloadError] = useState<string | null>(null);

  // #39 — Rate-limit countdown (seconds remaining before retry is allowed)
  const [rateLimitCountdown, setRateLimitCountdown] = useState<number | null>(null);
  const rateLimitTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // #42 — ARIA live region: tracks last announcement to deduplicate
  const [liveAnnouncement, setLiveAnnouncement] = useState<string>("");
  const lastAnnouncedRef = useRef<string>("");
  const prevCatalogueErrorRef = useRef<string | null>(null);
  const prevPollingErrorRef = useRef<string | null>(null);

  // Search state — preserved while a run is in progress (#29)
  const [searchQuery, setSearchQuery] = useState<string>("");

  // Sort state (#30)
  const [sortOrder, setSortOrder] = useState<SortOrder>("name-asc");

  // Favorites state (#154)
  const [favorites, setFavorites] = useState<Set<string>>(() => getFavorites());
  // Recent runs state (#201)
  const [recentRuns, setRecentRuns] = useState<RecentRunEntry[]>(() => getRecentRuns());
  const reconnectedRef = useRef(false);
  const browserOfflineRef = useRef(false);

  const [bulkExportIds, setBulkExportIds] = useState<Set<string>>(() => new Set());
  const [exportingScenarios, setExportingScenarios] = useState(false);
  const [bulkExportError, setBulkExportError] = useState<string | null>(null);

  // Idempotency key for run creation (#151)
  const [runIdempotencyKey, setRunIdempotencyKey] = useState<string>(() => crypto.randomUUID());

  const runIdParam = searchParams?.get("runId");

  useEffect(() => {
    function handleOffline() {
      browserOfflineRef.current = true;
      setIsBrowserOffline(true);
    }

    function handleOnline() {
      if (browserOfflineRef.current) reconnectedRef.current = true;
      browserOfflineRef.current = false;
      setIsBrowserOffline(false);
    }

    browserOfflineRef.current = !navigator.onLine;
    setIsBrowserOffline(browserOfflineRef.current);
    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", handleOnline);

    return () => {
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("online", handleOnline);
    };
  }, []);

  // --- #31: read category from URL on first render ---
  const [filter, setFilter] = useState<ScenarioFilter>(() =>
    parseCategory(searchParams?.get("category") ?? null),
  );
  const categoryTabRefs = useRef<Partial<Record<ScenarioFilter, HTMLButtonElement>>>({});

  // Sync filter, search, and sort with URL (#31, #153)
  const prevStateRef = useRef<{ filter: ScenarioFilter; search: string; sort: SortOrder }>({
    filter,
    search: searchQuery,
    sort: sortOrder,
  });

  useEffect(() => {
    const state = { filter, search: searchQuery, sort: sortOrder };
    if (
      prevStateRef.current.filter === filter &&
      prevStateRef.current.search === searchQuery &&
      prevStateRef.current.sort === sortOrder
    ) {
      return;
    }
    prevStateRef.current = state;

    const newParams = new URLSearchParams(searchParams?.toString() ?? "");
    if (filter === "all") {
      newParams.delete("category");
    } else {
      newParams.set("category", filter);
    }
    if (searchQuery.trim()) {
      newParams.set("search", searchQuery.trim());
    } else {
      newParams.delete("search");
    }
    if (sortOrder !== "name-asc") {
      newParams.set("sort", sortOrder);
    } else {
      newParams.delete("sort");
    }
    router.replace(pathname + (newParams.toString() ? "?" + newParams.toString() : ""), { scroll: false });
  }, [filter, searchQuery, sortOrder, pathname, router, searchParams]);

  // Keep state in sync when URL changes via back/forward (#31, #153)
  useEffect(() => {
    const urlCategory = searchParams?.get("category") ?? null;
    const urlSearch = searchParams?.get("search") ?? "";
    const urlSort = searchParams?.get("sort") ?? "name-asc";

    const parsed = parseCategory(urlCategory);
    setFilter((prev) => (prev !== parsed ? parsed : prev));
    setSearchQuery((prev) => (prev !== urlSearch ? urlSearch : prev));
    setSortOrder((prev) => (prev !== (urlSort as SortOrder) ? (urlSort as SortOrder) : prev));
  }, [searchParams]);

  const [restoringRun, setRestoringRun] = useState(false);
  const [restorationError, setRestorationError] = useState<string | null>(null);

  const updateRun = useCallback((next: RunReport | null) => {
    setRun((current) => {
      if (next === null) {
        previousRunRef.current = null;
      } else if (current && current.id === next.id) {
        previousRunRef.current = current;
      } else if (current) {
        previousRunRef.current = null;
      }
      return next;
    });
  }, []);

  useEffect(() => {
    setFilter(readScenarioFilter(filterParam));
  }, [filterParam, pathname]);

  useEffect(() => {
    const newParams = new URLSearchParams(searchParamsString);
    if (filter === "all") {
      newParams.delete("filter");
    } else {
      newParams.set("filter", filter);
    }

    const updatedSearchParams = newParams.toString();
    if (updatedSearchParams === searchParamsString) return;

    const timeoutId = window.setTimeout(() => {
      router.replace(pathname + (updatedSearchParams ? `?${updatedSearchParams}` : ""), { scroll: false });
    }, FILTER_DEBOUNCE_MS);

    return () => window.clearTimeout(timeoutId);
  }, [filter, pathname, router, searchParamsString]);

  useEffect(() => {
    if (!runIdParam || run) return;
    
    let active = true;
    const controller = new AbortController();
    setRestoringRun(true);
    setRestorationError(null);

    getRun(runIdParam, controller.signal)
      .then((restored) => {
        if (!active) return;
        updateRun(restored);
        setSelectedId(restored.scenarioId);
      })
      .catch((reason: unknown) => {
        if (!active) return;
        if (reason instanceof DOMException && reason.name === "AbortError") return;
        setRestorationError(readError(reason));
      })
      .finally(() => {
        if (active) setRestoringRun(false);
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [runIdParam, run, updateRun]);

  function clearRestoration() {
    setRestorationError(null);
    const newParams = new URLSearchParams(searchParams?.toString() ?? "");
    newParams.delete("runId");
    router.replace(pathname + (newParams.toString() ? "?" + newParams.toString() : ""), { scroll: false });
  }

  function clearCatalogueFilter() {
    setFilter("all");
    const newParams = new URLSearchParams(searchParams?.toString() ?? "");
    for (const key of CATALOGUE_FILTER_PARAMS) newParams.delete(key);
    router.replace(pathname + (newParams.toString() ? "?" + newParams.toString() : ""), { scroll: false });
  }

  function selectCatalogueFilter(next: ScenarioFilter) {
    setFilter(next);
    const newParams = new URLSearchParams(searchParams?.toString() ?? "");
    for (const key of CATALOGUE_FILTER_PARAMS) newParams.delete(key);
    if (next !== "all") newParams.set("category", next);
    router.replace(pathname + (newParams.toString() ? "?" + newParams.toString() : ""), { scroll: false });
  }

  const loadScenarios = useCallback(() => {
    let active = true;
    const controller = new AbortController();
    
    setLoading(true);
    setCatalogueError(null);
    
    listScenarios(controller.signal)
      .then((items) => {
        if (!active) return;
        setScenarios(items);
      })
      .catch((reason: unknown) => {
        if (!active) return;
        if (reason instanceof DOMException && reason.name === "AbortError") return;
        setCatalogueError(readError(reason));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
      
    return () => {
      active = false;
      controller.abort();
    };
  }, []);

  useEffect(() => {
    return loadScenarios();
  }, [loadScenarios]);

  const favoriteIds = useMemo(() => new Set(favorites), [favorites]);
  const filteredScenarios = useMemo(() => {
    return scenarios.filter((s) => filterScenario(s, filter, favoriteIds));
  }, [scenarios, filter, favoriteIds]);

  useEffect(() => {
    if (filteredScenarios.length > 0) {
      if (!filteredScenarios.some((s) => s.id === selectedId)) {
        setSelectedId(filteredScenarios[0].id);
      }
    } else {
      setSelectedId("");
    }
  }, [filteredScenarios, selectedId]);

  useEffect(() => {
    if (!selectedId) {
      setScenarioPreview(null);
      setScenarioPreviewLoading(false);
      setScenarioPreviewError(null);
      return;
    }

    let active = true;
    const controller = new AbortController();
    setScenarioPreview(null);
    setScenarioPreviewLoading(true);
    setScenarioPreviewError(null);

    getScenario(selectedId, controller.signal)
      .then((preview) => {
        if (active) setScenarioPreview(preview);
      })
      .catch((reason: unknown) => {
        if (!active) return;
        if (reason instanceof DOMException && reason.name === "AbortError") return;
        setScenarioPreviewError(readError(reason));
      })
      .finally(() => {
        if (active) setScenarioPreviewLoading(false);
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [selectedId]);

  useEffect(() => {
    if (!run || terminalStatuses.has(run.status)) return;
    if (consecutiveFailures >= 5) return; // Exhausted retries

    const activeRunId = run.id;
    let active = true;
    let timerId: number | null = null;
    let inFlightController: AbortController | null = null;
    let requestVersion = 0;
    let wasVisible = document.visibilityState !== "hidden";

    async function poll() {
      if (!active || !wasVisible || inFlightController) return;
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }

      const currentRequestVersion = ++requestVersion;
      const controller = new AbortController();
      inFlightController = controller;

      try {
        const updatedRun = await getRun(run!.id, controller.signal);
        if (!active) return;
        updateRun(updatedRun);
        setConsecutiveFailures(0);
        setPollingError(null);
      } catch (reason: unknown) {
        if (!active || currentRequestVersion !== requestVersion) return;
        if (reason instanceof DOMException && reason.name === "AbortError") return;

        if (reason instanceof ApiError && reason.code === "RUN_NOT_FOUND") {
          updateRun(null);
          clearRestoration(); // Clear from URL as well
          setError("The requested run could not be found. It may have expired.");
          return;
        }

        setPollingError(readError(reason));
        setConsecutiveFailures((prev) => prev + 1);
      } finally {
        if (inFlightController === controller) inFlightController = null;
      }
    }

    function schedule(delay: number) {
      if (!active || !wasVisible) return;
      timerId = window.setTimeout(() => {
        timerId = null;
        void poll();
      }, delay);
    }

    function handleVisibilityChange() {
      const visible = document.visibilityState !== "hidden";
      if (visible === wasVisible) return;
      wasVisible = visible;

      if (!visible) {
        if (timerId !== null) {
          window.clearTimeout(timerId);
          timerId = null;
        }
        requestVersion += 1;
        inFlightController?.abort();
        inFlightController = null;
        return;
      }

      void poll();
    }

    const delay = consecutiveFailures === 0 ? 1000 : Math.pow(2, consecutiveFailures - 1) * 1000;
    document.addEventListener("visibilitychange", handleVisibilityChange);
    if (reconnectRead) {
      reconnectedRef.current = false;
      void poll();
    } else {
      schedule(delay);
    }

    return () => {
      active = false;
      requestVersion += 1;
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      inFlightController?.abort();
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [run, consecutiveFailures, updateRun]);

  const selected = useMemo(() => scenarios.find((scenario) => scenario.id === selectedId), [scenarios, selectedId]);
  const selectedVersion = selected
    ? runVersionSelection?.scenarioId === selected.id ? runVersionSelection.version : selected.version
    : undefined;

  async function handlePreviewVersion(version: number) {
    if (!previewId) return;
    setPreviewLoading(true);
    setPreviewError(null);
    try {
      const detail = await getScenarioVersion(previewId, version);
      setPreviewScenario(detail);
      setSelectedId(previewId);
      setRunVersionSelection({ scenarioId: previewId, version });
    } catch (reason) {
      setPreviewError(readError(reason));
    } finally {
      setPreviewLoading(false);
    }
  }

  function handlePreviewDownload() {
    if (!previewScenario) return;
    setPreviewDownloadError(null);
    try {
      const definition = createAuthorableScenario(previewScenario);
      const blob = new Blob([JSON.stringify(definition, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      try {
        anchor.href = url;
        anchor.download = getScenarioJsonFilename(definition.id, definition.version);
        document.body.appendChild(anchor);
        anchor.click();
      } finally {
        anchor.remove();
        URL.revokeObjectURL(url);
      }
    } catch (reason: unknown) {
      setPreviewDownloadError(readError(reason));
    }
  }

  async function handleRun() {
    if (!selected || !selectedId) return;
    setIsOffline(false);
    setImportError(null);
    setViewMode("report");
    if (rateLimitCountdown !== null) return;
    setStarting(true);
    setError(null);
    updateRun(null);
    try {
      const newRun = await startRun(selectedId);
      updateRun(newRun);
      const newParams = new URLSearchParams(searchParams?.toString() ?? "");
      newParams.set("runId", newRun.id);
      router.replace(pathname + "?" + newParams.toString(), { scroll: false });
    } catch (reason) {
      if (reason instanceof RateLimitError) {
        const delay = reason.retryAfterSeconds ?? 10;
        setRateLimitCountdown(delay);
        if (rateLimitTimerRef.current !== null) clearInterval(rateLimitTimerRef.current);
        rateLimitTimerRef.current = setInterval(() => {
          setRateLimitCountdown((prev) => {
            if (prev === null || prev <= 1) {
              if (rateLimitTimerRef.current !== null) { clearInterval(rateLimitTimerRef.current); rateLimitTimerRef.current = null; }
              return null;
            }
            return prev - 1;
          });
        }, 1000);
        setError(`Rate limited. Retry in ${delay}s.`);
      } else {
        setError(readError(reason));
      }
    } finally {
      setStarting(false);
    }
  }

  function toggleBulkExport(scenarioId: string) {
    setBulkExportIds((current) => {
      const updated = new Set(current);
      if (updated.has(scenarioId)) {
        updated.delete(scenarioId);
      } else if (updated.size < MAX_BULK_EXPORT_SCENARIOS) {
        updated.add(scenarioId);
      }
      return updated;
    });
    setBulkExportError(null);
  }

  async function handleBulkExport() {
    if (exportingScenarios || bulkExportIds.size === 0) return;
    const selectedScenarios = scenarios.filter((scenario) => bulkExportIds.has(scenario.id));
    if (selectedScenarios.length !== bulkExportIds.size) {
      setBulkExportError("The selected scenarios are no longer available. Refresh the catalogue and try again.");
      return;
    }

    setExportingScenarios(true);
    setBulkExportError(null);
    try {
      const details = await Promise.all(selectedScenarios.map((scenario) => getScenario(scenario.id)));
      const stale = details.find((detail, index) => {
        const summary = selectedScenarios[index];
        return !summary
          || detail.id !== summary.id
          || detail.version !== summary.version
          || detail.contentHash !== summary.contentHash;
      });
      if (stale) {
        throw new Error("A selected scenario changed while preparing the export. Refresh the catalogue and try again.");
      }

      const bundle = createScenarioBundle(details);
      const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      try {
        anchor.href = url;
        anchor.download = "esure-scenario-bundle.json";
        document.body.appendChild(anchor);
        anchor.click();
      } finally {
        anchor.remove();
        URL.revokeObjectURL(url);
      }
    } catch (reason: unknown) {
      setBulkExportError(readError(reason));
    } finally {
      setExportingScenarios(false);
    }
  }

  function toggleFavorite(scenarioId: string) {
    setFavorites((prev) => {
      const updated = new Set(prev);
      if (updated.has(scenarioId)) {
        updated.delete(scenarioId);
      } else if (updated.size < MAX_FAVORITES) {
        updated.add(scenarioId);
      }
      writeFavorites([...updated]);
      return updated;
    });
  }

  async function handleImportReport(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setImportError(null);
    try {
      const text = await file.text();
      const report = parseReportJson(text, MAX_REPORT_FILE_BYTES);
      setRun(report);
      setIsOffline(true);
      setViewMode("report");
      e.target.value = "";
    } catch (err) {
      setImportError(err instanceof Error ? err.message : "Failed to import report.");
    }
  }

  function handleExitOffline() {
    setIsOffline(false);
    setImportError(null);
    setRun(null);
  }

  const isRunning = !!run && !terminalStatuses.has(run.status);

  return (
    <main>
      <a
        href="#main-content"
        className="skip-link"
        onClick={(e) => {
          e.preventDefault();
          const target = document.getElementById("main-content");
          if (target) {
            target.focus();
            target.scrollIntoView?.();
          }
        }}
      >
        Skip to main content
      </a>
      {/* #42 — Polite ARIA live region for run lifecycle announcements */}
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
        id="run-live-region"
      >
        {liveAnnouncement}
      </div>
      <header className="topbar shell">
        <a className="brand" href="#top" aria-label="Esure home">
          <img className="brand-mark" src="/esure-mark.svg" width="38" height="38" alt="" aria-hidden="true" />
          <span>esure</span>
        </a>
        <a className="docs-link" href="https://developers.stellar.org" target="_blank" rel="noreferrer">Docs <ArrowIcon /></a>
      </header>

      <section className="hero shell" id="top">
        <div>
          <p className="eyebrow">PAYMENT SCENARIO LAB</p>
          <h1>Know it works<br /><span>before it ships.</span></h1>
          <p className="lede">Run repeatable Stellar payment flows on Testnet. See every operation, ledger confirmation, and assertion in one readable report.</p>
        </div>
        <div className="hero-orbit" aria-hidden="true">
          <div className="scene-glow" />
          <div className="scene-grid" />
          <div className="orbit-stage">
            <div className="orbit orbit-one" />
            <div className="orbit orbit-two" />
            <div className="orbit orbit-three" />
            <span className="orbit-core"><span className="core-pulse" /><img src="/esure-mark.svg" width="66" height="66" alt="" /></span>
            <i className="satellite one" />
            <i className="satellite two" />
            <i className="satellite three" />
          </div>
          <div className="signal-card transaction-card"><span className="signal-icon">↗</span><span><b>Payment sent</b><small>100 TESTUSD</small></span></div>
          <div className="signal-card ledger-card"><span className="signal-dot" /><span><b>Ledger closed</b><small>3.4 seconds</small></span></div>
          <div className="verified-chip"><CheckIcon /> VERIFIED</div>
        </div>
      </section>

      <section className="workspace shell" id="main-content" tabIndex={-1}>
        <div className="section-heading">
          <div><p className="eyebrow">01 / CHOOSE A FLOW</p><h2>Test scenarios</h2></div>
          <span className="scenario-count">{filteredScenarios.length.toString().padStart(2, "0")} AVAILABLE</span>
        </div>

        {/* Filters row */}
        <div
          className="scenario-filters"
          role="tablist"
          aria-label="Scenario filter options"
          aria-describedby="scenario-filter-instructions"
        >
          {FILTER_OPTIONS.map((option) => (
            <button
              key={option.key}
              id={`scenario-tab-${option.key}`}
              ref={(element) => {
                categoryTabRefs.current[option.key] = element ?? undefined;
              }}
              type="button"
              role="tab"
              aria-selected={filter === option.key}
              tabIndex={filter === option.key ? 0 : -1}
              aria-controls="scenario-grid"
              className={`filter-pill ${filter === option.key ? "active" : ""}`}
              onClick={() => selectCatalogueFilter(option.key)}
            >
              {option.label}
            </button>
          ))}
        </div>
        <p id="scenario-filter-instructions" className="sr-only">
          Use the Left and Right Arrow keys or Home and End to move between filters. Press Enter or Space to apply the focused filter.
        </p>

        {/* Search + Sort toolbar (#29 #30) */}
        <div className="catalogue-toolbar">
          <div className="search-field">
            <label htmlFor="scenario-search" className="search-label">Search</label>
            <div className="search-input-wrap">
              <SearchIcon />
              <input
                id="scenario-search"
                type="search"
                className="search-input"
                placeholder="Name, ID, or description…"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                aria-label="Search scenarios by name, ID, or description"
              />
              {searchQuery && (
                <button
                  type="button"
                  className="search-clear"
                  aria-label="Clear search"
                  onClick={() => setSearchQuery("")}
                >
                  ×
                </button>
              )}
            </div>
          </div>

          <div className="sort-field">
            <label htmlFor="scenario-sort" className="sort-label">Sort</label>
            <div className="sort-select-wrap">
              <select
                id="scenario-sort"
                className="sort-select"
                value={sortOrder}
                onChange={(e) => setSortOrder(e.target.value as SortOrder)}
                aria-label={`Sort scenarios: ${SORT_OPTIONS.find((o) => o.key === sortOrder)?.label}`}
              >
                {SORT_OPTIONS.map((o) => (
                  <option key={o.key} value={o.key}>{o.label}</option>
                ))}
              </select>
              <ChevronIcon />
            </div>
          </div>
        </div>

        <div className="bulk-export-toolbar">
          <p role="status" aria-live="polite">
            {bulkExportIds.size} of {MAX_BULK_EXPORT_SCENARIOS} scenarios selected for export
          </p>
          <button
            type="button"
            className="run-button run-button--secondary"
            disabled={bulkExportIds.size === 0 || exportingScenarios}
            onClick={handleBulkExport}
          >
            {exportingScenarios ? "Preparing export…" : "Export selected JSON"}
          </button>
        </div>
        {bulkExportError && <div className="preview-error" role="alert">{bulkExportError}</div>}

        {error && <div className="error-banner" role="alert"><WarningIcon /><div><strong>Couldn&apos;t complete the request</strong><span>{error}</span></div></div>}
        {pollingError && (
          <div className="error-banner" role="alert">
            <WarningIcon />
            <div>
              <strong>Monitoring paused</strong>
              <span>{pollingError}</span>
            </div>
            {consecutiveFailures >= 5 && (
              <button type="button" className="run-button run-button--secondary" style={{ marginLeft: "auto", minWidth: "auto", padding: "8px 12px" }} onClick={() => setConsecutiveFailures(0)}>
                Resume Monitoring
              </button>
            )}
          </div>
        )}

        <div
          className="scenario-grid"
          id="scenario-grid"
          role="tabpanel"
          aria-labelledby={`scenario-tab-${filter}`}
          tabIndex={0}
          aria-busy={loading}
        >
          {loading ? (
            [1, 2, 3].map((item) => <div className="scenario-card skeleton" key={item} />)
          ) : catalogueError ? (
            <div className="empty-scenarios" role="alert" aria-live="polite">
              <strong>Couldn&apos;t load scenarios</strong>
              <p>{catalogueError}</p>
              <button type="button" className="run-button run-button--secondary" style={{ marginTop: '16px', minWidth: 'auto', padding: '10px 16px' }} onClick={loadScenarios}>Retry</button>
            </div>
          ) : filteredScenarios.length === 0 ? (
            <div
              className="empty-scenarios"
              role="status"
              aria-live="polite"
              aria-label="No matching Testnet scenarios"
              aria-describedby="empty-scenarios-context"
            >
              <strong id="empty-scenarios-title">No scenarios found</strong>
              <p id="empty-scenarios-context">
                No Testnet scenarios match &quot;{FILTER_OPTIONS.find((o) => o.key === filter)?.label ?? "All"}&quot;.
                Clear the filter to show all available scenarios.
              </p>
              <button
                type="button"
                className="run-button run-button--secondary empty-scenarios-clear"
                aria-label={`Clear scenario filter: ${FILTER_OPTIONS.find((o) => o.key === filter)?.label ?? "All"}`}
                onClick={clearCatalogueFilter}
              >
                Clear filter
              </button>
            </div>
          ) : (
            filteredScenarios.map((scenario, index) => (
              <div
                role="button"
                tabIndex={0}
                className={`scenario-card ${selectedId === scenario.id ? "selected" : ""}`}
                key={scenario.id}
                id={`scenario-card-${scenario.id}`}
                onClick={() => { setSelectedId(scenario.id); setRunVersionSelection(null); }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    setSelectedId(scenario.id);
                    setRunVersionSelection(null);
                  }
                }}
              >
                <span className="card-index">0{index + 1}</span>
                <ScenarioIcon kind={scenario.id} />
                <span className="scenario-name">{scenario.name}</span>
                <span className="scenario-description">{scenario.description}</span>
                <span className="version">V{scenario.version}</span>
                <button
                  type="button"
                  className={`bulk-select-btn ${bulkExportIds.has(scenario.id) ? "active" : ""}`}
                  aria-label={`${bulkExportIds.has(scenario.id) ? "Remove" : "Select"} ${scenario.name} ${bulkExportIds.has(scenario.id) ? "from" : "for"} export`}
                  aria-pressed={bulkExportIds.has(scenario.id)}
                  disabled={!bulkExportIds.has(scenario.id) && bulkExportIds.size >= MAX_BULK_EXPORT_SCENARIOS}
                  onClick={(event) => {
                    event.stopPropagation();
                    toggleBulkExport(scenario.id);
                  }}
                >
                  {bulkExportIds.has(scenario.id) ? "Selected" : "Select"}
                </button>
                <button
                  type="button"
                  className={`favorite-btn ${favorites.has(scenario.id) ? "active" : ""}`}
                  aria-label={`${favorites.has(scenario.id) ? "Remove from" : "Add to"} favorites`}
                  aria-pressed={favorites.has(scenario.id)}
                  disabled={!favorites.has(scenario.id) && favorites.size >= MAX_FAVORITES}
                  onClick={(e) => { e.stopPropagation(); toggleFavorite(scenario.id); }}
                >
                  <span className="card-index">0{index + 1}</span>
                  <ScenarioIcon kind={scenario.id} />
                  <span className="scenario-name">{scenario.name}</span>
                  <span className="scenario-description">{scenario.description}</span>
                  <span className="version">V{scenario.version}</span>
                </button>
                <button
                  type="button"
                  className="preview-btn"
                  aria-label={`Preview definition for ${scenario.name}`}
                  aria-expanded={previewId === scenario.id}
                  onClick={(e) => {
                    e.stopPropagation();
                    setPreviewHistoryPage(0);
                    setPreviewHistoryCursors([undefined]);
                    setPreviewId(previewId === scenario.id ? null : scenario.id);
                  }}
                >
                  {favorites.has(scenario.id) ? "★" : "☆"}
                </button>
              </div>
            ))
          )}
        </div>

        {/* #32 — Scenario definition preview panel */}
        {previewId && (
          <div className="preview-panel" role="dialog" aria-label="Scenario definition preview" aria-modal="false">
            <div className="preview-header">
              <strong>{scenarios.find((s) => s.id === previewId)?.name ?? previewId}</strong>
              <button
                type="button"
                className="preview-close"
                aria-label="Close scenario preview"
                onClick={() => setPreviewId(null)}
              >
                ×
              </button>
            </div>
            {previewLoading && <div className="preview-loading"><span className="spinner" /><span>Loading definition…</span></div>}
            {previewError && <div className="preview-error" role="alert">{previewError}</div>}
            {!previewLoading && !previewError && previewScenario && (
              <div className="preview-body">
                <dl className="preview-meta">
                  <div><dt>ID</dt><dd><code>{previewScenario.id}</code></dd></div>
                  <div><dt>Version</dt><dd>{previewScenario.version}</dd></div>
                  <div><dt>Schema version</dt><dd>{previewScenario.schemaVersion}</dd></div>
                  <div><dt>Content hash</dt><dd className="hash-cell"><code>{previewScenario.contentHash}</code></dd></div>
                  <div><dt>Accounts</dt><dd>{previewScenario.accounts.length}</dd></div>
                  <div><dt>Assets</dt><dd>{previewScenario.assets.length}</dd></div>
                  <div><dt>Steps</dt><dd>{previewScenario.steps.length}</dd></div>
                  <div><dt>Assertions</dt><dd>{previewScenario.assertions.length}</dd></div>
                </dl>
                <p className="preview-description">{previewScenario.description}</p>
                <div className="preview-export">
                  <button type="button" className="run-button run-button--secondary" onClick={handlePreviewDownload}>
                    Download JSON
                  </button>
                  {previewDownloadError && <p role="alert">{previewDownloadError}</p>}
                </div>
              </div>
            )}
          </div>
        )}

        <div className="launch-panel">
          <div><span className="label">SELECTED SCENARIO</span><strong>{selected?.name ?? "Choose a scenario"}</strong><span>{selected ? `${selected.id} · version ${selectedVersion}` : "—"}</span></div>
          <button
            className="run-button"
            type="button"
            disabled={!selected || starting || isRunning || rateLimitCountdown !== null}
            onClick={handleRun}
            aria-describedby={rateLimitCountdown !== null ? "rate-limit-countdown" : undefined}
          >
            {starting ? "Starting…" : isRunning ? "Running…" : rateLimitCountdown !== null ? `Retry in ${rateLimitCountdown}s` : "Run on Testnet"}<PlayIcon />
          </button>
          {rateLimitCountdown !== null && (
            <p id="rate-limit-countdown" className="rate-limit-note" role="status" aria-live="polite">
              Rate limited — you can try again in <strong>{rateLimitCountdown}s</strong>.
            </p>
          )}
        </div>
        <section className="scenario-preview" aria-labelledby="scenario-preview-heading" aria-busy={scenarioPreviewLoading}>
          <div className="scenario-preview-heading">
            <div><p className="eyebrow">READ-ONLY / TESTNET</p><h3 id="scenario-preview-heading">Scenario preview</h3></div>
            {scenarioPreview && <span className="scenario-preview-version">V{scenarioPreview.version}</span>}
          </div>
          {!selected ? (
            <p className="scenario-preview-state">Choose a scenario to inspect its operations and assertions.</p>
          ) : scenarioPreviewLoading ? (
            <p className="scenario-preview-state" role="status">Loading scenario definition…</p>
          ) : scenarioPreviewError ? (
            <p className="scenario-preview-state" role="alert">Couldn&apos;t load scenario details: {scenarioPreviewError}</p>
          ) : scenarioPreview ? (
            <div className="scenario-preview-lists">
              <ScenarioPreviewList title="Operations" entries={scenarioPreview.steps} />
              <ScenarioPreviewList title="Assertions" entries={scenarioPreview.assertions} />
            </div>
          ) : null}
        </section>
      </section>

      {recentRuns.length > 0 && (
        <section className="workspace shell" style={{ paddingTop: "0" }}>
          <div className="section-heading" style={{ marginBottom: "12px" }}>
            <div><p className="eyebrow">RECENT RUNS</p></div>
            <button
              type="button"
              className="run-button run-button--secondary"
              style={{ minWidth: "auto", padding: "6px 12px", fontSize: "12px" }}
              onClick={() => { clearRecentRuns(); setRecentRuns([]); }}
            >
              Clear history
            </button>
          </div>
          <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "flex", flexWrap: "wrap", gap: "8px" }}>
            {recentRuns.map((entry) => (
              <li key={entry.id}>
                <button
                  type="button"
                  className="run-button run-button--secondary"
                  style={{ minWidth: "auto", padding: "6px 12px", fontSize: "12px", fontFamily: "monospace" }}
                  title={`${entry.scenarioId} — ${new Date(entry.timestamp).toLocaleString()}`}
                  onClick={() => {
                    const newParams = new URLSearchParams(searchParams?.toString() ?? "");
                    newParams.set("runId", entry.id);
                    router.replace(pathname + "?" + newParams.toString(), { scroll: false });
                  }}
                >
                  {entry.id.slice(0, 8)}…
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="results shell">
        {isBrowserOffline && (
          <p className="browser-offline-banner" role="status" aria-live="polite">
            You are offline. Run updates are paused and will resume when your connection returns.
          </p>
        )}
        <div className="section-heading">
          <div><p className="eyebrow">02 / INSPECT THE RUN</p><h2>{viewMode === "compare" ? "Report comparison" : "Execution report"}</h2></div>
          <div className="report-controls">
            <div className="report-filters" role="tablist" aria-label="Result mode">
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "report"}
                className={`filter-pill ${viewMode === "report" ? "active" : ""}`}
                onClick={() => setViewMode("report")}
              >
                Report
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "compare"}
                className={`filter-pill ${viewMode === "compare" ? "active" : ""}`}
                onClick={() => setViewMode("compare")}
              >
                Compare
              </button>
            </div>
            {viewMode === "report" && (
              <label className="print-button" style={{ cursor: "pointer", display: "inline-flex", alignItems: "center" }}>
                Import offline report
                <input
                  type="file"
                  accept=".json,application/json"
                  data-testid="offline-report-input"
                  style={{ display: "none" }}
                  onChange={handleImportReport}
                />
              </label>
            )}
            {viewMode === "report" && run && (
              <>
                <div className="report-filters" role="group" aria-label="Report filter">
                  {REPORT_FILTER_OPTIONS.map((option) => (
                    <button
                      key={option.key}
                      type="button"
                      aria-pressed={reportFilter === option.key}
                      className={`filter-pill ${reportFilter === option.key ? "active" : ""}`}
                      onClick={() => setReportFilter(option.key)}
                    >
                      {option.label}
                    </button>
                  ))}
                </div>
                {TERMINAL_STATUSES.has(run.status) && (
                  <button type="button" className="print-button" onClick={() => window.print()}>
                    Print report
                  </button>
                )}
                <StatusBadge status={run.status} />
              </>
            )}
          </div>
        </div>

        {importError && (
          <div className="error-banner" role="alert">
            <WarningIcon />
            <div>
              <strong>Could not import report</strong>
              <span>{importError}</span>
            </div>
          </div>
        )}

        {isOffline && viewMode === "report" && (
          <div className="offline-evidence-banner" role="status" style={{ padding: "14px 18px", background: "#f5edd6", border: "1px solid #d4c59b", marginBottom: "16px", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <div>
              <strong style={{ display: "block", fontSize: "14px" }}>Offline Evidence (Unverified)</strong>
              <span style={{ fontSize: "12px", color: "#615234" }}>Imported local report. This evidence has not been re-verified on Testnet.</span>
            </div>
            <button type="button" className="run-button run-button--secondary" style={{ padding: "8px 14px", minWidth: "auto", fontSize: "12px" }} onClick={handleExitOffline}>
              Exit Offline View
            </button>
          </div>
        )}

        {viewMode === "compare" ? (
          <ReportComparisonView currentRun={run} />
        ) : !run ? (
          restoringRun ? (
            <div className="empty-report">
              <div className="running-row" style={{ justifyContent: 'center' }}>
                <span className="spinner" />
                <div><strong>Restoring run...</strong></div>
              </div>
            </div>
          ) : restorationError ? (
            <div className="empty-report">
              <div className="empty-glyph"><WarningIcon /></div>
              <strong>Run unavailable</strong>
              <p>{restorationError}</p>
              <button type="button" className="run-button run-button--secondary" style={{ marginTop: '16px', minWidth: 'auto', padding: '10px 16px' }} onClick={clearRestoration}>Dismiss</button>
            </div>
          ) : (
            <EmptyReport />
          )
        ) : (
          <RunView run={run} previousRun={previousRunRef.current} />
        )}
      </section>

      <footer className="shell"><span>ESURE / TEST WITH CONFIDENCE</span><span>BUILT FOR STELLAR</span></footer>
    </main>
  );
}

function ScenarioPreviewList({ title, entries }: { title: string; entries: ScenarioPreviewEntry[] }) {
  const visibleEntries = entries.slice(0, scenarioPreviewItemLimit);

  return (
    <details className="scenario-preview-list">
      <summary>{title}<span>{entries.length}</span></summary>
      {visibleEntries.length === 0 ? (
        <p className="scenario-preview-empty">No {title.toLowerCase()} defined.</p>
      ) : (
        <ol>
          {visibleEntries.map((entry, index) => (
            <li key={`${entry.id ?? entry.type}-${index}`}>
              <strong>{humanize(entry.id ?? entry.type)}</strong>
              {entry.id && <span className="scenario-preview-type">{humanize(entry.type)}</span>}
              <dl>
                {Object.entries(entry)
                  .filter(([key, value]) => key !== "id" && key !== "type" && value !== undefined)
                  .map(([key, value]) => (
                    <div key={key}>
                      <dt>{humanize(key)}</dt>
                      <dd><code>{Array.isArray(value) ? value.join(" → ") : value}</code></dd>
                    </div>
                  ))}
              </dl>
            </li>
          ))}
        </ol>
      )}
      {entries.length > scenarioPreviewItemLimit && (
        <p className="scenario-preview-limit" role="status">
          Showing the first {scenarioPreviewItemLimit} of {entries.length} {title.toLowerCase()}.
        </p>
      )}
    </details>
  );
}

export function RunView({ run, previousRun }: { run: RunReport; previousRun?: RunReport | null }) {
  const pending = !terminalStatuses.has(run.status);
  const createdLabel = formatLocaleDateTime(run.createdAt);
  const completedLabel = run.completedAt ? formatLocaleDateTime(run.completedAt) : null;
  const durationLabel = run.completedAt ? computeDuration(run.createdAt, run.completedAt) : null;
  const stepIds = new Set(run.steps.map((step) => step.id).filter(isValidReference));

  return (
    <div className="report-grid">
      <div className="timeline-card">
        <div className="print-report-header">
          <p className="eyebrow">ESURE / STELLAR TESTNET</p>
          <h1>Execution report</h1>
          <dl>
            <div><dt>Scenario</dt><dd>{scenarioName}</dd></div>
            <div><dt>Scenario ID</dt><dd>{run.scenarioId}</dd></div>
            <div><dt>Scenario version</dt><dd>{run.scenarioVersion}</dd></div>
            <div><dt>Schema version</dt><dd>{run.scenarioSchemaVersion}</dd></div>
            <div><dt>Content hash</dt><dd>{run.scenarioContentHash}</dd></div>
            <div><dt>Status</dt><dd>{titleCase(run.status)}</dd></div>
          </dl>
        </div>
        <div className="report-meta">
          <span>RUN ID</span><div className="id-cell"><code>{run.id}</code><CopyButton value={run.id} label="run ID" /></div>
          <span>NETWORK</span><code>{run.network}</code>
          {run.feeCharged != null && <><span>FEE CHARGED</span><code>{run.feeCharged} stroops</code></>}
          <span>CREATED</span><code title={run.createdAt}>{createdLabel}</code>
          {completedLabel ? <><span>COMPLETED</span><code title={run.completedAt}>{completedLabel}</code></> : null}
          {durationLabel ? <><span>DURATION</span><code aria-live="off" data-testid="run-duration">{durationLabel}</code></> : null}
        </div>
        {pending && <div className="running-row"><span className="spinner" /><div><strong>{titleCase(run.status)}</strong><span>Esure is executing this flow on Stellar Testnet.</span></div></div>}
        {run.steps.map((step, index) => {
          const timestamp = formatStepTimestamp(step.timestamp);
          const duration = formatStepDuration(step.durationMs);
          return (
            <div className="timeline-row" id={stepIds.has(step.id) ? stepAnchorId(step.id) : undefined} key={step.id}>
              <span className={`step-dot ${step.status}`}><CheckIcon /></span>
              <div>
                <span className="label">STEP {String(index + 1).padStart(2, "0")} / {step.type}</span>
                <strong>{humanize(step.id)}</strong>
                <p>{step.message}</p>
                {(timestamp || duration) && (
                  <div className="step-timing" aria-label="Step timing">
                    {timestamp && <span>Timestamp: <time dateTime={step.timestamp}>{timestamp}</time></span>}
                    {duration && <span>Duration: {duration}</span>}
                  </div>
                )}
                {step.transactionHash && <div className="tx-actions"><a href={`https://stellar.expert/explorer/testnet/tx/${step.transactionHash}`} target="_blank" rel="noreferrer">View transaction <ArrowIcon /></a><CopyButton value={step.transactionHash} label={`transaction ${step.transactionHash}`} /></div>}
              </div>
              {step.ledger && <code className="ledger">L#{step.ledger}</code>}
            </div>
          );
        })}
        {run.assertions.map((assertion, index) => (
          <div className="assertion" key={`${assertion.type}-${index}`}>
            <span className={`step-dot ${assertion.status}`}><CheckIcon /></span>
            <div>
              <span className="label">ASSERTION / {assertion.type}</span>
              <strong>{assertion.message}</strong>
              <AssertionReferences assertion={assertion} stepIds={stepIds} />
            </div>
          </div>
        ))}
        {run.error && (
          <div className="run-error" role="alert">
            <WarningIcon />
            <div style={{ flex: 1 }}>
              <strong>{run.error.code}</strong>
              <span>{sanitizeErrorMessage(run.error.message, run.error.category)}</span>
              <details className="error-diagnostics" open style={{ marginTop: "12px", borderTop: "1px dashed #dda395", paddingTop: "8px" }}>
                <summary style={{ cursor: "pointer", fontSize: "11px", fontWeight: "700", letterSpacing: "0.08em", textTransform: "uppercase" }}>
                  Diagnostic details
                </summary>
                <div style={{ display: "grid", gridTemplateColumns: "auto 1fr", gap: "6px 14px", marginTop: "8px", fontSize: "12px" }}>
                  <span className="label">CATEGORY:</span>
                  <span>{ERROR_CATEGORY_LABELS[run.error.category] ?? run.error.category}</span>
                  <span className="label">RETRYABILITY:</span>
                  <span>{getRetryabilityLabel(run.error.retryable)}</span>
                  {run.error.failedStepId && (
                    <>
                      <span className="label">FAILED STEP:</span>
                      <span>
                        <a href={`#step-${run.error.failedStepId}`} style={{ color: "var(--deep)", fontWeight: 600 }}>
                          {humanize(run.error.failedStepId)}
                        </a>
                      </span>
                    </>
                  )}
                  {run.error.stellarTransactionCode && (
                    <>
                      <span className="label">TX CODE:</span>
                      <code>{run.error.stellarTransactionCode}</code>
                    </>
                  )}
                  {run.error.stellarOperationCodes && run.error.stellarOperationCodes.length > 0 && (
                    <>
                      <span className="label">OP CODES:</span>
                      <code>{run.error.stellarOperationCodes.join(", ")}</code>
                    </>
                  )}
                </div>
              </details>
            </div>
          );
        })}
        {run.error && <div className="run-error"><WarningIcon /><div><strong>{run.error.code}</strong><span>{run.error.message}</span></div></div>}
      </div>
      <aside className="summary-card">
        <p className="eyebrow">RUN SUMMARY</p>
        <div className="score"><strong>{run.summary.stepsPassed + run.summary.assertionsPassed}</strong><span>checks passed</span></div>
        <dl><div><dt>Steps passed</dt><dd>{run.summary.stepsPassed}</dd></div><div><dt>Steps failed</dt><dd>{run.summary.stepsFailed}</dd></div><div><dt>Assertions passed</dt><dd>{run.summary.assertionsPassed}</dd></div><div><dt>Assertions failed</dt><dd>{run.summary.assertionsFailed}</dd></div></dl>
        {isTerminal && (
          <>
            <button
              type="button"
              className="download"
              disabled={downloading}
              aria-busy={downloading}
              onClick={handleDownload}
            >
              <span>{downloading ? "Downloading report…" : "Download JSON report"}</span>
              <DownloadIcon />
            </button>
            {downloadError && (
              <p className="download-error" role="alert" data-testid="download-error">
                {downloadError}
              </p>
            )}
          </>
        )}
      </aside>
    </div>
  );
}

function AssertionReferences({ assertion, stepIds }: { assertion: RunReport["assertions"][number]; stepIds: Set<string> }) {
  const account = isValidReference(assertion.account) ? assertion.account : null;
  const asset = isValidReference(assertion.asset) ? assertion.asset : null;
  const step = isValidReference(assertion.step) && stepIds.has(assertion.step) ? assertion.step : null;

  if (!account && !asset && !step) return null;

  return (
    <div className="assertion-references" aria-label="Assertion references">
      {account && <span>Account: {humanize(account)}</span>}
      {asset && <span>Asset: {humanize(asset)}</span>}
      {step && <a href={`#${stepAnchorId(step)}`}>Step: {humanize(step)}</a>}
    </div>
  );
}

function EmptyReport() {
  return <div className="empty-report"><div className="empty-glyph"><span /><span /><span /></div><strong>No run yet</strong><p>Select a scenario and run it to see each Stellar operation appear here.</p></div>;
}

function CopyButton({ value, label }: { value: string; label: string }) {
  const [status, setStatus] = useState<"idle" | "copied" | "error">("idle");

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setStatus("copied");
    } catch {
      setStatus("error");
    }
  }

  return (
    <span className="copy-control">
      <button type="button" className="copy-button" onClick={copy} aria-label={`Copy ${label}`}>
        {status === "copied" ? "Copied" : "Copy"}
      </button>
      {status === "copied" && <span role="status" className="copy-status">Copied {label}</span>}
      {status === "error" && <span role="status" className="copy-error">Could not copy {label}</span>}
    </span>
  );
}

function StatusBadge({ status }: { status: RunReport["status"] }) {
  return <span className={`status-badge ${status}`}><span />{titleCase(status)}</span>;
}

function ScenarioIcon({ kind }: { kind: string }) {
  if (kind === "xlm-payment") return <svg className="scenario-icon" viewBox="0 0 40 40" fill="none"><circle cx="20" cy="20" r="13"/><path d="m13 24 16-9M12 19l16-9M14 30l14-8"/></svg>;
  if (kind === "issued-asset-payment") return <svg className="scenario-icon" viewBox="0 0 40 40" fill="none"><rect x="7" y="10" width="20" height="20" rx="3"/><path d="M13 16h8M13 21h8M13 26h5M30 15v12M26 23l4 4 4-4"/></svg>;
  return <svg className="scenario-icon" viewBox="0 0 40 40" fill="none"><path d="M20 6 35 33H5L20 6Z"/><path d="M20 15v9M20 28v1"/></svg>;
}

function PlayIcon() { return <svg viewBox="0 0 20 20" fill="none"><path d="m7 5 7 5-7 5V5Z"/></svg>; }
function ArrowIcon() { return <svg viewBox="0 0 16 16" fill="none"><path d="M3 13 13 3M6 3h7v7"/></svg>; }
function DownloadIcon() { return <svg viewBox="0 0 20 20" fill="none"><path d="M10 3v10M6 9l4 4 4-4M4 17h12"/></svg>; }
function CheckIcon() { return <svg viewBox="0 0 16 16" fill="none"><path d="m3 8 3 3 7-7"/></svg>; }
function WarningIcon() { return <svg viewBox="0 0 20 20" fill="none"><path d="M10 3 18 17H2L10 3ZM10 8v4M10 15v.1"/></svg>; }
function SearchIcon() { return <svg className="search-icon" viewBox="0 0 20 20" fill="none"><circle cx="8.5" cy="8.5" r="5"/><path d="m12.5 12.5 4 4"/></svg>; }
function ChevronIcon({ rotated }: { rotated?: boolean } = {}) {
  return (
    <svg
      className={`chevron-icon${rotated ? " chevron-icon--up" : ""}`}
      viewBox="0 0 16 16"
      fill="none"
    >
      <path d="M4 6l4 4 4-4" />
    </svg>
  );
}

function readError(reason: unknown): string {
  if (reason instanceof ApiError) return `${reason.message} (${reason.code})`;
  if (reason instanceof Error) return reason.message;
  return "An unexpected error occurred.";
}

function humanize(value: string): string { return value.replace(/([a-z0-9])([A-Z])/g, "$1-$2").split("-").map(titleCase).join(" "); }
function titleCase(value: string): string { return value.charAt(0).toUpperCase() + value.slice(1); }

function findPreviousAssertion(
  previousRun: RunReport | null | undefined,
  currentRun: RunReport,
  assertion: AssertionResult,
  index: number,
): AssertionResult | undefined {
  return findMatchingAssertion(previousRun?.assertions, assertion, index, currentRun.assertions);
}

export function formatEvidence(value: JsonValue): string {
  return deterministicJsonString(value);
}

function formatLocaleDateTime(iso: string): string {
  try {
    return new Intl.DateTimeFormat(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

function formatStepTimestamp(value: string | undefined): string | null {
  if (!value || !Number.isFinite(Date.parse(value))) return null;
  return formatLocaleDateTime(value);
}

function formatStepDuration(value: number | undefined): string | null {
  if (value === undefined || !Number.isFinite(value) || value < 0) return null;
  return `${value} ms`;
}

function isValidReference(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(value);
}

function stepAnchorId(stepId: string): string {
  return `step-${stepId}`;
}

function computeDuration(startIso: string, endIso: string): string {
  const start = new Date(startIso).getTime();
  const end = new Date(endIso).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) return "0s";
  const seconds = Math.max(0, Math.round((end - start) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  return `${minutes}m ${remainingSeconds}s`;
}
