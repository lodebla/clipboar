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
    sendMessage(message: any, callback?: (response: any) => void): void;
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
    };
  };
  tabs?: {
    create(options: { url?: string }, callback?: (tab: any) => void): void;
    query(queryInfo: any, callback?: (tabs: any[]) => void): void;
    sendMessage(
      tabId: number,
      message: any,
      callback?: (response: any) => void,
    ): void;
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
