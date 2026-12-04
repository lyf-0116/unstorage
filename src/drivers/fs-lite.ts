import { existsSync, promises as fsp, type Stats } from "node:fs";
import { resolve, join } from "node:path";
import {
  createError,
  createRequiredError,
  normalizeKey,
  type DriverFactory,
} from "./utils/index.ts";
import { FS_TTL_INDEX_FILE, TTLIndex, normalizeTTLExpiresAt } from "./utils/ttl.ts";
import { readFile, writeFile, readdirRecursive, rmRecursive, unlink } from "./utils/node-fs.ts";
import type { TransactionOptions } from "../types.ts";

export interface FSStorageOptions {
  base?: string;
  ignore?: (path: string) => boolean;
  readOnly?: boolean;
  noClear?: boolean;

  /**
   * Write each item to a temporary file and rename it over the destination, so that concurrent
   * readers never observe a partially written file.
   *
   * Renaming replaces the destination inode. The file mode is preserved, but ownership, ACLs and
   * extended attributes are not, symbolic links are replaced instead of written through, and hard
   * links to the destination stop tracking it. Small writes are also around twice as slow.
   *
   * @default false
   */
  atomic?: boolean;
}

const PATH_TRAVERSE_RE = /\.\.:|\.\.$/;

const DRIVER_NAME = "fs-lite";

const driver: DriverFactory<FSStorageOptions> = (opts = {}) => {
  if (!opts.base) {
    throw createRequiredError(DRIVER_NAME, "base");
  }

  const base = resolve(opts.base);
  const r = (key: string) => {
    if (PATH_TRAVERSE_RE.test(key)) {
      throw createError(
        DRIVER_NAME,
        `Invalid key: ${JSON.stringify(key)}. It should not contain .. segments`,
      );
    }
    const resolved = join(base, key.replace(/:/g, "/"));
    return resolved;
  };

  const ttlIndexPath = join(base, FS_TTL_INDEX_FILE);
  const ttlIndex = new TTLIndex({
    readIndex: async () => (await readFile(ttlIndexPath, "utf8")) as string | null,
    writeIndex: (value) => writeFile(ttlIndexPath, value, "utf8", true),
  });
  const expireTTLKey = async (key: string): Promise<void> => {
    await fsp.unlink(r(key)).catch(() => {});
    await ttlIndex.delete(key).catch(() => {});
  };

  return {
    name: DRIVER_NAME,
    options: { ...opts, base },
    flags: {
      maxDepth: true,
      ttl: true,
    },
    async hasItem(key) {
      await ttlIndex.ensureLoaded();
      if (ttlIndex.isExpired(key)) {
        await expireTTLKey(key);
        return false;
      }
      return existsSync(r(key));
    },
    async getItem(key) {
      await ttlIndex.ensureLoaded();
      if (ttlIndex.isExpired(key)) {
        await expireTTLKey(key);
        return null;
      }
      return readFile(r(key), "utf8");
    },
    async getItemRaw(key) {
      await ttlIndex.ensureLoaded();
      if (ttlIndex.isExpired(key)) {
        await expireTTLKey(key);
        return null;
      }
      return readFile(r(key));
    },
    async getMeta(key) {
      const { atime, mtime, size, birthtime, ctime } = await fsp
        .stat(r(key))
        .catch(() => ({}) as Stats);
      return { atime, mtime, size, birthtime, ctime };
    },
    async setItem(key: string, value: string, options: TransactionOptions = {}) {
      if (opts.readOnly) {
        return;
      }
      const expiresAt = normalizeTTLExpiresAt(options.ttl);
      if (expiresAt !== undefined) {
        await ttlIndex.ensureLoaded();
        await ttlIndex.set(key, expiresAt);
        await writeFile(r(key), value, "utf8", opts.atomic);
        return;
      }
      await writeFile(r(key), value, "utf8", opts.atomic);
      await ttlIndex.ensureLoaded();
      await ttlIndex.delete(key);
    },
    async setItemRaw(key: string, value: any, options: TransactionOptions = {}) {
      if (opts.readOnly) {
        return;
      }
      const expiresAt = normalizeTTLExpiresAt(options.ttl);
      if (expiresAt !== undefined) {
        await ttlIndex.ensureLoaded();
        await ttlIndex.set(key, expiresAt);
        await writeFile(r(key), value, undefined, opts.atomic);
        return;
      }
      await writeFile(r(key), value, undefined, opts.atomic);
      await ttlIndex.ensureLoaded();
      await ttlIndex.delete(key);
    },
    async removeItem(key) {
      if (opts.readOnly) {
        return;
      }
      await unlink(r(key));
      await ttlIndex.ensureLoaded();
      await ttlIndex.delete(key);
    },
    async getKeys(_base, topts) {
      const rawKeys = await readdirRecursive(r("."), opts.ignore, topts?.maxDepth);
      await ttlIndex.ensureLoaded();
      const keys: string[] = [];
      await Promise.all(
        rawKeys.map(async (rawKey) => {
          if (rawKey === FS_TTL_INDEX_FILE) {
            return;
          }
          const key = normalizeKey(rawKey);
          if (ttlIndex.isExpired(key)) {
            await expireTTLKey(key);
            return;
          }
          keys.push(rawKey);
        }),
      );
      return keys;
    },
    async clear() {
      if (opts.readOnly || opts.noClear) {
        return;
      }
      await rmRecursive(r("."));
      ttlIndex.clear();
    },
  };
};

export default driver;
