export const TTL_INDEX_KEY = "__unstorage_ttl_index__";

export const FS_TTL_INDEX_FILE = ".unstorage-ttl.json";

export function normalizeTTLExpiresAt(ttl: unknown, now: number = Date.now()): number | undefined {
  if (typeof ttl !== "number" || !Number.isFinite(ttl) || ttl <= 0) {
    return undefined;
  }
  const expiresAt = now + ttl * 1000;
  return Number.isFinite(expiresAt) ? expiresAt : undefined;
}

export function isTTLExpired(expiresAt: number | undefined, now: number = Date.now()): boolean {
  return expiresAt !== undefined && expiresAt <= now;
}

export interface TTLIndexAdapter {
  readIndex: () => string | null | Promise<string | null>;
  writeIndex: (value: string) => void | Promise<void>;
}

export class TTLIndex {
  private readonly expiresAt = new Map<string, number>();
  private loadedPromise: Promise<void> | undefined;
  private writeChain: Promise<void> = Promise.resolve();
  private readonly adapter: TTLIndexAdapter;

  constructor(adapter: TTLIndexAdapter) {
    this.adapter = adapter;
  }

  ensureLoaded(): Promise<void> {
    this.loadedPromise ??= this.load();
    return this.loadedPromise;
  }

  private async load(): Promise<void> {
    const raw = await this.adapter.readIndex();
    if (typeof raw !== "string" || raw.length === 0) {
      return;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") {
        return;
      }
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value === "number" && Number.isFinite(value) && value > 0) {
          this.expiresAt.set(key, value);
        }
      }
    } catch {
      this.expiresAt.clear();
    }
  }

  getExpiresAt(key: string): number | undefined {
    return this.expiresAt.get(key);
  }

  isExpired(key: string, now?: number): boolean {
    return isTTLExpired(this.expiresAt.get(key), now);
  }

  async set(key: string, expiresAt: number): Promise<void> {
    this.expiresAt.set(key, expiresAt);
    await this.persist();
  }

  async delete(key: string): Promise<void> {
    if (!this.expiresAt.delete(key)) {
      return;
    }
    await this.persist();
  }

  async deletePrefix(prefix: string): Promise<void> {
    if (!prefix) {
      this.expiresAt.clear();
      await this.persist();
      return;
    }
    for (const key of this.expiresAt.keys()) {
      if (key === prefix || key.startsWith(`${prefix}:`)) {
        this.expiresAt.delete(key);
      }
    }
    await this.persist();
  }

  clear(): void {
    this.expiresAt.clear();
  }

  private persist(): Promise<void> {
    const snapshot = Object.fromEntries(this.expiresAt);
    const write = this.writeChain
      .then(() => this.adapter.writeIndex(JSON.stringify(snapshot)))
      .then(() => undefined);
    this.writeChain = write.catch(() => undefined);
    return write;
  }
}
