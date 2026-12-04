---
icon: bi:memory
---

# Memory

> Keep values in the current JavaScript process.

The memory driver uses a `Map` and is the default for `createStorage()`. Data is not shared between processes and is lost when the process exits or the storage is disposed.

```ts
import { createStorage } from "unstorage";

const storage = createStorage();
```

You can also create the driver explicitly:

```ts
import { createStorage } from "unstorage";
import memoryDriver from "unstorage/drivers/memory";

const driver = memoryDriver();
const storage = createStorage({ driver });

const map = driver.getInstance?.();
```

## TTL

Pass a TTL in seconds when setting an item:

```ts
await storage.setItem("session:1", { userId: 1 }, { ttl: 60 });
```

The driver schedules proactive removal after the TTL expires and also compares the stored deadline on reads, `hasItem`, and `getKeys`, so an expired entry is never returned when a timer is delayed or lost. Calling `clear()` or `dispose()` cancels pending expiration timers and clears deadlines.

Use this driver for tests, short-lived caches, and local defaults—not for durable or distributed data.
