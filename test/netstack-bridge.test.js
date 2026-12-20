import { describe, it, expect } from "vitest";
import { NetstackBridge } from "../src/core/netstack_bridge.js";

describe("NetstackBridge", () => {
  it("reports a missing binary instead of throwing", async () => {
    const b = new NetstackBridge({ bin: "/nonexistent/rbxplay", cookie: "x" });
    const res = await b.spawnInGame(1818, { seconds: 1 });
    expect(res.error).toMatch(/failed to start/);
  });

  it("requires a cookie", async () => {
    const b = new NetstackBridge({ bin: "/bin/true", cookie: null });
    const res = await b.spawnInGame(1818, { seconds: 1 });
    expect(res.error).toMatch(/no cookie/);
  });
});
