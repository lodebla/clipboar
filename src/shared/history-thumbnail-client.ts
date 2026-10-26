export interface HistoryThumbnailLease {
  promise: Promise<string>;
  cancel(): void;
}

interface ThumbnailTask {
  id: string;
  promise: Promise<string>;
  resolve: (value: string) => void;
  reject: (error: unknown) => void;
  consumers: number;
  state: "queued" | "running";
}

export class HistoryThumbnailClient {
  private readonly cache = new Map<string, string>();
  private readonly tasks = new Map<string, ThumbnailTask>();
  private readonly queue: ThumbnailTask[] = [];
  private active = 0;
  private disposed = false;

  constructor(
    private readonly loader: (id: string) => Promise<string>,
    private readonly concurrency = 2,
  ) {}

  request(id: string): HistoryThumbnailLease {
    const cached = this.cache.get(id);
    if (cached !== undefined)
      return { promise: Promise.resolve(cached), cancel() {} };
    if (this.disposed)
      return { promise: Promise.resolve(""), cancel() {} };

    let task = this.tasks.get(id);
    if (!task) {
      let resolve!: (value: string) => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<string>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      task = { id, promise, resolve, reject, consumers: 1, state: "queued" };
      this.tasks.set(id, task);
      this.queue.push(task);
      this.pump();
    } else {
      task.consumers += 1;
    }
    let active = true;
    return {
      promise: task.promise,
      cancel: () => {
        if (!active) return;
        active = false;
        task!.consumers -= 1;
        if (task!.consumers === 0 && task!.state === "queued") {
          const index = this.queue.indexOf(task!);
          if (index >= 0) this.queue.splice(index, 1);
          this.tasks.delete(id);
          task!.resolve("");
        }
      },
    };
  }

  clear(): void {
    this.cache.clear();
  }

  dispose(): void {
    this.disposed = true;
    for (const task of this.queue.splice(0)) {
      this.tasks.delete(task.id);
      task.resolve("");
    }
    this.cache.clear();
  }

  private pump(): void {
    while (!this.disposed && this.active < Math.max(1, this.concurrency)) {
      const task = this.queue.shift();
      if (!task) return;
      if (task.consumers === 0) {
        this.tasks.delete(task.id);
        task.resolve("");
        continue;
      }
      task.state = "running";
      this.active += 1;
      void this.loader(task.id).then((value) => {
        if (value) this.cache.set(task.id, value);
        task.resolve(value);
      }, task.reject).finally(() => {
        this.tasks.delete(task.id);
        this.active -= 1;
        this.pump();
      });
    }
  }
}
