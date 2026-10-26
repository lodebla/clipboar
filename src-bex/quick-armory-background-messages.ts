import { CLIPBOARD_MESSAGES } from "../src/shared/clipboard-messages";
import {
  buildQuickArmorySession,
  type QuickArmorySession,
  type QuickSlotView,
} from "../src/shared/quick-armory";
import type {
  HistoryCatalogSnapshot,
  HistoryMutation,
} from "../src/shared/history-repository";
import type { UserSettings } from "../src/shared/types";
import {
  isQuickSlotItemId,
  isQuickSlotNumber,
  type QuickSlotRepository,
} from "../src/shared/quick-slots";

interface QuickArmoryMessage {
  type?: string;
  data?: unknown;
}

interface QuickArmoryRepository {
  getCatalogSnapshot(): Promise<HistoryCatalogSnapshot>;
  setPinned(id: string, pinned: boolean): Promise<HistoryMutation>;
}

interface QuickArmorySettings {
  armoryMode: UserSettings["armoryMode"];
  armoryHistoryLimit: UserSettings["armoryHistoryLimit"];
  colorCategory?: UserSettings["colorCategory"];
}

interface Dependencies {
  repository: QuickArmoryRepository;
  quickSlots: QuickSlotRepository;
  loadSettings(): Promise<QuickArmorySettings>;
  onHistoryMutation?(mutation: HistoryMutation): void | Promise<void>;
  onSlotsChanged?(): void | Promise<void>;
}

interface HistoryInvalidationDependencies {
  repository: Pick<QuickArmoryRepository, "getCatalogSnapshot">;
  quickSlots: Pick<QuickSlotRepository, "reconcile">;
  onInvalidated(): void | Promise<void>;
}

interface SessionResponse {
  success: true;
  session: QuickArmorySession;
  slots: QuickSlotView[];
}

function isMessageData(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sessionResponse(session: QuickArmorySession): SessionResponse {
  return { success: true, session, slots: session.slots };
}

export function createQuickArmoryMessageHandler(dependencies: Dependencies) {
  let assignmentQueue: Promise<void> = Promise.resolve();

  const enqueueAssignment = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = assignmentQueue.then(operation, operation);
    assignmentQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  const resolveSession = async (): Promise<QuickArmorySession> => {
    const [snapshot, slots, settings] = await Promise.all([
      dependencies.repository.getCatalogSnapshot(),
      dependencies.quickSlots.list(),
      dependencies.loadSettings(),
    ]);
    return buildQuickArmorySession({
      snapshot,
      slots,
      mode: settings.armoryMode,
      historyLimit: settings.armoryHistoryLimit,
      colorCategory: settings.colorCategory,
    });
  };

  return async function handleQuickArmoryMessage(
    message: QuickArmoryMessage,
  ): Promise<unknown> {
    const type = message?.type;

    switch (type) {
      case CLIPBOARD_MESSAGES.getQuickArmorySession:
      case CLIPBOARD_MESSAGES.subscribeQuickArmory:
        return sessionResponse(await resolveSession());

      case CLIPBOARD_MESSAGES.getQuickSlots:
        return { success: true, slots: (await resolveSession()).slots };

      case CLIPBOARD_MESSAGES.unsubscribeQuickArmory:
        return { success: true };

      case CLIPBOARD_MESSAGES.assignQuickSlot: {
        return enqueueAssignment(async () => {
          const data = isMessageData(message.data) ? message.data : {};
          const slot = data.slot;
          const itemId = data.itemId;
          if (!isQuickSlotNumber(slot))
            return { success: false, error: "Invalid quick slot" };
          if (!isQuickSlotItemId(itemId))
            return { success: false, error: "Clipboard item no longer exists" };

          const [snapshot, slots, settings] = await Promise.all([
            dependencies.repository.getCatalogSnapshot(),
            dependencies.quickSlots.list(),
            dependencies.loadSettings(),
          ]);
          if (!snapshot.entries.some((entry) => entry.id === itemId))
            return { success: false, error: "Clipboard item no longer exists" };

          const occupied = slots.find((entry) => entry.slot === slot);
          if (
            occupied &&
            occupied.itemId !== itemId &&
            data.replace !== true
          ) {
            const session = buildQuickArmorySession({
              snapshot,
              slots,
              mode: settings.armoryMode,
              historyLimit: settings.armoryHistoryLimit,
              colorCategory: settings.colorCategory,
            });
            return {
              success: false,
              error: "Quick slot is occupied",
              occupant: session.slots.find((entry) => entry.slot === slot),
              slots: session.slots,
            };
          }

          const mutation = await dependencies.repository.setPinned(itemId, true);
          await dependencies.quickSlots.assign(slot, itemId);
          await dependencies.onHistoryMutation?.(mutation);
          return sessionResponse(await resolveSession());
        });
      }

      case CLIPBOARD_MESSAGES.removeQuickSlot: {
        const data = isMessageData(message.data) ? message.data : {};
        const slot = data.slot;
        if (!isQuickSlotNumber(slot))
          return { success: false, error: "Invalid quick slot" };

        await dependencies.quickSlots.remove(slot);
        await dependencies.onSlotsChanged?.();
        return sessionResponse(await resolveSession());
      }

      default:
        return null;
    }
  };
}

export function createQuickArmoryHistoryInvalidation(
  dependencies: HistoryInvalidationDependencies,
) {
  return async function invalidateQuickArmoryForHistoryMutation(
    _mutation: HistoryMutation,
  ): Promise<HistoryCatalogSnapshot> {
    const snapshot = await dependencies.repository.getCatalogSnapshot();
    await dependencies.quickSlots.reconcile(
      new Set(snapshot.entries.map((entry) => entry.id)),
    );
    await dependencies.onInvalidated();
    return snapshot;
  };
}
