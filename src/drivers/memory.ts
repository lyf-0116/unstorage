import { type DriverFactory } from "./utils/index.ts";
import { normalizeTTLExpiresAt } from "./utils/ttl.ts";

const DRIVER_NAME = "memory";

const driver: DriverFactory<void, Map<string, any>> = () => {
  const data = new Map<string, any>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const expiresAt = new Map<string, number>();

  const expireIfNeeded = (key: string, now: number = Date.now()): boolean => {
    const deadline = expiresAt.get(key);
    if (deadline === undefined || deadline > now) {
      return false;
    }
    _clearTimer(timers, key);
    data.delete(key);
    expiresAt.delete(key);
    return true;
  };

  return {
    name: DRIVER_NAME,
    getInstance: () => data,
    hasItem(key) {
      return !expireIfNeeded(key) && data.has(key);
    },
    getItem(key) {
      if (expireIfNeeded(key)) {
        return null;
      }
      return data.get(key) ?? null;
    },
    getItemRaw(key) {
      if (expireIfNeeded(key)) {
        return null;
      }
      return data.get(key) ?? null;
    },
    setItem(key, value, opts) {
      _clearTimer(timers, key);
      data.set(key, value);
      const deadline = normalizeTTLExpiresAt(opts?.ttl);
      if (deadline === undefined) {
        expiresAt.delete(key);
      } else {
        expiresAt.set(key, deadline);
      }
      _scheduleExpiry(data, timers, expiresAt, key, opts?.ttl);
    },
    setItemRaw(key, value, opts) {
      _clearTimer(timers, key);
      data.set(key, value);
      const deadline = normalizeTTLExpiresAt(opts?.ttl);
      if (deadline === undefined) {
        expiresAt.delete(key);
      } else {
        expiresAt.set(key, deadline);
      }
      _scheduleExpiry(data, timers, expiresAt, key, opts?.ttl);
    },
    removeItem(key) {
      _clearTimer(timers, key);
      data.delete(key);
      expiresAt.delete(key);
    },
    getKeys() {
      return [...data.keys()].filter((key) => !expireIfNeeded(key));
    },
    clear() {
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
      expiresAt.clear();
      data.clear();
    },
    dispose() {
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
      expiresAt.clear();
      data.clear();
    },
  };
};

export default driver;

// --- Internal helpers ---

const MAX_TIMER_DELAY = 2 ** 31 - 1;

function _clearTimer(timers: Map<string, ReturnType<typeof setTimeout>>, key: string) {
  const existing = timers.get(key);
  if (existing !== undefined) {
    clearTimeout(existing);
    timers.delete(key);
  }
}

function _scheduleExpiry(
  data: Map<string, any>,
  timers: Map<string, ReturnType<typeof setTimeout>>,
  expiresAt: Map<string, number>,
  key: string,
  ttl?: number,
) {
  if (!ttl || !Number.isFinite(ttl)) {
    return;
  }
  // Delays above MAX_TIMER_DELAY overflow to 1ms, so long TTLs are split into chunks
  let remaining = ttl * 1000;
  const schedule = () => {
    const delay = Math.min(remaining, MAX_TIMER_DELAY);
    remaining -= delay;
    const timer = setTimeout(() => {
      if (remaining > 0) {
        schedule();
        return;
      }
      data.delete(key);
      timers.delete(key);
      expiresAt.delete(key);
    }, delay);
    if (timer && typeof timer === "object" && "unref" in timer) {
      timer.unref();
    }
    timers.set(key, timer);
  };
  schedule();
}
