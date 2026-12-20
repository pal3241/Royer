import { describe, it, expect } from "vitest";
import { QuickLogin } from "../src/core/quick_login.js";

function fakeHttp(responses) {
  let i = 0;
  return {
    request: async () => {
      const next = responses[Math.min(i++, responses.length - 1)];
      return typeof next === "function" ? next() : next;
    },
  };
}

const CREATED = {
  status: 200,
  headers: {},
  data: {
    code: "ABCD-1234",
    privateKey: "priv",
    status: "Created",
    expirationTime: new Date(Date.now() + 300000).toISOString(),
  },
};

describe("QuickLogin", () => {
  it("retries create with the CSRF token from a 403", async () => {
    const http = fakeHttp([
      { status: 403, headers: { "x-csrf-token": "tok" }, data: {} },
      CREATED,
    ]);
    const ql = new QuickLogin({ http });
    const created = await ql.create();
    expect(created.code).toBe("ABCD-1234");
    expect(ql.status).toBe("Created");
    expect(ql.expiresAt).toBeGreaterThan(Date.now());
  });

  it("runs create -> poll -> redeem and returns the cookie", async () => {
    const http = fakeHttp([
      { status: 403, headers: { "x-csrf-token": "tok" }, data: {} },
      CREATED,
      { status: 200, headers: {}, data: { status: "Created" } },
      { status: 200, headers: {}, data: { status: "UserLinked" } },
      { status: 200, headers: {}, data: { status: "Validated" } },
      {
        status: 200,
        headers: { "set-cookie": [".ROBLOSECURITY=COOKIE123; path=/; secure"] },
        data: {},
      },
    ]);
    const ql = new QuickLogin({ http });
    let shown = null;
    const result = await ql.login({ interval: 0, onCode: (c) => (shown = c) });
    expect(shown.code).toBe("ABCD-1234");
    expect(shown.enterUrl).toContain("crossdevicelogin");
    expect(result.cookie).toBe("COOKIE123");
    expect(ql.status).toBe("LoggedIn");
  });

  it("treats a 400 status as cancelled", async () => {
    const http = fakeHttp([
      { status: 403, headers: { "x-csrf-token": "tok" }, data: {} },
      CREATED,
      { status: 400, headers: {}, data: "CodeInvalid" },
    ]);
    const ql = new QuickLogin({ http });
    await ql.create();
    await expect(ql.waitForLogin({ interval: 0 })).rejects.toThrow(/cancelled|expired/);
    expect(ql.status).toBe("Cancelled");
  });

  it("throws AuthError when redeem returns no cookie", async () => {
    const http = fakeHttp([
      { status: 403, headers: { "x-csrf-token": "tok" }, data: {} },
      CREATED,
      { status: 200, headers: {}, data: {} },
    ]);
    const ql = new QuickLogin({ http });
    await ql.create();
    await expect(ql.redeem()).rejects.toThrow(/no \.ROBLOSECURITY/);
  });
});
