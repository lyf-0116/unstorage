import { destr } from "destr";
import type {
  Storage,
  Driver,
  GetItemOptions,
  GetItemType,
  WatchCallback,
  Unwatch,
  StorageValue,
  WatchEvent,
  TransactionOptions,
} from "./types.ts";
import memory from "./drivers/memory.ts";
import {
  asyncCall,
  BASE64_PREFIX,
  deserializeRaw,
  serializeRaw,
  stringify,
  toBlob,
  toBytes,
  toStream,
} from "./_utils.ts";
import {
  normalizeKey,
  normalizeBaseKey,
  hasDotSegment,
  joinKeys,
  filterKeyByDepth,
  filterKeyByBase,
} from "./utils.ts";

interface StorageCTX {
  mounts: Record<string, Driver>;
  mountpoints: string[];
  watching: boolean;
  unwatch: Record<string, Unwatch>;
  watchListeners: ((event: WatchEvent, key: string) => void)[];
}

export interface CreateStorageOptions {
  driver?: Driver;
}

/** Types that are read from the driver's raw value instead of its serialized one. */
type RawItemType = Extract<GetItemType, "bytes" | "blob" | "stream">;

function isRawType(type: unknown): type is RawItemType {
  return type === "bytes" || type === "blob" || type === "stream";
}

/**
 * Values written with `setItemRaw`, which `text` and `json` decode back to text.
 *
 * Most drivers store them base64 encoded, drivers that can hold binary keep it as-is.
 *
 * The `base64:` prefix is stored in-band, so a regular string starting with it is
 * indistinguishable from a raw value. See the "Raw values" section of the guide.
 */
function isRawValue(value: StorageValue): boolean {
  return typeof value === "string"
    ? value.startsWith(BASE64_PREFIX)
    : ArrayBuffer.isView(value) ||
        value instanceof ArrayBuffer ||
        value instanceof Blob ||
        value instanceof ReadableStream;
}

/** Converts a driver value to the requested `text`/`json` type. */
async function toValueType(
  value: StorageValue,
  type: GetItemType | undefined,
): Promise<StorageValue> {
  if (value === null || value === undefined) {
    return null;
  }

  // An explicit type never surfaces the `base64:` wrapper or a byte array. The default
  // (no type) keeps returning raw values as-is for backwards compatibility.
  if (type !== undefined && isRawValue(value)) {
    value = new TextDecoder().decode(await toBytes(deserializeRaw(value)));
  }

  if (type === "text") {
    return typeof value === "string" ? value : stringify(value);
  }
  // `json` is intentionally lenient (same as the default): values are stored with
  // `stringify()` which keeps strings bare, so `JSON.parse` would throw on them.
  return destr(value) as StorageValue;
}

/** Reads a single key from a driver and converts it to the `type` given in `opts`. */
async function getTypedItem(
  driver: Driver,
  relativeKey: string,
  opts: GetItemOptions = {},
): Promise<StorageValue> {
  const type = opts.type;

  if (isRawType(type)) {
    const raw = driver.getItemRaw
      ? await asyncCall(driver.getItemRaw, relativeKey, opts)
      : deserializeRaw(await asyncCall(driver.getItem, relativeKey, opts));
    if (raw === null || raw === undefined) {
      return null;
    }
    switch (type) {
      case "bytes": {
        return await toBytes(raw);
      }
      case "blob": {
        return await toBlob(raw);
      }
      case "stream": {
        return await toStream(raw);
      }
    }
  }

  return toValueType(await asyncCall(driver.getItem, relativeKey, opts), type);
}

export function createStorage<T extends StorageValue>(
  options: CreateStorageOptions = {},
): Storage<T> {
  const context: StorageCTX = {
    mounts: { "": options.driver || memory() },
    mountpoints: [""],
    watching: false,
    watchListeners: [],
    unwatch: {},
  };

  // An empty key would target the driver's root (e.g. the item named `base`)
  // and `.` / `..` segments could escape it (drivers mapping keys to paths)
  const normalizeItemKey = (key: string) => {
    const normalizedKey = normalizeKey(key);
    if (!normalizedKey || hasDotSegment(normalizedKey)) {
      throw new Error(`[unstorage] Invalid key: ${JSON.stringify(key)}`);
    }
    return normalizedKey;
  };

  const normalizeBase = (base: string | undefined) => {
    const normalizedBase = normalizeBaseKey(base);
    if (hasDotSegment(normalizedBase)) {
      throw new Error(`[unstorage] Invalid base: ${JSON.stringify(base)}`);
    }
    return normalizedBase;
  };

  const getMount = (key: string) => {
    for (const base of context.mountpoints) {
      if (key.startsWith(base)) {
        return {
          base,
          relativeKey: key.slice(base.length),
          driver: context.mounts[base]!,
        };
      }
    }
    return {
      base: "",
      relativeKey: key,
      driver: context.mounts[""]!,
    };
  };

  const getMounts = (base: string, includeParent?: boolean) => {
    return context.mountpoints
      .filter(
        (mountpoint) =>
          mountpoint.startsWith(base) || (includeParent && base!.startsWith(mountpoint)),
      )
      .map((mountpoint) => ({
        relativeBase: base.length > mountpoint.length ? base!.slice(mountpoint.length) : undefined,
        mountpoint,
        driver: context.mounts[mountpoint]!,
      }));
  };

  /**
   * Mounts to query for a base.
   *
   * A base that is itself a mount point only targets that mount. Nested mounts own
   * their subtree, so their keys must not leak into (or be cleared through) the
   * exact mount. Arbitrary prefixes below a mount still query the parent driver and
   * all mounted children.
   */
  const getQueryMounts = (base: string, includeParent: boolean) => {
    if (base && context.mounts[base]) {
      return [
        {
          relativeBase: undefined,
          mountpoint: base,
          driver: context.mounts[base]!,
        },
      ];
    }
    return getMounts(base, includeParent);
  };

  /** Whether a full storage key starts with one of the already handled mounts. */
  const isMaskedKey = (key: string, maskedMounts: string[]) => {
    for (const mountpoint of maskedMounts) {
      if (key.startsWith(mountpoint)) {
        return true;
      }
    }
    return false;
  };

  /** Whether a driver-relative key is under the normalized colon prefix. */
  const isKeyInPrefix = (key: string, prefix: string) => {
    if (!prefix) {
      return true;
    }
    const normalizedKey = normalizeKey(key);
    return normalizedKey.startsWith(prefix + ":");
  };

  /** Clear a whole mount, using its native `clear` when available. */
  const clearMount = async (driver: Driver, opts: TransactionOptions) => {
    if (driver.clear) {
      return asyncCall(driver.clear, undefined, opts);
    }
    if (!driver.removeItem) {
      return; // Readonly
    }
    const keys = await asyncCall(driver.getKeys, "", opts);
    return Promise.all(keys.map((key) => asyncCall(driver.removeItem!, key, opts)));
  };

  /**
   * Remove only driver-relative keys under `relativeBase`.
   *
   * Used for parent drivers and scoped descendant mounts, where a driver's native
   * `clear` could otherwise clear unrelated keys from its root.
   */
  const clearPrefix = async (
    driver: Driver,
    relativeBase: string | undefined,
    opts: TransactionOptions,
  ) => {
    if (!driver.removeItem) {
      return; // Readonly
    }
    const prefix = normalizeKey(relativeBase);
    const keys = await asyncCall(driver.getKeys, relativeBase || "", opts);
    const matchingKeys = prefix ? keys.filter((key) => isKeyInPrefix(key, prefix)) : keys;
    return Promise.all(matchingKeys.map((key) => asyncCall(driver.removeItem!, key, opts)));
  };

  const onChange: WatchCallback = (event, key) => {
    if (!context.watching) {
      return;
    }
    key = normalizeKey(key);
    for (const listener of context.watchListeners) {
      listener(event, key);
    }
  };

  const startWatch = async () => {
    if (context.watching) {
      return;
    }
    context.watching = true;
    for (const mountpoint in context.mounts) {
      context.unwatch[mountpoint] = await watch(context.mounts[mountpoint]!, onChange, mountpoint);
    }
  };

  const stopWatch = async () => {
    if (!context.watching) {
      return;
    }
    for (const mountpoint in context.unwatch) {
      await context.unwatch[mountpoint]!();
    }
    context.unwatch = {};
    context.watching = false;
  };

  type BatchItem = {
    driver: Driver;
    base: string;
    items: {
      key: string;
      relativeKey: string;
      value?: StorageValue;
      options?: TransactionOptions;
    }[];
  };

  const runBatch = (
    items: (string | { key: string; value?: StorageValue; options?: TransactionOptions })[],
    commonOptions: undefined | TransactionOptions,
    cb: (batch: BatchItem) => Promise<any>,
  ) => {
    const batches = new Map<string /* mount base */, BatchItem>();
    const getBatch = (mount: ReturnType<typeof getMount>) => {
      let batch = batches.get(mount.base);
      if (!batch) {
        batch = {
          driver: mount.driver,
          base: mount.base,
          items: [],
        };
        batches.set(mount.base, batch);
      }
      return batch;
    };

    for (const item of items) {
      const isStringItem = typeof item === "string";
      const key = normalizeItemKey(isStringItem ? item : item.key);
      const value = isStringItem ? undefined : item.value;
      const options =
        isStringItem || !item.options ? commonOptions : { ...commonOptions, ...item.options };
      const mount = getMount(key);
      getBatch(mount).items.push({
        key,
        value,
        relativeKey: mount.relativeKey,
        options,
      });
    }

    return Promise.all([...batches.values()].map((batch) => cb(batch))).then((r) => r.flat());
  };

  const storage: Storage = {
    // Item
    async hasItem(key: string, opts = {}) {
      key = normalizeItemKey(key);
      const { relativeKey, driver } = getMount(key);
      return asyncCall(driver.hasItem, relativeKey, opts);
    },
    getItem: async (key: string, opts: TransactionOptions = {}) => {
      key = normalizeItemKey(key);
      const { relativeKey, driver } = getMount(key);
      return getTypedItem(driver, relativeKey, opts);
    },
    async getItems(
      items: (string | { key: string; options?: GetItemOptions })[],
      commonOptions: GetItemOptions = {},
    ) {
      return runBatch(items, commonOptions, async (batch) => {
        if (!batch.driver.getItems) {
          return Promise.all(
            batch.items.map(async (item) => ({
              key: item.key,
              value: await getTypedItem(batch.driver, item.relativeKey, item.options),
            })),
          );
        }

        // `bytes`, `blob` and `stream` read the driver's raw value, which has no batch
        // equivalent, so they are resolved one by one alongside the batch call.
        const rawItems = batch.items.filter((item) => isRawType(item.options?.type));
        const plainItems =
          rawItems.length === 0
            ? batch.items
            : batch.items.filter((item) => !isRawType(item.options?.type));

        const [plain, raw] = await Promise.all([
          plainItems.length === 0
            ? []
            : asyncCall(
                batch.driver.getItems,
                plainItems.map((item) => ({
                  key: item.relativeKey,
                  options: item.options,
                })),
                commonOptions,
              ).then((r) => {
                // Drivers are expected to return one entry per requested key, in order. Only
                // fall back to a key lookup (and then to `commonOptions`) when they do not,
                // otherwise a driver echoing back a normalized key would drop the type.
                const types =
                  r.length === plainItems.length
                    ? undefined
                    : new Map(plainItems.map((item) => [item.relativeKey, item.options?.type]));
                return Promise.all(
                  r.map(async (item, index) => ({
                    key: joinKeys(batch.base, item.key),
                    value: await toValueType(
                      item.value,
                      types
                        ? types.has(item.key)
                          ? types.get(item.key)
                          : commonOptions.type
                        : plainItems[index]!.options?.type,
                    ),
                  })),
                );
              }),
          Promise.all(
            rawItems.map(async (item) => ({
              key: item.key,
              value: await getTypedItem(batch.driver, item.relativeKey, item.options),
            })),
          ),
        ]);

        if (rawItems.length === 0 || plain.length !== plainItems.length) {
          return [...plain, ...raw];
        }

        // Raw values are resolved outside of the batch call, restore the input order.
        let plainIndex = 0;
        let rawIndex = 0;
        return batch.items.map((item) =>
          isRawType(item.options?.type) ? raw[rawIndex++]! : plain[plainIndex++]!,
        );
      });
    },
    async getItemRaw(key, opts = {}) {
      key = normalizeItemKey(key);
      const { relativeKey, driver } = getMount(key);
      if (driver.getItemRaw) {
        return asyncCall(driver.getItemRaw, relativeKey, opts);
      }
      return asyncCall(driver.getItem, relativeKey, opts).then((value) => deserializeRaw(value));
    },
    async setItem(key: string, value: T, opts = {}) {
      if (value === undefined) {
        return storage.removeItem(key);
      }
      key = normalizeItemKey(key);
      const { relativeKey, driver } = getMount(key);
      if (!driver.setItem) {
        return; // Readonly
      }
      await asyncCall(driver.setItem, relativeKey, stringify(value), opts);
      if (!driver.watch) {
        onChange("update", key);
      }
    },
    async setItems(items, commonOptions) {
      await runBatch(items, commonOptions, async (batch) => {
        if (batch.driver.setItems) {
          return asyncCall(
            batch.driver.setItems,
            batch.items.map((item) => ({
              key: item.relativeKey,
              value: stringify(item.value),
              options: item.options,
            })),
            commonOptions,
          );
        }
        if (!batch.driver.setItem) {
          return;
        }
        await Promise.all(
          batch.items.map((item) => {
            return asyncCall(
              batch.driver.setItem!,
              item.relativeKey,
              stringify(item.value),
              item.options,
            );
          }),
        );
      });
    },
    async setItemRaw(key, value, opts = {}) {
      if (value === undefined) {
        return storage.removeItem(key, opts);
      }
      key = normalizeItemKey(key);
      const { relativeKey, driver } = getMount(key);
      if (driver.setItemRaw) {
        await asyncCall(driver.setItemRaw, relativeKey, value, opts);
      } else if (driver.setItem) {
        await asyncCall(driver.setItem, relativeKey, serializeRaw(value), opts);
      } else {
        return; // Readonly
      }
      if (!driver.watch) {
        onChange("update", key);
      }
    },
    async removeItem(
      key: string,
      opts: (TransactionOptions & { removeMeta?: boolean }) | boolean /* legacy: removeMeta */ = {},
    ) {
      // TODO: Remove in next major version
      if (typeof opts === "boolean") {
        opts = { removeMeta: opts };
      }
      key = normalizeItemKey(key);
      const { relativeKey, driver } = getMount(key);
      if (!driver.removeItem) {
        return; // Readonly
      }
      await asyncCall(driver.removeItem, relativeKey, opts);
      if (opts.removeMeta || opts.removeMata /* #281 */) {
        await asyncCall(driver.removeItem, relativeKey + "$", opts);
      }
      if (!driver.watch) {
        onChange("remove", key);
      }
    },
    // Meta
    async getMeta(key, opts = {}) {
      // TODO: Remove in next major version
      if (typeof opts === "boolean") {
        opts = { nativeOnly: opts };
      }
      key = normalizeItemKey(key);
      const { relativeKey, driver } = getMount(key);
      const meta = Object.create(null);
      if (driver.getMeta) {
        Object.assign(meta, await asyncCall(driver.getMeta, relativeKey, opts));
      }
      if (!opts.nativeOnly) {
        const value = await asyncCall(driver.getItem, relativeKey + "$", opts).then((value_) =>
          destr<any>(value_),
        );
        if (value && typeof value === "object") {
          // TODO: Support date by destr?
          if (typeof value.atime === "string") {
            value.atime = new Date(value.atime);
          }
          if (typeof value.mtime === "string") {
            value.mtime = new Date(value.mtime);
          }
          Object.assign(meta, value);
        }
      }
      return meta;
    },
    async setMeta(key: string, value: any, opts = {}) {
      return this.setItem(normalizeItemKey(key) + "$", value, opts);
    },
    async removeMeta(key: string, opts = {}) {
      return this.removeItem(normalizeItemKey(key) + "$", opts);
    },
    // Keys
    async getKeys(base, opts = {}) {
      base = normalizeBase(base);
      const mounts = getQueryMounts(base, true);
      let maskedMounts: string[] =
        base && context.mounts[base]
          ? context.mountpoints.filter(
              (mountpoint) => mountpoint.length > base.length && mountpoint.startsWith(base),
            )
          : [];
      const allKeys: string[] = [];
      const shouldFilterByDepth =
        opts.maxDepth !== undefined && mounts.some((mount) => !mount.driver.flags?.maxDepth);
      for (const mount of mounts) {
        const rawKeys = await asyncCall(mount.driver.getKeys, mount.relativeBase, opts);
        const mountpoint = mount.mountpoint;
        for (const key of rawKeys) {
          const relativeKey = normalizeKey(key);
          if (!relativeKey) {
            continue;
          }
          const fullKey = mountpoint + relativeKey;
          if (maskedMounts.length > 0 && isMaskedKey(fullKey, maskedMounts)) {
            continue;
          }
          if (
            (shouldFilterByDepth && !filterKeyByDepth(fullKey, opts.maxDepth)) ||
            !filterKeyByBase(fullKey, base)
          ) {
            continue;
          }
          allKeys.push(fullKey);
        }

        // When /mnt/foo is processed, any key in /mnt with /mnt/foo prefix should be masked
        // Using filter to improve performance. /mnt mask already covers /mnt/foo
        maskedMounts = [mountpoint, ...maskedMounts.filter((p) => !p.startsWith(mountpoint))];
      }
      return allKeys;
    },
    // Utils
    async clear(base, opts = {}) {
      base = normalizeBase(base);
      if (!base) {
        await Promise.all(getMounts(base, false).map((mount) => clearMount(mount.driver, opts)));
        return;
      }
      if (context.mounts[base]) {
        await clearMount(context.mounts[base]!, opts);
        return;
      }
      // No exact mount: clear the prefix within every matching parent/child mount.
      await Promise.all(
        getMounts(base, true).map((mount) => clearPrefix(mount.driver, mount.relativeBase, opts)),
      );
    },
    async dispose() {
      await Promise.all(Object.values(context.mounts).map((driver) => dispose(driver)));
    },
    async watch(callback) {
      await startWatch();
      context.watchListeners.push(callback);
      return async () => {
        context.watchListeners = context.watchListeners.filter((listener) => listener !== callback);
        if (context.watchListeners.length === 0) {
          await stopWatch();
        }
      };
    },
    async unwatch() {
      context.watchListeners = [];
      await stopWatch();
    },
    // Mount
    mount(base, driver) {
      base = normalizeBase(base);
      if (base && context.mounts[base]) {
        throw new Error(`already mounted at ${base}`);
      }
      if (base) {
        context.mountpoints.push(base);
        context.mountpoints.sort((a, b) => b.length - a.length);
      }
      context.mounts[base] = driver;
      if (context.watching) {
        Promise.resolve(watch(driver, onChange, base))
          .then((unwatcher) => {
            context.unwatch[base] = unwatcher;
          })
          .catch(console.error);
      }
      return storage;
    },
    async unmount(base: string, _dispose = true) {
      base = normalizeBaseKey(base);
      if (!base /* root */ || !context.mounts[base]) {
        return;
      }
      if (context.watching && base in context.unwatch) {
        context.unwatch[base]?.();
        delete context.unwatch[base];
      }
      if (_dispose) {
        await dispose(context.mounts[base]!);
      }
      context.mountpoints = context.mountpoints.filter((key) => key !== base);
      delete context.mounts[base];
    },
    getMount(key = "") {
      key = normalizeKey(key) + ":";
      const m = getMount(key);
      return {
        driver: m.driver,
        base: m.base,
      };
    },
    getMounts(base = "", opts = {}) {
      base = normalizeKey(base);
      const mounts = getMounts(base, opts.parents);
      return mounts.map((m) => ({
        driver: m.driver,
        base: m.mountpoint,
      }));
    },
    // Aliases
    keys: (base, opts = {}) => storage.getKeys(base, opts),
    get: (key: string, opts: TransactionOptions = {}) => storage.getItem(key, opts),
    set: (key: string, value: T, opts = {}) => storage.setItem(key, value, opts),
    has: (key: string, opts = {}) => storage.hasItem(key, opts),
    del: (key: string, opts = {}) => storage.removeItem(key, opts),
    remove: (key: string, opts = {}) => storage.removeItem(key, opts),
  };

  return storage as unknown as Storage<T>;
}

export type Snapshot<T = string> = Record<string, T>;

export async function snapshot(storage: Storage, base: string): Promise<Snapshot<string>> {
  base = normalizeBaseKey(base);
  const keys = await storage.getKeys(base);
  const snapshot: any = {};
  await Promise.all(
    keys.map(async (key) => {
      snapshot[key.slice(base.length)] = await storage.getItem(key);
    }),
  );
  return snapshot;
}

export async function restoreSnapshot(
  driver: Storage,
  snapshot: Snapshot<StorageValue>,
  base = "",
): Promise<void> {
  base = normalizeBaseKey(base);
  await Promise.all(Object.entries(snapshot).map((e) => driver.setItem(base + e[0], e[1])));
}

function watch(driver: Driver, onChange: WatchCallback, base: string) {
  return driver.watch ? driver.watch((event, key) => onChange(event, base + key)) : () => {};
}

async function dispose(driver: Driver) {
  if (typeof driver.dispose === "function") {
    await asyncCall(driver.dispose);
  }
}
