import {
  normalizeHistoryQuery,
  type HistoryPage,
  type HistoryQuery,
} from "../src/shared/history-query";

type Deferred = (callback: () => void) => void;
type Executor = (request: HistoryQuery) => Promise<HistoryPage>;

interface PendingRequest {
  request: HistoryQuery;
  resolve: (page: HistoryPage) => void;
  reject: (error: unknown) => void;
}

interface SessionState {
  scheduled: boolean;
  running: boolean;
  pending?: PendingRequest;
}

export class HistoryQueryScheduler {
  private readonly sessions = new Map<string, SessionState>();

  constructor(
    private readonly execute: Executor,
    private readonly defer: Deferred = (callback) => {
      setTimeout(callback, 0);
    },
  ) {}

  schedule(request: Partial<HistoryQuery>): Promise<HistoryPage> {
    const normalized = normalizeHistoryQuery(request);
    const session = this.sessions.get(normalized.clientId) || {
      scheduled: false,
      running: false,
    };
    this.sessions.set(normalized.clientId, session);
    if (session.pending) session.pending.resolve(stalePage(session.pending.request));
    const promise = new Promise<HistoryPage>((resolve, reject) => {
      session.pending = { request: normalized, resolve, reject };
    });
    this.scheduleSession(normalized.clientId, session);
    return promise;
  }

  private scheduleSession(clientId: string, session: SessionState): void {
    if (session.running || session.scheduled) return;
    session.scheduled = true;
    this.defer(() => {
      session.scheduled = false;
      const pending = session.pending;
      if (!pending) return;
      session.pending = undefined;
      session.running = true;
      void this.execute(pending.request).then(pending.resolve, pending.reject).finally(() => {
        session.running = false;
        if (session.pending) this.scheduleSession(clientId, session);
        else this.sessions.delete(clientId);
      });
    });
  }
}

function stalePage(request: HistoryQuery): HistoryPage {
  return {
    success: false,
    items: [],
    revision: 0,
    token: request.token,
    hasMore: false,
    reset: false,
    stale: true,
    facets: { tabCounts: {}, languages: [], apps: [], formats: [] },
  };
}
