import { createRequiredError, type DriverFactory, normalizeKey } from "./utils/index.ts";
import { TTL_INDEX_KEY, TTLIndex, normalizeTTLExpiresAt } from "./utils/ttl.ts";
import type { TransactionOptions } from "../types.ts";

export interface LocalStorageOptions {
  base?: string;
  window?: typeof window;
  windowKey?: "localStorage" | "sessionStorage";
  storage?: typeof window.localStorage | typeof window.sessionStorage;
  /** @deprecated use `storage` option */
  sessionStorage?: typeof window.sessionStorage;
  /** @deprecated use `storage` option */
  localStorage?: typeof window.localStorage;
}

const DRIVER_NAME = "localstorage";

const driver: DriverFactory<LocalStorageOptions, Storage> = (opts = {}) => {
  const storage: typeof window.localStorage | typeof window.sessionStorage =
    opts.storage ||
    opts.localStorage ||
    opts.sessionStorage ||
    (opts.window || globalThis.window)?.[opts.windowKey || "localStorage"];

  if (!storage) {
    throw createRequiredError(DRIVER_NAME, "localStorage");
  }

  const base = opts.base ? normalizeKey(opts.base) : "";
  const r = (key: string) => (base ? `${base}:` : "") + key;
  const ttlIndex = new TTLIndex({
    readIndex: () => storage!.getItem(r(TTL_INDEX_KEY)),
    writeIndex: (value) => storage!.setItem(r(TTL_INDEX_KEY), value),
  });
  const expireTTLKey = async (key: string): Promise<void> => {
    storage!.removeItem(r(key));
    await ttlIndex.delete(key).catch(() => {});
  };

  let _storageListener: undefined | ((ev: StorageEvent) => void);
  const _unwatch = () => {
    if (_storageListener) {
      opts.window?.removeEventListener("storage", _storageListener);
    }
    _storageListener = undefined;
  };

  return {
    name: DRIVER_NAME,
    options: opts,
    getInstance: () => storage!,
    flags: {
      ttl: true,
    },
    async hasItem(key: string) {
      await ttlIndex.ensureLoaded();
      if (ttlIndex.isExpired(key)) {
        await expireTTLKey(key);
        return false;
      }
      return Object.prototype.hasOwnProperty.call(storage!, r(key));
    },
    async getItem(key: string) {
      await ttlIndex.ensureLoaded();
      if (ttlIndex.isExpired(key)) {
        await expireTTLKey(key);
        return null;
      }
      const value = storage!.getItem(r(key));
      if (value === null) {
        await ttlIndex.delete(key).catch(() => {});
      }
      return value;
    },
    async setItem(key: string, value: string, options: TransactionOptions = {}) {
      const expiresAt = normalizeTTLExpiresAt(options.ttl);
      if (expiresAt !== undefined) {
        await ttlIndex.ensureLoaded();
        await ttlIndex.set(key, expiresAt);
        storage!.setItem(r(key), value);
        return;
      }
      storage!.setItem(r(key), value);
      await ttlIndex.ensureLoaded();
      await ttlIndex.delete(key);
    },
    async removeItem(key: string) {
      storage!.removeItem(r(key));
      await ttlIndex.ensureLoaded();
      await ttlIndex.delete(key);
    },
    async getKeys() {
      const allKeys = Object.keys(storage!);
      const relativeKeys = base
        ? allKeys
            .filter((key) => key.startsWith(`${base}:`))
            .map((key) => key.slice(base.length + 1))
        : allKeys;
      await ttlIndex.ensureLoaded();
      const keys: string[] = [];
      for (const key of relativeKeys) {
        if (key === TTL_INDEX_KEY) {
          continue;
        }
        if (ttlIndex.isExpired(key)) {
          await expireTTLKey(key);
          continue;
        }
        keys.push(key);
      }
      return keys;
    },
    async clear(prefix = "") {
      const _base = [base, prefix].filter(Boolean).join(":");
      if (_base) {
        for (const key of Object.keys(storage!)) {
          if (key.startsWith(`${_base}:`)) {
            storage?.removeItem(key);
          }
        }
      } else {
        storage!.clear();
      }
      if (!prefix) {
        ttlIndex.clear();
      } else {
        await ttlIndex.ensureLoaded();
        await ttlIndex.deletePrefix(normalizeKey(prefix));
      }
    },
    dispose() {
      if (opts.window && _storageListener) {
        opts.window.removeEventListener("storage", _storageListener);
      }
    },
    watch(callback) {
      if (!opts.window) {
        return _unwatch;
      }
      _storageListener = (ev: StorageEvent) => {
        if (ev.key === r(TTL_INDEX_KEY)) {
          return;
        }
        if (ev.key) {
          callback(ev.newValue ? "update" : "remove", ev.key);
        }
      };
      opts.window.addEventListener("storage", _storageListener);
      return _unwatch;
    },
  };
};

export default driver;
