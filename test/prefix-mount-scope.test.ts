import { describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createStorage, normalizeKey, prefixStorage } from "../src/index.ts";
import memory from "../src/drivers/memory.ts";
import fs from "../src/drivers/fs.ts";

function noClearDriver(data: Map<string, string>) {
  return {
    name: "no-clear",
    hasItem: (key: string) => data.has(key),
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
    getKeys: () => [...data.keys()],
  };
}

describe("prefix and mount scopes", () => {
  it("keeps nested mount keys out of the parent listing and clear", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "unstorage-scope-"));
    const mem = memory();
    const disk = fs({ base: root });
    const storage = createStorage().mount("cache", mem).mount("cache:v2", disk);
    const cache = prefixStorage(storage, "cache");
    const v2 = prefixStorage(storage, "cache:v2");

    await cache.setItem("order:1", "memory");
    await v2.setItem("order:1", "disk");

    expect(await cache.getKeys()).toEqual(["order:1"]);
    expect(await v2.getKeys()).toEqual(["order:1"]);
    expect(await storage.getKeys("cache")).toEqual(["cache:order:1"]);
    expect(await storage.getKeys("cache:v2")).toEqual(["cache:v2:order:1"]);

    await cache.clear();
    expect(await mem.getKeys("")).toEqual([]);
    expect((await disk.getKeys("")).map((key) => normalizeKey(key))).toEqual(["order:1"]);
  });

  it("keeps colon-adjacent mount points separate", async () => {
    const a = memory();
    const v2 = memory();
    const v20 = memory();
    const storage = createStorage().mount("cache", a).mount("cache:v2", v2).mount("cache:v20", v20);
    const cache = prefixStorage(storage, "cache");
    const cacheV2 = prefixStorage(storage, "cache:v2");
    const cacheV20 = prefixStorage(storage, "cache:v20");

    await cache.setItem("order:1", "a");
    await cacheV2.setItem("order:1", "v2");
    await cacheV20.setItem("order:1", "v20");
    // A key that starts with a nested mount base is owned by that mount.
    await cache.setItem("v2:order:1", "routed");

    expect(await cache.getKeys()).toEqual(["order:1"]);
    expect(await cacheV2.getKeys()).toEqual(["order:1"]);
    expect(await cacheV20.getKeys()).toEqual(["order:1"]);
    expect(await storage.getKeys("cache")).toEqual(["cache:order:1"]);

    await cache.clear();
    expect(await a.getKeys("")).toEqual([]);
    expect(await v2.getKeys("")).toEqual(["order:1"]);
    expect(await v20.getKeys("")).toEqual(["order:1"]);
  });

  it("clears only the keys under the wrapper prefix", async () => {
    const data = new Map<string, string>([
      ["cache:a", "1"],
      ["cache:v2:b", "2"],
      ["cache2:c", "3"],
      ["other:d", "4"],
    ]);
    const storage = createStorage({ driver: noClearDriver(data) });
    const cache = prefixStorage(storage, "cache");

    await cache.clear();
    expect([...data.keys()].sort()).toEqual(["cache2:c", "other:d"]);
  });

  it("clearing an exact mount does not touch nested mounts without clear", async () => {
    const parentData = new Map<string, string>();
    const nestedData = new Map<string, string>([
      ["a", "1"],
      ["b:c", "2"],
    ]);
    const storage = createStorage()
      .mount("cache", noClearDriver(parentData))
      .mount("cache:v2", noClearDriver(nestedData));
    const cache = prefixStorage(storage, "cache");

    await cache.setItem("a", "x");
    await cache.setItem("v2:a", "y");
    await cache.clear();

    expect([...parentData.keys()]).toEqual([]);
    expect([...nestedData.keys()].sort()).toEqual(["a", "b:c"]);
  });

  it("lands the same relative keys in memory and disk across 2000 keys", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "unstorage-matrix-"));
    const mem = memory();
    const disk = fs({ base: root });
    const storage = createStorage().mount("cache", mem).mount("cache:v2", disk);
    const cache = prefixStorage(storage, "cache");
    const v2 = prefixStorage(storage, "cache:v2");

    const segments = ["a", "b", "v2", "v2:b", "a:b", "a:b:c", "x:", ":y"];
    const keys: string[] = [];
    for (let i = 0; i < 2000; i++) {
      keys.push(`${segments[i % segments.length]}:${Math.floor(i / segments.length)}`);
    }

    const memoryKeys = new Set<string>();
    const diskKeys = new Set<string>();
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      const normalized = normalizeKey(key);
      await cache.setItem(key, `memory-${i}`);
      await v2.setItem(key, `disk-${i}`);

      const cacheFull = normalizeKey(`cache:${key}`);
      const cacheMount = storage.getMount(cacheFull).base;
      if (cacheMount === "cache:") {
        memoryKeys.add(normalized);
        diskKeys.add(normalized);
      } else {
        // The nested mount owns the key; the cache write lands there with its prefix removed.
        diskKeys.add(normalizeKey(cacheFull.slice("cache:v2:".length)));
      }
      diskKeys.add(normalized);
    }

    const rawMemoryKeys = new Set(mem.getKeys("").map((key) => normalizeKey(key)));
    const rawDiskKeys = new Set((await disk.getKeys("")).map((key) => normalizeKey(key)));
    expect(rawMemoryKeys).toEqual(memoryKeys);
    expect(rawDiskKeys).toEqual(diskKeys);

    expect(new Set((await cache.getKeys()).map((key) => normalizeKey(key)))).toEqual(memoryKeys);
    expect(
      new Set(
        (await storage.getKeys("cache")).map((key) => normalizeKey(key.slice("cache:".length))),
      ),
    ).toEqual(memoryKeys);
    expect(new Set((await v2.getKeys()).map((key) => normalizeKey(key)))).toEqual(diskKeys);

    for (const key of keys) {
      expect(storage.getMount(`cache:${key}`).base).toBe(
        normalizeKey(key).startsWith("v2:") ? "cache:v2:" : "cache:",
      );
      expect(storage.getMount(`cache:v2:${key}`).base).toBe("cache:v2:");
    }

    await cache.clear();
    expect(new Set(mem.getKeys(""))).toEqual(new Set());
    expect(new Set((await disk.getKeys("")).map((key) => normalizeKey(key)))).toEqual(diskKeys);
  }, 60_000);
});
