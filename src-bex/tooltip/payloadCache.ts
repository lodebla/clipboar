interface QueueEntry {
  id: string;
  resolve: (content: string) => void;
  reject: (error: unknown) => void;
}

export class TooltipPayloadCache {
  private readonly cache = new Map<string, string>();
  private readonly inFlight = new Map<string, Promise<string>>();
  private readonly queue: QueueEntry[] = [];
  private active = 0;

  constructor(
    private readonly loader: (id: string) => Promise<string>,
    private readonly concurrency = 2,
  ) {}

  load(id: string): Promise<string> {
    const cached = this.cache.get(id);
    if (cached !== undefined) return Promise.resolve(cached);
    const pending = this.inFlight.get(id);
    if (pending) return pending;

    const promise = new Promise<string>((resolve, reject) => {
      this.queue.push({ id, resolve, reject });
      this.pump();
    });
    this.inFlight.set(id, promise);
    return promise;
  }

  clear(): void {
    this.cache.clear();
  }

  private pump(): void {
    while (this.active < this.concurrency && this.queue.length > 0) {
      const entry = this.queue.shift()!;
      this.active += 1;
      void this.loader(entry.id)
        .then((content) => {
          this.cache.set(entry.id, content);
          entry.resolve(content);
        })
        .catch(entry.reject)
        .finally(() => {
          this.active -= 1;
          this.inFlight.delete(entry.id);
          this.pump();
        });
    }
  }
}
