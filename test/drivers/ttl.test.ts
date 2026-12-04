import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, readFile as readFileNode } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import { createStorage } from "../../src/storage.ts";
import memoryDriver from "../../src/drivers/memory.ts";
import fsDriver from "../../src/drivers/fs.ts";
import fsLiteDriver from "../../src/drivers/fs-lite.ts";
import localstorageDriver from "../../src/drivers/localstorage.ts";

const TTL_INDEX_KEY = "__unstorage_ttl_index__";
const FS_TTL_INDEX_FILE = ".unstorage-ttl.json";
const FIXED_NOW = Date.parse("2026-01-01T00:00:00.000Z");

afterEach(() => {
  vi.useRealTimers();
});

function freezeTime(): void {
  vi.useFakeTimers();
  vi.setSystemTime(FIXED_NOW);
}

async function advancePastTTL(ttlSeconds: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ttlSeconds * 1000 + 1);
}

describe("TTL expiry across storage drivers", () => {
  it("memory uses the deadline on read and key listing", async () => {
    freezeTime();
    const driver = memoryDriver();
    const storage = createStorage({ driver });

    await storage.setItem("config", { enabled: true }, { ttl: 60 });
    expect(await storage.getItem("config")).toEqual({ enabled: true });

    await advancePastTTL(60);
    expect(await storage.getItem("config")).toBeNull();
    expect(await storage.hasItem("config")).toBe(false);
    expect(await storage.getKeys()).toEqual([]);

    await driver.dispose?.();
  });

  it("keeps getItems type positions aligned when some entries expire", async () => {
    freezeTime();
    const driver = memoryDriver();
    const storage = createStorage({ driver });

    await storage.setItem("expired-text", "old", { ttl: 1 });
    await storage.setItem("valid-json", { count: 3 }, { ttl: 60 });
    await storage.setItem("expired-text-2", "old", { ttl: 1 });
    await advancePastTTL(1);

    const results = await storage.getItems([
      { key: "expired-text", options: { type: "text" } },
      { key: "valid-json", options: { type: "json" } },
      { key: "expired-text-2", options: { type: "text" } },
    ]);

    expect(results).toEqual([
      { key: "expired-text", value: null },
      { key: "valid-json", value: { count: 3 } },
      { key: "expired-text-2", value: null },
    ]);

    await driver.dispose?.();
  });

  it("keeps TTL deadlines separate from custom metadata", async () => {
    freezeTime();
    const driver = memoryDriver();
    const storage = createStorage({ driver });

    await storage.setItem("report", "value", { ttl: 1 });
    await storage.setMeta("report", { author: "Ada", note: "updated" });

    expect(await storage.getMeta("report")).toMatchObject({
      author: "Ada",
      note: "updated",
    });
    expect(await storage.getItem("report")).toBe("value");

    await advancePastTTL(1);
    expect(await storage.getItem("report")).toBeNull();
    expect(await storage.getMeta("report")).toMatchObject({ note: "updated" });

    await driver.dispose?.();
  });
});

for (const [driverName, createDriver] of [
  ["fs", fsDriver],
  ["fs-lite", fsLiteDriver],
] as const) {
  describe(`TTL persistence for ${driverName}`, () => {
    const directories: string[] = [];

    afterEach(async () => {
      await Promise.all(
        directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
      );
    });

    const createHarness = async () => {
      const directory = await mkdtemp(join(tmpdir(), `unstorage-ttl-${driverName}-`));
      directories.push(directory);
      const driver = createDriver({ base: directory });
      const storage = createStorage({ driver });
      return { directory, driver, storage };
    };

    it("stores deadlines outside the value and expires through every read path", async () => {
      freezeTime();
      const { directory, storage } = await createHarness();

      await storage.setItem("expired:text", "old", { ttl: 1 });
      await storage.setItem("kept:json", { ok: true }, { ttl: 60 });
      await storage.setItemRaw("expired:raw", new Uint8Array([9, 8, 7]), { ttl: 1 });
      await storage.setItem("plain", "keep");

      const index = JSON.parse(await readFileNode(join(directory, FS_TTL_INDEX_FILE), "utf8"));
      expect(index["expired:text"]).toBe(FIXED_NOW + 1000);
      expect(index["kept:json"]).toBe(FIXED_NOW + 60_000);
      expect(index["expired:raw"]).toBe(FIXED_NOW + 1000);
      expect(index.plain).toBeUndefined();

      await advancePastTTL(1);

      expect(await storage.getItem("expired:text")).toBeNull();
      expect(await storage.getItemRaw("expired:raw")).toBeNull();
      expect(await storage.hasItem("expired:text")).toBe(false);
      expect(await storage.getItem("kept:json")).toEqual({ ok: true });
      expect(await storage.getItem("plain")).toBe("keep");

      const keys = await storage.getKeys();
      expect(keys.sort()).toEqual(["kept:json", "plain"]);
      expect(keys).not.toContain(FS_TTL_INDEX_FILE);
      expect(keys).not.toContain(TTL_INDEX_KEY);

      await expect(readFileNode(join(directory, "expired", "text"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(readFileNode(join(directory, "expired", "raw"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    });

    it("preserves getItems order and per-item types around expired keys", async () => {
      freezeTime();
      const { storage } = await createHarness();

      await storage.setItem("a", "A", { ttl: 1 });
      await storage.setItem("b", { position: 2 }, { ttl: 60 });
      await storage.setItem("c", "C", { ttl: 1 });
      await advancePastTTL(1);

      const results = await storage.getItems([
        { key: "a", options: { type: "text" } },
        { key: "b", options: { type: "json" } },
        { key: "c", options: { type: "text" } },
      ]);

      expect(results).toEqual([
        { key: "a", value: null },
        { key: "b", value: { position: 2 } },
        { key: "c", value: null },
      ]);
    });

    it("loads persisted deadlines after creating a new driver instance", async () => {
      freezeTime();
      const { directory } = await createHarness();
      const firstDriver = createDriver({ base: directory });
      const firstStorage = createStorage({ driver: firstDriver });

      await firstStorage.setItem("config", "new-value", { ttl: 60 });
      await firstDriver.dispose?.();

      const secondDriver = createDriver({ base: directory });
      const secondStorage = createStorage({ driver: secondDriver });
      expect(await secondStorage.getItem("config")).toBe("new-value");

      await advancePastTTL(60);
      expect(await secondStorage.getItem("config")).toBeNull();
      await secondDriver.dispose?.();
    });

    it("keeps TTL index separate from key$ custom metadata", async () => {
      freezeTime();
      const { directory, storage } = await createHarness();

      await storage.setItem("report", "value", { ttl: 1 });
      await storage.setMeta("report", { author: "Ada", note: "updated" });

      const index = JSON.parse(await readFileNode(join(directory, FS_TTL_INDEX_FILE), "utf8"));
      expect(index.report).toBe(FIXED_NOW + 1000);
      expect(index["report$"]).toBeUndefined();
      expect(await storage.getMeta("report")).toMatchObject({
        author: "Ada",
        note: "updated",
      });

      await advancePastTTL(1);
      expect(await storage.getItem("report")).toBeNull();
      expect(await storage.getMeta("report")).toMatchObject({ note: "updated" });
    });
  });
}

describe("TTL persistence for localstorage", () => {
  it("stores deadlines in a filtered index and expires browser values", async () => {
    freezeTime();
    const dom = new JSDOM("", { url: "http://localhost" });
    const window = dom.window as unknown as typeof globalThis.window;
    const driver = localstorageDriver({ window, base: "ttl-test" });
    const storage = createStorage({ driver });

    await storage.setItem("expired", "old", { ttl: 1 });
    await storage.setItem("kept", "new", { ttl: 60 });

    const rawStorage = dom.window.localStorage;
    const indexKey = `ttl-test:${TTL_INDEX_KEY}`;
    expect(rawStorage.getItem(indexKey)).toContain('"expired"');
    expect(rawStorage.getItem("ttl-test:expired")).toBe("old");

    await advancePastTTL(1);

    expect(await storage.getItem("expired")).toBeNull();
    expect(await storage.hasItem("expired")).toBe(false);
    expect(await storage.getItem("kept")).toBe("new");
    expect(await storage.getKeys()).toEqual(["kept"]);
    expect(rawStorage.getItem("ttl-test:expired")).toBeNull();

    const secondDriver = localstorageDriver({ window, base: "ttl-test" });
    const secondStorage = createStorage({ driver: secondDriver });
    await secondStorage.setItem("restarted", "value", { ttl: 1 });
    await advancePastTTL(1);
    expect(await secondStorage.getItem("restarted")).toBeNull();

    dom.window.close();
  });

  it("keeps batch type positions aligned for localStorage", async () => {
    freezeTime();
    const dom = new JSDOM("", { url: "http://localhost" });
    const window = dom.window as unknown as typeof globalThis.window;
    const storage = createStorage({
      driver: localstorageDriver({ window, base: "ttl-batch" }),
    });

    await storage.setItem("a", "A", { ttl: 1 });
    await storage.setItem("b", { position: 2 }, { ttl: 60 });
    await storage.setItem("c", "C", { ttl: 1 });
    await advancePastTTL(1);

    const results = await storage.getItems([
      { key: "a", options: { type: "text" } },
      { key: "b", options: { type: "json" } },
      { key: "c", options: { type: "text" } },
    ]);

    expect(results).toEqual([
      { key: "a", value: null },
      { key: "b", value: { position: 2 } },
      { key: "c", value: null },
    ]);

    dom.window.close();
  });

  it("keeps TTL deadlines separate from localStorage metadata", async () => {
    freezeTime();
    const dom = new JSDOM("", { url: "http://localhost" });
    const window = dom.window as unknown as typeof globalThis.window;
    const storage = createStorage({
      driver: localstorageDriver({ window, base: "ttl-meta" }),
    });

    await storage.setItem("report", "value", { ttl: 1 });
    await storage.setMeta("report", { author: "Ada" });

    const index = JSON.parse(dom.window.localStorage.getItem(`ttl-meta:${TTL_INDEX_KEY}`) ?? "{}");
    expect(index.report).toBe(FIXED_NOW + 1000);
    expect(index["report$"]).toBeUndefined();
    expect(await storage.getMeta("report")).toMatchObject({ author: "Ada" });

    await advancePastTTL(1);
    expect(await storage.getItem("report")).toBeNull();
    expect(await storage.getMeta("report")).toMatchObject({ author: "Ada" });

    dom.window.close();
  });
});
