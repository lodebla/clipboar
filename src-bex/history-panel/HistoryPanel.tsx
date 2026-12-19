import {
  IconBrowser,
  IconCalendar,
  IconCheck,
  IconCode,
  IconDeviceDesktop,
  IconDevices,
  IconList,
  IconListDetails,
  IconLayoutGrid,
  IconPin,
  IconPinFilled,
  IconPinnedOff,
  IconX,
} from "@tabler/icons-preact";
import { h, type ComponentChildren } from "preact";
import {
  useState,
  useEffect,
  useLayoutEffect,
  useCallback,
  useMemo,
  useRef,
} from "preact/hooks";
import { useKeyboardNav } from "../tooltip/hooks/useKeyboardNav";
import { useMultiSelect } from "../tooltip/hooks/useMultiSelect";
import { TabBar } from "../tooltip/TabBar";
import { ItemList } from "../tooltip/ItemList";
import { tooltipOptionId } from "../tooltip/ItemCard";
import { HistoryTime } from "../ui/HistoryTime";
import { LinkVisual } from "../ui/LinkVisual";
import { Select } from "../ui/Select";
import { SegmentedControl } from "../ui/SegmentedControl";
import { CODE_LANGUAGES } from "../../src/shared/code-detector";
import { BulkActions } from "../tooltip/BulkActions";
import type { CategoryRule, MultiPasteSeparator } from "../../src/shared/types";
import type { SurfaceClient } from "../../src/shared/surface-client";
import {
  DEFAULT_HISTORY_DATE_DISPLAY,
  type HistoryDateDisplay,
} from "../../src/shared/history-date";
import type { QuickSlotView } from "../../src/shared/quick-armory";
import type {
  LinkPreview,
  LinkPreviewLoader,
} from "../../src/shared/link-preview";
import {
  QUICK_SLOT_NUMBERS,
  type QuickSlotNumber,
} from "../../src/shared/quick-slots";
import {
  createTooltipHistoryRequester,
  loadTooltipPayloadContent,
} from "../tooltip/loadItems";
import { TooltipPayloadCache } from "../tooltip/payloadCache";
import { HistoryThumbnailClient } from "../../src/shared/history-thumbnail-client";
import { HISTORY_QUERY_DEFAULT_LIMIT } from "../../src/shared/history-query";
import { prioritizeSuggestions } from "../../src/shared/paste-suggestions";
import { useTooltipHistoryQuery } from "../tooltip/hooks/useTooltipHistoryQuery";
import {
  createHistoryTabs,
  DEFAULT_HISTORY_FILTERS,
  HISTORY_ACTIONS,
  formatSourceContext,
  hasHistoryThumbnail,
  getHistoryCategoryDefinition,
  type HistoryDateFilter,
  type HistoryCategory,
  type HistoryFilters,
  type HistoryPinFilter,
  type HistorySourceFilter,
} from "../../src/shared/history-view";
import { normalizeExecutableIdentity } from "../../src/shared/executable-identity";
import { SearchBar } from "../tooltip/SearchBar";
import { ColorSwatch } from "../ui/ColorSwatch";
import { detectColor } from "../../src/shared/color-detector";
import type { HistoryViewDensity } from "../tooltip/density";
import { motionDurationMs } from "../../src/themes";
import type {
  ActionOutcome,
  HistoryActions,
  TooltipItem,
} from "./actions";
import { PreviewOverlay } from "./preview/PreviewOverlay";
import { historyUndo, type HistoryMutation, type HistoryUndo } from "../../src/shared/history-repository";

type HistoryAction = "paste" | "copy" | "openLink";
type Toast = {
  message: string;
  kind: "success" | "error" | "info" | "undo";
  leaving?: boolean;
};

const NO_LINK_PREVIEW: LinkPreviewLoader = () => Promise.resolve(null);

type QuickSlotPickerItem = {
  id: string;
  type: TooltipItem["type"];
  preview: string;
};

interface QuickSlotPickerState {
  generation: number;
  item: QuickSlotPickerItem;
  slots: QuickSlotView[];
  pendingSlot: QuickSlotNumber | null;
  replacementOccupant: QuickSlotView | null;
  isLoading: boolean;
  isPending: boolean;
  error: string | null;
}

export interface HistoryPanelProps {
  client: SurfaceClient;
  actions: HistoryActions;
  density: HistoryViewDensity;
  onDensityChange: (density: HistoryViewDensity) => void;
  multiPasteSeparator?: MultiPasteSeparator;
  suggestedIds?: readonly string[];
  inert?: boolean;
  /** Extra controls placed next to the density toggle in the toolbar. */
  headerSlot?: ComponentChildren;
  categoryRules?: readonly CategoryRule[];
  colorCategory?: boolean;
  /** Moves focus into the search field when the panel mounts (default: true). */
  autoFocusSearch?: boolean;
  /**
   * When defined, the search field mirrors this text each time it changes
   * (the Tooltip opened from a focused input filters by what is typed there).
   */
  externalSearchQuery?: string;
  dateDisplay?: HistoryDateDisplay;
  /** Reflects the shared network-preview setting and refreshes link tiles when it changes. */
  linkPreviewsEnabled?: boolean;
  /** Enables the shared link-preview setting from the detail strip. */
  onEnableLinkPreviews?: () => void | Promise<void>;
}

function HistoryPanel(props: HistoryPanelProps) {
  const client = props.client;
  const [gridColumns, setGridColumns] = useState(1);
  const dateDisplay = useMemo(
    () => props.dateDisplay ?? DEFAULT_HISTORY_DATE_DISPLAY,
    [
      props.dateDisplay?.format,
      props.dateDisplay?.showAbsoluteInDetail,
    ],
  );
  const resultContainerRef = useRef<HTMLDivElement>(null);
  const previewStripRef = useRef<HTMLElement | null>(null);
  const [searchQuery, setSearchQuery] = useState(props.externalSearchQuery ?? "");
  const [isSearchFocused, setIsSearchFocused] = useState(false);
  const [resultsOwnFocus, setResultsOwnFocus] = useState(false);
  const searchFocusedRef = useRef(false);
  const [activeTab, setActiveTab] = useState<HistoryCategory>("all");
  const [activeDateFilter, setActiveDateFilter] = useState<HistoryDateFilter>(
    DEFAULT_HISTORY_FILTERS.date,
  );
  const [activePinFilter, setActivePinFilter] = useState<HistoryPinFilter>(
    DEFAULT_HISTORY_FILTERS.pin,
  );
  const [activeSourceFilter, setActiveSourceFilter] =
    useState<HistorySourceFilter>(DEFAULT_HISTORY_FILTERS.source);
  const [activeLanguage, setActiveLanguage] = useState("");
  const [activeApp, setActiveApp] = useState("");
  const [activeFormat, setActiveFormat] = useState("");
  const [filterPopoverOpen, setFilterPopoverOpen] = useState(false);
  const filterButtonRef = useRef<HTMLButtonElement>(null);
  const closeFilterPopover = useCallback(() => {
    setFilterPopoverOpen(false);
    filterButtonRef.current?.focus({ preventScroll: true });
  }, []);

  const [pointerPreviewIndex, setPointerPreviewIndex] = useState<number | null>(null);
  const [keyboardPreviewActive, setKeyboardPreviewActive] = useState(false);

  useEffect(() => {
    if (props.externalSearchQuery !== undefined) {
      setSearchQuery(props.externalSearchQuery);
    }
  }, [props.externalSearchQuery]);

  const activeFilters = useMemo<HistoryFilters>(
    () => ({
      date: activeDateFilter,
      pin: activePinFilter,
      source: activeSourceFilter,
      language: activeTab === "code" ? activeLanguage : "",
      app: activeApp,
      format: activeTab === "file" ? activeFormat : "",
    }),
    [
      activeDateFilter,
      activePinFilter,
      activeSourceFilter,
      activeLanguage,
      activeApp,
      activeFormat,
      activeTab,
    ],
  );
  const historyRequester = useMemo(
    () => createTooltipHistoryRequester(client),
    [client],
  );
  const historyQuery = useTooltipHistoryQuery({
    query: searchQuery,
    category: activeTab,
    filters: activeFilters,
    requester: historyRequester,
  });
  const activeFilterCount = [
    activeDateFilter !== DEFAULT_HISTORY_FILTERS.date,
    activePinFilter !== DEFAULT_HISTORY_FILTERS.pin,
    activeSourceFilter !== DEFAULT_HISTORY_FILTERS.source,
    activeTab === "code" && Boolean(activeLanguage),
    Boolean(activeApp),
    activeTab === "file" && Boolean(activeFormat),
  ].filter(Boolean).length;
  const suggestions = activeTab === "all" && !searchQuery && !activeFilterCount
    ? props.suggestedIds
    : undefined;
  const filteredItems = useMemo<TooltipItem[]>(() => {
    const ranked = prioritizeSuggestions(historyQuery.items, suggestions, HISTORY_QUERY_DEFAULT_LIMIT);
    return ranked.map((item, index) => ({
      ...item,
      content: item.preview,
      suggested: index < HISTORY_QUERY_DEFAULT_LIMIT && !item.isPinned && suggestions?.includes(item.id),
    }));
  }, [historyQuery.items, suggestions]);
  const tabCounts = historyQuery.facets.tabCounts;
  const tabs = useMemo(
    () => createHistoryTabs(props.categoryRules || [], { colorCategory: props.colorCategory, counts: tabCounts }),
    [props.categoryRules, props.colorCategory, tabCounts],
  );
  const tabOrder = useMemo(() => tabs.map((tab) => tab.name), [tabs]);
  useEffect(() => {
    if (!tabOrder.includes(activeTab)) setActiveTab("all");
  }, [activeTab, tabOrder]);
  const codeLanguages = historyQuery.facets.languages;
  const undoRef = useRef<(HistoryUndo & { message: string }) | null>(null);

  const [toast, setToast] = useState<{ message: string; kind: "success" | "error" | "info" | "undo"; leaving?: boolean } | null>(null);
  const toastTimerRef = useRef<number | undefined>(undefined);
  const toastExitRef = useRef<number | undefined>(undefined);
  const undoTimerRef = useRef<number | undefined>(undefined);
  const undoButtonRef = useRef<HTMLButtonElement>(null);
  const focusResults = useCallback(() => {
    const panel = resultContainerRef.current;
    (panel?.querySelector<HTMLElement>(".tooltip-item-viewport") ??
      panel?.querySelector<HTMLElement>(".tooltip-search-input"))?.focus();
  }, []);
  const showToast = useCallback((message: string, kind: "success" | "error" | "info") => {
    if (toastTimerRef.current !== undefined) window.clearTimeout(toastTimerRef.current);
    if (toastExitRef.current !== undefined) window.clearTimeout(toastExitRef.current);
    if (undoButtonRef.current?.matches(":focus")) focusResults();
    setToast({ message, kind });
    const lifetime = kind === "error" ? 5000 : 1600;
    const exit = motionDurationMs("base");
    if (exit) toastExitRef.current = window.setTimeout(() => {
      setToast((current) => current?.kind === kind && current.message === message ? { ...current, leaving: true } : current);
    }, lifetime - exit);
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = undefined;
      const undo = undoRef.current;
      setToast((current) => current?.kind === kind && current.message === message
        ? (undo && undo.expiresAt > Date.now()
          ? { message: undo.message, kind: "undo" }
          : null)
        : current);
    }, lifetime);
  }, [focusResults]);

  const payloadCache = useMemo(
    () =>
      new TooltipPayloadCache((id) => loadTooltipPayloadContent(client, id)),
    [client],
  );
  const loadContent = useCallback((id: string) => payloadCache.load(id), [payloadCache]);
  const thumbnailClient = useMemo(
    () =>
      new HistoryThumbnailClient(async (id) => {
        const response = await client.getThumbnail(id);
        return response.thumbnail?.dataUrl || "";
      }, 2),
    [client],
  );
  useEffect(() => () => thumbnailClient.dispose(), [thumbnailClient]);
  const loadLinkPreview = useMemo<LinkPreviewLoader>(() => {
    const loadPreview = client.getLinkPreview;
    return loadPreview ? (itemId) => loadPreview(itemId) : NO_LINK_PREVIEW;
  }, [client, props.linkPreviewsEnabled]);
  const requestThumbnail = useCallback(
    (id: string) => thumbnailClient.request(id),
    [thumbnailClient],
  );

  const showActionOutcome = useCallback(
    (action: HistoryAction | "copyMany", outcome: ActionOutcome, count = 1) => {
      if (outcome === "handled") return;
      if (outcome === "failed") {
        const message =
          action === "paste"
            ? "Impossibile incollare. Riprova dalla pagina di destinazione."
            : action === "openLink"
              ? "Impossibile aprire il link. Riprova."
              : "Impossibile copiare. Riprova.";
        showToast(message, "error");
        return;
      }
      if (outcome === "copied-only") {
        showToast(
          "Copiato negli appunti. Incolla manualmente nella destinazione.",
          "info",
        );
        return;
      }
      const message =
        action === "paste"
          ? "Incollato"
          : action === "openLink"
            ? "Link aperto"
            : action === "copyMany"
              ? `${count} clip copiate`
              : "Copiato";
      showToast(message, "success");
    },
    [showToast],
  );
  const actionInFlightRef = useRef(new Set<string>());
  const runSurfaceAction = useCallback(
    async (
      action: HistoryAction,
      item: TooltipItem,
    ): Promise<ActionOutcome | null> => {
      const key = `${action}:${item.id}`;
      const inFlight = actionInFlightRef.current;
      if (inFlight.has(key)) return null;
      inFlight.add(key);
      try {
        const outcome = await props.actions[action](item);
        showActionOutcome(action, outcome);
        return outcome;
      } catch {
        showActionOutcome(action, "failed");
        return "failed";
      } finally {
        inFlight.delete(key);
      }
    },
    [props.actions, showActionOutcome],
  );
  const handleCopy = useCallback(
    (item: TooltipItem) => runSurfaceAction("copy", item),
    [runSurfaceAction],
  );
  const handlePaste = useCallback(
    (item: TooltipItem) => runSurfaceAction("paste", item),
    [runSurfaceAction],
  );

  const handleUpdateLanguage = useCallback(
    async (id: string, language: string) => {
      try {
        await client.updateLanguage(id, language);
        historyQuery.refresh();
      } catch {
        historyQuery.refresh();
        showToast("Impossibile cambiare lingua. Riprova.", "error");
      }
    },
    [client, historyQuery.refresh, showToast],
  );

  // Keep the requested pin state until the refreshed page catches up, so a
  // second click before the refresh toggles from the pending state.
  const pendingPinRef = useRef(new Map<string, boolean>());
  useEffect(() => {
    const pending = pendingPinRef.current;
    for (const item of historyQuery.items) {
      if (pending.get(item.id) === item.isPinned) pending.delete(item.id);
    }
  }, [historyQuery.items]);

  const handleTogglePin = useCallback(
    async (id: string) => {
      const item = filteredItems.find((entry) => entry.id === id);
      if (!item) return;
      const pending = pendingPinRef.current;
      const isPinned = !(pending.get(id) ?? item.isPinned);
      pending.set(id, isPinned);
      try {
        await client.setPinned(id, isPinned);
        historyQuery.refresh();
        return true;
      } catch {
        if (pending.get(id) === isPinned) pending.delete(id);
        historyQuery.refresh();
        showToast("Impossibile fissare l'elemento. Riprova.", "error");
        return false;
      }
    },
    [client, filteredItems, historyQuery.refresh, showToast],
  );

  const clearUndo = useCallback((expired = false) => {
    if (undoButtonRef.current?.matches(":focus")) {
      // Enter intended for an expired Undo must not paste the first result.
      if (expired) resultContainerRef.current?.querySelector<HTMLElement>(".tooltip-search-input")?.focus();
      else focusResults();
    }
    if (undoTimerRef.current !== undefined) window.clearTimeout(undoTimerRef.current);
    undoTimerRef.current = undefined;
    undoRef.current = null;
    setToast((current) => current?.kind === "undo" ? null : current);
  }, [focusResults]);

  const showUndo = useCallback(
    (mutation: HistoryMutation, message?: string) => {
      const count = mutation.ids.length;
      if (count === 0) return;
      const label = message ?? (count === 1 ? "Elemento eliminato" : `${count} elementi eliminati`);
      const undo = historyUndo(mutation);
      if (!undo) return showToast(label, "success");
      if (undoTimerRef.current !== undefined) window.clearTimeout(undoTimerRef.current);
      if (toastTimerRef.current !== undefined) window.clearTimeout(toastTimerRef.current);
      if (toastExitRef.current !== undefined) window.clearTimeout(toastExitRef.current);
      undoRef.current = { ...undo, message: label };
      setToast({ message: label, kind: "undo" });
      undoTimerRef.current = window.setTimeout(() => clearUndo(true), undo.expiresAt - Date.now());
    },
    [clearUndo, showToast],
  );
  const undoInFlightRef = useRef(false);

  const restoreUndo = useCallback(async () => {
    const undo = undoRef.current;
    if (!undo || undoInFlightRef.current) return;
    if (undo.expiresAt <= Date.now()) return clearUndo(true);
    undoInFlightRef.current = true;
    try {
      const mutation = await client.restoreDelete(undo.token);
      if (mutation.replacement) pendingSelectionRef.current = mutation.replacement.to;
      if (undoRef.current === undo) clearUndo();
      historyQuery.refresh();
      showToast("Elemento ripristinato", "success");
    } catch {
      showToast("Impossibile ripristinare l'elemento. Riprova.", "error");
    } finally {
      undoInFlightRef.current = false;
    }
  }, [clearUndo, client, historyQuery.refresh, showToast]);

  const deleteInFlightRef = useRef(new Set<string>());
  const deleteItems = useCallback(
    async (ids: string[]) => {
      if (ids.length === 0 || ids.some((id) => deleteInFlightRef.current.has(id))) return false;
      ids.forEach((id) => deleteInFlightRef.current.add(id));
      try {
        const mutation = await client.deleteItems(ids);
        historyQuery.refresh();
        showUndo(mutation);
        return true;
      } catch {
        showToast("Impossibile eliminare. Riprova.", "error");
        return false;
      } finally {
        ids.forEach((id) => deleteInFlightRef.current.delete(id));
      }
    },
    [client, historyQuery.refresh, showUndo, showToast],
  );

  const handleDelete = useCallback(
    (id: string) => deleteItems([id]),
    [deleteItems],
  );

  const handleOpenLink = useCallback(
    (item: TooltipItem) => runSurfaceAction("openLink", item),
    [runSurfaceAction],
  );

  const [quickSlotPicker, setQuickSlotPicker] =
    useState<QuickSlotPickerState | null>(null);
  const quickSlotPickerRef = useRef<QuickSlotPickerState | null>(null);
  const quickSlotGenerationRef = useRef(0);
  const quickSlotDialogRef = useRef<HTMLElement>(null);
  /** Control that opened the picker; focus returns to it when the picker closes. */
  const quickSlotOpenerRef = useRef<{ itemId: string; control: HTMLElement | null } | null>(null);

  const setCurrentQuickSlotPicker = useCallback(
    (next: QuickSlotPickerState | null) => {
      quickSlotPickerRef.current = next;
      setQuickSlotPicker(next);
    },
    [],
  );

  const isCurrentQuickSlotPicker = useCallback(
    (generation: number, itemId: string, slot?: QuickSlotNumber) => {
      const current = quickSlotPickerRef.current;
      return Boolean(
        current &&
        current.generation === generation &&
        current.item.id === itemId &&
        (slot === undefined || current.pendingSlot === slot),
      );
    },
    [],
  );

  const restoreQuickSlotFocus = useCallback(() => {
    const opener = quickSlotOpenerRef.current;
    quickSlotOpenerRef.current = null;
    const container = resultContainerRef.current;
    if (!opener || !container) return;
    // The row normally keeps its DOM node while the picker is open; look the control up again if it did not.
    const control = opener.control?.isConnected
      ? opener.control
      : Array.from(container.querySelectorAll<HTMLElement>("[data-item-id]"))
          .find((row) => row.dataset.itemId === opener.itemId)
          ?.querySelector<HTMLElement>(`[aria-label="${HISTORY_ACTIONS.armory.label}"]`);
    control?.focus({ preventScroll: true });
    // A control inside a collapsed overflow menu cannot take focus: settle on the results container.
    if ((container.getRootNode() as Document | ShadowRoot).activeElement !== control) {
      container.focus({ preventScroll: true });
    }
  }, []);

  const closeQuickSlotPicker = useCallback(() => {
    quickSlotGenerationRef.current += 1;
    setCurrentQuickSlotPicker(null);
    restoreQuickSlotFocus();
  }, [restoreQuickSlotFocus, setCurrentQuickSlotPicker]);

  const loadQuickSlots = useCallback(
    async (generation: number, itemId: string) => {
      try {
        const slots = await client.getQuickSlots();
        if (!isCurrentQuickSlotPicker(generation, itemId)) return;

        const current = quickSlotPickerRef.current!;
        setCurrentQuickSlotPicker({
          ...current,
          slots,
          isLoading: false,
          error: null,
        });
      } catch {
        if (!isCurrentQuickSlotPicker(generation, itemId)) return;
        const current = quickSlotPickerRef.current!;
        setCurrentQuickSlotPicker({
          ...current,
          isLoading: false,
          error: "Impossibile caricare gli slot Quick Armory",
        });
      }
    },
    [client, isCurrentQuickSlotPicker, setCurrentQuickSlotPicker],
  );

  const openQuickSlotPicker = useCallback(
    (item: TooltipItem, control?: HTMLElement) => {
      const current = quickSlotPickerRef.current;
      if (current?.isPending && current.item.id === item.id) return;

      quickSlotOpenerRef.current = { itemId: item.id, control: control ?? null };
      const generation = ++quickSlotGenerationRef.current;
      setCurrentQuickSlotPicker({
        generation,
        item: { id: item.id, type: item.type, preview: item.preview },
        slots: [],
        pendingSlot: null,
        replacementOccupant: null,
        isLoading: true,
        isPending: false,
        error: null,
      });
      void loadQuickSlots(generation, item.id);
    },
    [loadQuickSlots, setCurrentQuickSlotPicker],
  );

  const saveQuickSlotAssignment = useCallback(
    async (slot: QuickSlotNumber, replace: boolean) => {
      const current = quickSlotPickerRef.current;
      if (
        !current ||
        current.isLoading ||
        current.isPending ||
        (replace && !current.replacementOccupant)
      )
        return;

      const generation = ++quickSlotGenerationRef.current;
      const itemId = current.item.id;
      setCurrentQuickSlotPicker({
        ...current,
        generation,
        pendingSlot: slot,
        replacementOccupant: replace ? current.replacementOccupant : null,
        isPending: true,
        error: null,
      });

      try {
        const response = await client.assignQuickSlot(slot, itemId, replace);
        if (!isCurrentQuickSlotPicker(generation, itemId, slot)) return;

        const active = quickSlotPickerRef.current!;
        if (response.success) {
          closeQuickSlotPicker();
          showToast(`Slot ${slot} assegnato`, "success");
          return;
        }

        const slots = response.slots.length > 0 ? response.slots : active.slots;
        if (!replace && response.conflict) {
          setCurrentQuickSlotPicker({
            ...active,
            slots,
            replacementOccupant: response.conflict,
            isPending: false,
            error: null,
          });
          return;
        }

        setCurrentQuickSlotPicker({
          ...active,
          slots,
          isPending: false,
          error: response.error || "Impossibile assegnare lo slot Quick Armory",
        });
      } catch {
        if (!isCurrentQuickSlotPicker(generation, itemId, slot)) return;
        const active = quickSlotPickerRef.current!;
        setCurrentQuickSlotPicker({
          ...active,
          isPending: false,
          error: "Impossibile assegnare lo slot Quick Armory",
        });
      } finally {
        if (!isCurrentQuickSlotPicker(generation, itemId, slot)) return;
        const active = quickSlotPickerRef.current!;
        if (active.isPending)
          setCurrentQuickSlotPicker({ ...active, isPending: false });
      }
    },
    [
      client,
      closeQuickSlotPicker,
      isCurrentQuickSlotPicker,
      setCurrentQuickSlotPicker,
      showToast,
    ],
  );

  const handleAssignQuickSlot = useCallback(
    (id: string, control?: HTMLElement) => {
      const item = filteredItems.find((entry) => entry.id === id);
      if (item) openQuickSlotPicker(item, control);
    },
    [filteredItems, openQuickSlotPicker],
  );

  const confirmQuickSlotReplacement = useCallback(() => {
    const current = quickSlotPickerRef.current;
    if (!current?.pendingSlot || !current.replacementOccupant) return;
    void saveQuickSlotAssignment(current.pendingSlot, true);
  }, [saveQuickSlotAssignment]);

  useEffect(
    () => () => {
      quickSlotGenerationRef.current += 1;
      quickSlotPickerRef.current = null;
    },
    [],
  );

  const handleBulkDelete = deleteItems;

  const handleBulkCopy = useCallback(
    async (copiedItems: TooltipItem[]) => {
      const textItems = copiedItems.filter((item) => item.type !== "image");
      if (textItems.length === 0) return;
      const keys = textItems.map((item) => `copy:${item.id}`);
      const inFlight = actionInFlightRef.current;
      if (keys.some((key) => inFlight.has(key))) return;
      keys.forEach((key) => inFlight.add(key));
      try {
        const outcome = await props.actions.copyMany(textItems, props.multiPasteSeparator);
        showActionOutcome("copyMany", outcome, textItems.length);
      } catch {
        showActionOutcome("copyMany", "failed", textItems.length);
      } finally {
        keys.forEach((key) => inFlight.delete(key));
      }
    },
    [props.actions, props.multiPasteSeparator, showActionOutcome],
  );
  const handleBulkPaste = useCallback(async (items: TooltipItem[]) => {
    const textItems = items.filter(item => item.type !== "image");
    if (!textItems.length) return;
    const inFlight = actionInFlightRef.current;
    const keys = textItems.map(item => `paste:${item.id}`);
    if (keys.some(key => inFlight.has(key))) return;
    keys.forEach(key => inFlight.add(key));
    try {
      const outcome = await props.actions.pasteMany(textItems, props.multiPasteSeparator);
      showActionOutcome("paste", outcome, textItems.length);
    } catch { showActionOutcome("paste", "failed"); }
    finally { keys.forEach(key => inFlight.delete(key)); }
  }, [props.actions, props.multiPasteSeparator, showActionOutcome]);

  const {
    isSelectMode,
    selectedIds,
    toggleSelectMode,
    toggleItem,
    selectAll,
    deleteSelected,
    copySelected,
    pasteSelected,
  } = useMultiSelect({
    items: filteredItems,
    onDelete: handleBulkDelete,
    onCopy: handleBulkCopy,
    onPaste: handleBulkPaste,
  });

  // Never leave hidden clips selected for a destructive action after a query change.
  const selectionScope = useRef({ activeTab, searchQuery, activeFilters });
  useEffect(() => {
    const previous = selectionScope.current;
    if (previous.activeTab === activeTab && previous.searchQuery === searchQuery &&
        previous.activeFilters === activeFilters) return;
    selectionScope.current = { activeTab, searchQuery, activeFilters };
    if (isSelectMode) toggleSelectMode();
  }, [activeTab, activeFilters, searchQuery, isSelectMode, toggleSelectMode]);

  useEffect(() => {
    if (activeTab !== "code" && activeLanguage) setActiveLanguage("");
  }, [activeLanguage, activeTab]);


  const [largePreview, setLargePreview] = useState<TooltipItem | null>(null);
  const pendingSelectionRef = useRef<string | null>(null);
  const openLargePreview = useCallback((item: TooltipItem) => {
    const index = filteredItems.findIndex(candidate => candidate.id === item.id);
    if (index >= 0) setSelectedIndex(index);
    setLargePreview(item);
  }, [filteredItems]);
  const closeLargePreview = useCallback(() => {
    setLargePreview(null);
    requestAnimationFrame(() => {
      resultContainerRef.current?.querySelector<HTMLElement>(".tooltip-item-viewport")?.focus({ preventScroll: true });
    });
  }, []);
  const saveLargePreview = useCallback((mutation: HistoryMutation, _content: string) => {
    if (mutation.replacement) pendingSelectionRef.current = mutation.replacement.to;
    payloadCache.clear();
    historyQuery.refresh();
    showUndo(mutation, "Modifiche salvate");
    closeLargePreview();
  }, [payloadCache, historyQuery.refresh, showUndo, closeLargePreview]);
  const addPreviewImage = useCallback((mutation: HistoryMutation) => {
    pendingSelectionRef.current = mutation.ids[0] || null;
    setSearchQuery("");
    setActiveTab("all");
    setActiveDateFilter(DEFAULT_HISTORY_FILTERS.date);
    setActivePinFilter(DEFAULT_HISTORY_FILTERS.pin);
    setActiveSourceFilter(DEFAULT_HISTORY_FILTERS.source);
    setActiveLanguage("");
    setActiveApp("");
    setActiveFormat("");
    historyQuery.refresh();
    closeLargePreview();
    showToast("Nuova immagine aggiunta", "success");
  }, [historyQuery.refresh, closeLargePreview, showToast]);
  const handleKeyboardHighlight = useCallback(() => {
    setPointerPreviewIndex(null);
    setKeyboardPreviewActive(true);
  }, []);
  const handleResultsFocus = useCallback((focused: boolean) => {
    setResultsOwnFocus(focused);
    if (!focused) setKeyboardPreviewActive(false);
  }, []);

  const selectRow = (item: TooltipItem) => toggleItem(item.id);
  const { selectedIndex, setSelectedIndex } = useKeyboardNav({
    items: filteredItems,
    disabled: props.inert,
    gridColumns: props.density === "cards" ? gridColumns : undefined,
    onPaste: isSelectMode ? selectRow : handlePaste,
    onCopy: handleCopy,
    onTogglePin: handleTogglePin,
    onDelete: handleDelete,
    onOpenLink: handleOpenLink,
    onPreview: isSelectMode ? selectRow : openLargePreview,
    isPreviewOpen: Boolean(largePreview),
    activeTab,
    tabOrder,
    onTabChange: setActiveTab,
    isSearchFocused,
    allowExternalInputNavigation: props.externalSearchQuery !== undefined,
    onFocusResults: focusResults,
    searchFocusedRef,
    onKeyboardHighlight: handleKeyboardHighlight,
    isModalOpen: Boolean(quickSlotPicker),
    onModalEscape: closeQuickSlotPicker,
    isFilterPopoverOpen: filterPopoverOpen,
    onFilterPopoverEscape: closeFilterPopover,

  });
  useEffect(() => {
    const target = pendingSelectionRef.current;
    if (!target) return;
    const index = filteredItems.findIndex(item => item.id === target);
    if (index >= 0) {
      setSelectedIndex(index);
      pendingSelectionRef.current = null;
    }
  }, [filteredItems, setSelectedIndex]);

  const handlePointerHighlight = useCallback(
    (item: TooltipItem | null) => {
      if (!item) {
        setPointerPreviewIndex(null);
        return;
      }
      const index = filteredItems.findIndex((candidate) => candidate.id === item.id);
      if (index < 0) return;
      setPointerPreviewIndex(index);
      setKeyboardPreviewActive(false);
    },
    [filteredItems],
  );
  const handleListPointerLeave = useCallback(
    (relatedTarget: EventTarget | null) => {
      if (
        relatedTarget instanceof Node &&
        previewStripRef.current?.contains(relatedTarget)
      ) {
        return;
      }
      handlePointerHighlight(null);
    },
    [handlePointerHighlight],
  );
  useEffect(() => {
    setPointerPreviewIndex(null);
    setKeyboardPreviewActive(false);
  }, [filteredItems]);

  const previewIndex =
    pointerPreviewIndex !== null && filteredItems[pointerPreviewIndex]
      ? pointerPreviewIndex
      : resultsOwnFocus
        ? selectedIndex
        : -1;
  const previewItem = filteredItems[previewIndex];
  const [previewLink, setPreviewLink] = useState<LinkPreview | null>(null);
  const [previewLinkLoaded, setPreviewLinkLoaded] = useState(false);
  useEffect(() => {
    let active = true;
    setPreviewLink(null);
    setPreviewLinkLoaded(false);
    if (
      !previewItem ||
      previewItem.type !== "link" ||
      props.density !== "compact"
    ) {
      return () => {
        active = false;
      };
    }
    void loadLinkPreview(previewItem.id).then(
      (preview) => {
        if (active) {
          setPreviewLink(preview);
          setPreviewLinkLoaded(true);
        }
      },
      () => {
        if (active) {
          setPreviewLink(null);
          setPreviewLinkLoaded(true);
        }
      },
    );
    return () => {
      active = false;
    };
  }, [loadLinkPreview, previewItem?.id, previewItem?.type, props.density]);
  const [previewContent, setPreviewContent] = useState<string | null>(null);
  const [previewImage, setPreviewImage] = useState("");
  const previewColor = props.colorCategory && previewItem?.type === "text"
    ? detectColor(previewContent ?? previewItem.content)
    : null;
  useEffect(() => {
    let active = true;
    setPreviewContent(null);
    setPreviewImage("");
    // The preview strip exists only in compact density; detailed rows load nothing here.
    if (!previewItem || props.density !== "compact") return () => { active = false; };
    if (hasHistoryThumbnail(previewItem)) {
      const lease = thumbnailClient.request(previewItem.id);
      void lease.promise.then(
        (image) => {
          if (active) setPreviewImage(image);
        },
        () => {
          if (active) setPreviewImage("");
        },
      );
      return () => {
        active = false;
        lease.cancel();
      };
    }
    void payloadCache.load(previewItem.id).then(
      (content) => {
        if (active) setPreviewContent(boundPreviewStripText(content));
      },
      () => {
        if (active) setPreviewContent(previewItem.preview);
      },
    );
    return () => {
      active = false;
    };
  }, [
    payloadCache,
    previewItem?.id,
    previewItem?.preview,
    previewItem?.type,
    previewItem?.files,
    props.density,
    thumbnailClient,
  ]);
  // The picker is modal: focus moves into it on open and Tab cycles inside it.
  // (Escape is owned by useKeyboardNav, focus return by closeQuickSlotPicker.)
  const quickSlotOpen = quickSlotPicker !== null;
  useLayoutEffect(() => {
    const dialog = quickSlotDialogRef.current;
    if (props.inert || !quickSlotOpen || !dialog) return;
    dialog.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => trapTab(event, dialog);
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [quickSlotOpen, props.inert]);

  useEffect(() => () => {
    if (undoTimerRef.current !== undefined) window.clearTimeout(undoTimerRef.current);
    if (toastTimerRef.current !== undefined) window.clearTimeout(toastTimerRef.current);
    if (toastExitRef.current !== undefined) window.clearTimeout(toastExitRef.current);
  }, []);

  const refreshHistory = historyQuery.refresh;
  useEffect(
    () =>
      client.subscribe((event) => {
        if (event.type === "history-invalidated") refreshHistory();
      }),
    [client, refreshHistory],
  );

  const activeOption = resultsOwnFocus ? filteredItems[selectedIndex] : undefined;
  const activeOptionId = activeOption ? tooltipOptionId(activeOption.id) : undefined;

  const resetPreviewInteraction = useCallback(() => {
    setPointerPreviewIndex(null);
    setKeyboardPreviewActive(false);
  }, []);
  const clearFilters = useCallback(() => {
    setActiveDateFilter(DEFAULT_HISTORY_FILTERS.date);
    setActivePinFilter(DEFAULT_HISTORY_FILTERS.pin);
    setActiveSourceFilter(DEFAULT_HISTORY_FILTERS.source);
    setActiveLanguage("");
    setActiveApp("");
    setActiveFormat("");
    resetPreviewInteraction();
  }, [resetPreviewInteraction]);
  const changeTab = useCallback(
    (tab: HistoryCategory) => {
      setActiveTab(tab);
      resetPreviewInteraction();
    },
    [resetPreviewInteraction],
  );
  const changeSearchQuery = useCallback(
    (query: string) => {
      setSearchQuery(query);
      resetPreviewInteraction();
    },
    [resetPreviewInteraction],
  );
  const filterOptions = (
    <>
      <Select
        aria-label="Filtro data"
        value={activeDateFilter}
        options={[
          { value: "all", label: "Sempre", icon: <IconCalendar size={15} stroke={1.75} /> },
          { value: "today", label: "Oggi", icon: <IconCalendar size={15} stroke={1.75} /> },
          { value: "7d", label: "7 giorni", icon: <IconCalendar size={15} stroke={1.75} /> },
          { value: "30d", label: "30 giorni", icon: <IconCalendar size={15} stroke={1.75} /> },
        ]}
        onChange={(value) => {
          setActiveDateFilter(value);
          resetPreviewInteraction();
        }}
      />
      <Select
        aria-label="Filtro fissaggio"
        value={activePinFilter}
        options={[
          { value: "all", label: "Tutti", icon: <IconPin size={15} stroke={1.75} /> },
          { value: "pinned", label: "Fissati", icon: <IconPinFilled size={15} stroke={1.75} /> },
          { value: "unpinned", label: "Non fissati", icon: <IconPinnedOff size={15} stroke={1.75} /> },
        ]}
        onChange={(value) => {
          setActivePinFilter(value);
          resetPreviewInteraction();
        }}
      />
      <Select
        aria-label="Filtro origine"
        value={activeSourceFilter}
        options={[
          { value: "all", label: "Sorgente", icon: <IconDevices size={15} stroke={1.75} /> },
          { value: "extension", label: "Estensione", icon: <IconBrowser size={15} stroke={1.75} /> },
          { value: "desktop", label: "Desktop", icon: <IconDeviceDesktop size={15} stroke={1.75} /> },
        ]}
        onChange={(value) => {
          setActiveSourceFilter(value);
          resetPreviewInteraction();
        }}
      />
      {historyQuery.facets.apps.length > 0 && (
        <Select
          aria-label="Filtro app"
          value={activeApp}
          options={[
            { value: "", label: "App", icon: <IconDeviceDesktop size={15} stroke={1.75} /> },
            ...historyQuery.facets.apps.map((app) => ({
              value: normalizeExecutableIdentity(app.executable),
              label: app.name,
            })),
          ]}
          onChange={(value) => { setActiveApp(value); resetPreviewInteraction(); }}
        />
      )}
      {activeTab === "file" && historyQuery.facets.formats.length > 0 && (
        <Select
          aria-label="Filtro formato"
          value={activeFormat}
          options={[
            { value: "", label: "Formato" },
            ...historyQuery.facets.formats.map((format) => ({ value: format, label: format.toUpperCase() })),
          ]}
          onChange={(value) => { setActiveFormat(value); resetPreviewInteraction(); }}
        />
      )}
      {activeTab === "code" && codeLanguages.length > 0 && (
        <Select
          aria-label="Filtro lingua"
          value={activeLanguage}
          options={[
            { value: "", label: "Linguaggio", icon: <IconCode size={15} stroke={1.75} /> },
            ...codeLanguages.map((language) => ({
              value: language,
              label: language,
            })),
          ]}
          onChange={(value) => {
            setActiveLanguage(value);
            resetPreviewInteraction();
          }}
        />
      )}
      {activeFilterCount > 0 && (
        <button
          type="button"
          class="tooltip-clear-filters"
          aria-label="Azzera filtri"
          onClick={clearFilters}
        >
          Azzera
        </button>
      )}
    </>
  );
  const filterPopoverKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || !filterPopoverOpen) return;
    event.preventDefault();
    event.stopPropagation();
    closeFilterPopover();
  };
  const densityToggle = (
    <SegmentedControl
      iconOnly
      className="history-density-toggle"
      aria-label="Visualizzazione"
      value={props.density}
      options={[
        { value: "compact", label: "Compatta", icon: <IconList size={16} stroke={1.75} /> },
        { value: "detailed", label: "Dettagliata", icon: <IconListDetails size={16} stroke={1.75} /> },
        { value: "cards", label: "Schede", icon: <IconLayoutGrid size={16} stroke={1.75} /> },
      ]}
      onChange={(density) => { setFilterPopoverOpen(false); props.onDensityChange(density); }}
    />
  );

  return (
    <div
      ref={resultContainerRef}
      class={`tooltip-container history-panel history-panel--${props.density}`}
      tabIndex={-1}
    >
      <TabBar
        tabs={tabs}
        activeTab={activeTab}
        onTabChange={changeTab}
        counts={tabCounts}
      />
      <SearchBar
        query={searchQuery}
        autoFocus={props.autoFocusSearch !== false}
        activeDescendant={undefined}
        onQueryChange={changeSearchQuery}
        onFocus={() => {
          searchFocusedRef.current = true;
          setIsSearchFocused(true);
          setResultsOwnFocus(false);
          setKeyboardPreviewActive(false);
        }}
        onBlur={() => {
          searchFocusedRef.current = false;
          setIsSearchFocused(false);
        }}
      />
      {props.density === "compact" || props.density === "cards" ? (
        <div class="history-panel-compact-toolbar">
          <div
            class="history-panel-filter-control"
            onKeyDown={filterPopoverKeyDown}
          >
            <button
              ref={filterButtonRef}
              type="button"
              class="tooltip-clear-filters history-panel-filter-button"
              aria-label="Filtri"
              aria-haspopup="dialog"
              aria-expanded={filterPopoverOpen}
              aria-controls="history-panel-filter-options"
              onClick={() => setFilterPopoverOpen((open) => !open)}
            >
              Filtri
              {activeFilterCount > 0 && (
                <span class="history-panel-filter-count">{activeFilterCount}</span>
              )}
            </button>
            {filterPopoverOpen && (
              <div
                id="history-panel-filter-options"
                class="history-panel-filter-popover"
                role="dialog"
                aria-label="Filtri"
              >
                <div class="tooltip-filter-row">{filterOptions}</div>
              </div>
            )}
          </div>
          <button
            type="button"
            class="tooltip-clear-filters"
            aria-label="Selezione multipla"
            aria-pressed={isSelectMode}
            onClick={toggleSelectMode}
          >
            Seleziona
          </button>
          <div class="history-panel-toolbar-actions">
            {props.headerSlot}
            {densityToggle}
          </div>
        </div>
      ) : (
        <div class="tooltip-filter-row">
          {filterOptions}
          <button
            type="button"
            class="tooltip-clear-filters"
            aria-label="Selezione multipla"
            aria-pressed={isSelectMode}
            onClick={toggleSelectMode}
          >
            Seleziona
          </button>
          <div class="history-panel-toolbar-actions">
            {props.headerSlot}
            {densityToggle}
          </div>
        </div>
      )}
      {historyQuery.error && (
        <div class="history-query-error" role="alert">
          <span>
            {filteredItems.length > 0
              ? "Aggiornamento non riuscito: i risultati mostrati potrebbero non essere attuali."
              : "Impossibile caricare la cronologia."}
          </span>
          <button type="button" onClick={historyQuery.refresh}>
            Riprova
          </button>
        </div>
      )}
      {!(historyQuery.error && filteredItems.length === 0) && (
      <ItemList
        items={filteredItems}
        density={props.density}
        onColumnsChange={setGridColumns}
        onImageDrag={client.startImageDrag}
        colorCategory={props.colorCategory}
        dateDisplay={dateDisplay}
        loadLinkPreview={loadLinkPreview}
        getAppIcon={client.getAppIcon}
        getFileAvailability={client.getFileAvailability}
        searchQuery={historyQuery.loading ? "" : searchQuery}
        selectedIndex={resultsOwnFocus ? selectedIndex : -1}
        activeDescendant={resultsOwnFocus ? activeOptionId : undefined}
        onPaste={handlePaste}
        onCopy={handleCopy}
        onTogglePin={handleTogglePin}
        onDelete={handleDelete}
        onOpenLink={handleOpenLink}
        onPreview={openLargePreview}
        onAssignQuickSlot={handleAssignQuickSlot}
        selectMode={isSelectMode}
        selectedIds={selectedIds}
        onToggleSelect={toggleItem}
        onPointerHighlight={handlePointerHighlight}
        onPointerLeave={handleListPointerLeave}
        onResultsFocusChange={handleResultsFocus}
        onRequestThumbnail={requestThumbnail}
        onLoadContent={loadContent}
        onUpdateLanguage={handleUpdateLanguage}
        hasMore={historyQuery.hasMore}
        onLoadMore={historyQuery.loadMore}
      />
      )}
      {props.density === "compact" && previewItem && (
        <aside
          ref={previewStripRef}
          class="history-preview-strip"
          onMouseLeave={(event) => {
            const viewport = resultContainerRef.current?.querySelector(
              ".tooltip-item-viewport",
            );
            if (
              event.relatedTarget instanceof Node &&
              viewport?.contains(event.relatedTarget)
            ) {
              return;
            }
            handlePointerHighlight(null);
          }}
          aria-label="Anteprima elemento evidenziato"
          aria-live={keyboardPreviewActive ? "polite" : undefined}
          aria-atomic="true"
        >
          <div class="history-preview-strip__main">
            {hasHistoryThumbnail(previewItem) ? (
              <img
                src={previewImage}
                alt="Anteprima immagine degli appunti"
                loading="lazy"
                decoding="async"
              />
            ) : previewItem.type === "link" ? (
              <>
                <LinkVisual
                  itemId={previewItem.id}
                  url={previewItem.content}
                  variant="tile"
                  loadPreview={loadLinkPreview}
                />
                {props.linkPreviewsEnabled === false &&
                  previewLinkLoaded &&
                  !previewLink &&
                  props.onEnableLinkPreviews && (
                    <div class="history-preview-strip__link-opt-in">
                      <button
                        type="button"
                        onClick={() => {
                          void Promise.resolve()
                            .then(() => props.onEnableLinkPreviews?.())
                            .catch(() =>
                              showToast("Impossibile abilitare le anteprime dei link.", "error"),
                            );
                        }}
                      >
                        Carica anteprime dei link
                      </button>
                      <span>Per caricarle verranno contattati i siti collegati.</span>
                    </div>
                  )}
              </>
            ) : (
              <div class={`history-preview-strip__content${previewItem.type === "code" ? " is-code" : ""}`}>
                <span class={previewColor ? "history-preview-strip__color-value" : undefined}>
                  {previewColor && <ColorSwatch color={previewColor} />}
                  <span>{previewContent ?? previewItem.preview}</span>
                </span>
              </div>
            )}
          </div>
          <div class="history-preview-strip__metadata">
            <span title={formatSourceContext(previewItem)}>
              {formatSourceContext(previewItem) || previewItem.source}
            </span>
            {previewItem.type === "image" && previewItem.ocrText && (
              <span>Testo riconosciuto</span>
            )}
            <HistoryTime
              timestamp={previewItem.timestamp}
              display={dateDisplay}
              variant="detailed"
              class="history-preview-strip__time"
            />
            {previewItem.type === "code" && (
              <Select
                aria-label="Linguaggio dell'anteprima"
                value={previewItem.language || "text"}
                options={(
                  previewItem.language &&
                  !CODE_LANGUAGES.includes(previewItem.language)
                    ? [previewItem.language, ...CODE_LANGUAGES]
                    : CODE_LANGUAGES
                ).map((language) => ({ value: language, label: language }))}
                onChange={(language) =>
                  void handleUpdateLanguage(previewItem.id, language)
                }
              />
            )}
          </div>
        </aside>
      )}
      {quickSlotPicker && (
        <section
          ref={quickSlotDialogRef}
          class="tooltip-quick-slot-picker"
          role="dialog"
          aria-modal="true"
          aria-label="Assegna a Quick Armory"
          tabIndex={-1}
          data-quick-slot-item-id={quickSlotPicker.item.id}
        >
          <div class="tooltip-quick-slot-picker__panel">
            <header class="tooltip-quick-slot-picker__header">
              <div>
                <strong>Assegna a Quick Armory</strong>
                <p>
                  {quickSlotPicker.item.type}: {quickSlotPicker.item.preview}
                </p>
              </div>
              <button
                type="button"
                aria-label="Annulla assegnazione slot"
                onClick={closeQuickSlotPicker}
              >
                <IconX aria-hidden="true" size={16} stroke={1.75} />
              </button>
            </header>
            {quickSlotPicker.isLoading ? (
              <p class="tooltip-quick-slot-picker__status" role="status">
                Caricamento slot…
              </p>
            ) : (
              <div class="tooltip-quick-slot-picker__slots">
                {QUICK_SLOT_NUMBERS.map((slot) => {
                  const occupant = quickSlotPicker.slots.find(
                    (entry) => entry.slot === slot,
                  );
                  return (
                    <button
                      key={slot}
                      type="button"
                      aria-label={`Slot ${slot}`}
                      class={`tooltip-quick-slot-picker__slot${occupant ? " is-occupied" : ""}`}
                      disabled={quickSlotPicker.isPending}
                      onClick={() => void saveQuickSlotAssignment(slot, false)}
                    >
                      <span>{slot}</span>
                      <small>
                        {occupant ? formatQuickSlotSummary(occupant) : "Libero"}
                      </small>
                    </button>
                  );
                })}
              </div>
            )}
            {quickSlotPicker.error && (
              <p class="tooltip-quick-slot-picker__error" role="alert">
                {quickSlotPicker.error}
              </p>
            )}
            {quickSlotPicker.replacementOccupant && (
              <div class="tooltip-quick-slot-picker__replacement" role="alert">
                <p>
                  Lo slot {quickSlotPicker.pendingSlot} è occupato da{" "}
                  <strong>
                    {formatQuickSlotSummary(
                      quickSlotPicker.replacementOccupant,
                    )}
                  </strong>
                  .
                </p>
                <div>
                  <button
                    type="button"
                    aria-label="Conferma sostituzione slot"
                    disabled={quickSlotPicker.isPending}
                    onClick={confirmQuickSlotReplacement}
                  >
                    Sostituisci
                  </button>
                  <button type="button" onClick={closeQuickSlotPicker}>
                    Annulla
                  </button>
                </div>
              </div>
            )}
          </div>
        </section>
      )}
      {isSelectMode && (
        <BulkActions
          selectedCount={selectedIds.size}
          onPasteAll={pasteSelected}
          transferableCount={filteredItems.reduce((count, item) =>
            count + Number(item.type !== "image" && selectedIds.has(item.id)), 0)}
          canSelectAll={selectedIds.size < filteredItems.length}
          onCopyAll={copySelected}
          onDeleteAll={deleteSelected}
          onSelectAll={selectAll}
          onExitSelectMode={toggleSelectMode}
        />
      )}
      {largePreview && <PreviewOverlay
        key={largePreview.id}
        item={largePreview}
        client={client}
        colorCategory={props.colorCategory}
        onClose={closeLargePreview}
        onSaved={saveLargePreview}
        onDerived={addPreviewImage}
        dateDisplay={dateDisplay}
        onCopy={handleCopy}
        onPaste={handlePaste}
      />}
      {toast && (
        <div class={`tooltip-toast tooltip-toast--${toast.kind}${toast.leaving ? " is-leaving" : ""}`} role={toast.kind === "error" ? "alert" : "status"}>
          {toast.kind === "success" && (
            <span class="tooltip-toast__check" aria-hidden="true">
              <IconCheck size={16} stroke={1.75} />
            </span>
          )}
          <span>{toast.message}</span>
          {toast.kind === "undo" && <button ref={undoButtonRef} type="button" onClick={restoreUndo}>Annulla</button>}
        </div>
      )}
    </div>
  );
}

export default HistoryPanel;

function formatQuickSlotSummary(slot: QuickSlotView): string {
  const preview = slot.item.preview.trim();
  return preview ? `${slot.item.type}: ${preview}` : slot.item.type;
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

/**
 * Keeps Tab inside a modal dialog: from its last (first, with Shift) control,
 * or from anywhere outside its controls, focus wraps instead of escaping.
 * Tabbing between the dialog's own controls is left to the browser.
 */
function trapTab(event: KeyboardEvent, dialog: HTMLElement) {
  if (event.key !== "Tab") return;
  const controls = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  const origin = event.composedPath()[0];
  const index = origin instanceof HTMLElement ? controls.indexOf(origin) : -1;
  if (index !== -1 && index !== (event.shiftKey ? 0 : controls.length - 1)) return;
  event.preventDefault();
  const target = event.shiftKey ? controls[controls.length - 1] : controls[0];
  (target ?? dialog).focus({ preventScroll: true });
}

const PREVIEW_STRIP_MAX_LINES = 4;
const PREVIEW_STRIP_MAX_CHARACTERS = 512;

/** The strip shows at most four lines; the full payload never enters the DOM. */
function boundPreviewStripText(content: string): string {
  const head = content.slice(0, PREVIEW_STRIP_MAX_CHARACTERS);
  const lines = head.split("\n", PREVIEW_STRIP_MAX_LINES + 1);
  const bounded = lines.slice(0, PREVIEW_STRIP_MAX_LINES).join("\n");
  return bounded.length < content.length ? `${bounded}…` : bounded;
}
