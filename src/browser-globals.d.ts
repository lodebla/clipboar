interface ChromeRuntimeMessagePort {
  addListener(
    listener: (
      message: any,
      sender: any,
      sendResponse: (response?: any) => void,
    ) => void | boolean,
  ): void;
  removeListener(
    listener: (
      message: any,
      sender: any,
      sendResponse: (response?: any) => void,
    ) => void | boolean,
  ): void;
}

interface ChromeStorageArea {
  get(
    keys?: string | string[] | Record<string, any> | null,
  ): Promise<Record<string, any>>;
  get(
    keys: string | string[] | Record<string, any> | null,
    callback: (items: Record<string, any>) => void,
  ): void;
  set(items: Record<string, any>): Promise<void>;
  set(items: Record<string, any>, callback: () => void): void;
}

interface ChromeStorageChange {
  oldValue?: any;
  newValue?: any;
}

declare const chrome: {
  runtime: {
    lastError?: { message?: string };
    onMessage: ChromeRuntimeMessagePort;
    sendMessage<T = unknown>(message: unknown): Promise<T>;
    sendMessage<T = unknown>(message: unknown, callback: (response: T) => void): void;
  };
  storage: {
    local: ChromeStorageArea;
    sync: ChromeStorageArea;
    onChanged: {
      addListener(
        listener: (
          changes: Record<string, ChromeStorageChange>,
          areaName: string,
        ) => void,
      ): void;
      removeListener(
        listener: (
          changes: Record<string, ChromeStorageChange>,
          areaName: string,
        ) => void,
      ): void;
    };
  };
  tabs: {
    create(options: { url?: string }): Promise<{ id?: number; url?: string }>;
    create(options: { url?: string }, callback: (tab: { id?: number; url?: string }) => void): void;
    query(queryInfo: unknown): Promise<Array<{ id?: number; url?: string }>>;
    query(queryInfo: unknown, callback: (tabs: Array<{ id?: number; url?: string }>) => void): void;
    sendMessage<T = unknown>(tabId: number, message: unknown): Promise<T>;
    sendMessage<T = unknown>(tabId: number, message: unknown, callback: (response: T) => void): void;
  };
  commands?: {
    getAll(): Promise<
      Array<{ name: string; shortcut: string; description?: string }>
    >;
    update(
      details: { name: string; shortcut: string },
      callback?: () => void,
    ): Promise<void>;
    reset(name: string, callback?: () => void): Promise<void>;
  };
};
