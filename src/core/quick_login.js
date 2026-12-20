/**
 * Roblox Quick Login (cross-device login).
 *
 * Generates a one-time code, waits for it to be approved on an already
 * logged-in Roblox app/browser, then redeems it for a .ROBLOSECURITY cookie.
 *
 * Flow:
 *   POST apis.roblox.com/auth-token-service/v1/login/create  -> { code, privateKey }
 *   POST apis.roblox.com/auth-token-service/v1/login/status  -> Created | UserLinked | Validated | Cancelled
 *   POST auth.roblox.com/v2/login { ctype: "AuthToken", cvalue: code, password: privateKey }
 *
 * Every POST needs an x-csrf-token. Roblox hands one out in the response
 * headers of a 403, so each request retries once with the fresh token.
 */

import axios from "axios";
import { AuthError, TransportError } from "../exceptions.js";
import { sleep } from "../utils.js";

const TOKEN_API = "https://apis.roblox.com/auth-token-service/v1/login";
const AUTH_API = "https://auth.roblox.com/v2";
const ENTER_URL = "https://www.roblox.com/crossdevicelogin";

export class QuickLogin {
  constructor(options = {}) {
    this._http =
      options.http ||
      axios.create({
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "User-Agent":
            options.userAgent ||
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) robloxbot/0.4.1",
        },
        validateStatus: () => true,
      });
    this._csrf = new Map();
    this.code = null;
    this.privateKey = null;
    this.expiresAt = null;
    this.imagePath = null;
    this.status = "idle";
    this.cookie = null;
  }

  async _request(method, url, data, extraHeaders = {}) {
    const origin = new URL(url).origin;
    let res;
    for (let attempt = 0; attempt < 3; attempt++) {
      const headers = { ...extraHeaders };
      const token = this._csrf.get(origin);
      if (token) headers["x-csrf-token"] = token;
      res = await this._http.request({ method, url, data, headers });
      if (res.status !== 403) return res;
      const fresh = res.headers?.["x-csrf-token"];
      if (!fresh) return res;
      this._csrf.set(origin, fresh);
    }
    return res;
  }

  async create() {
    const res = await this._request("post", `${TOKEN_API}/create`, {});
    if (res.status >= 400) {
      throw new TransportError(
        `Quick login create failed: HTTP ${res.status} ${describe(res)}`
      );
    }
    const { code, privateKey, expirationTime, status, imagePath } = res.data || {};
    if (!code || !privateKey) {
      throw new TransportError("Quick login create returned no code/privateKey.");
    }
    this.code = code;
    this.privateKey = privateKey;
    this.status = status || "Created";
    this.expiresAt = expirationTime
      ? new Date(expirationTime).getTime()
      : Date.now() + 5 * 60_000;
    this.imagePath = imagePath || null;
    return {
      code,
      status: this.status,
      expiresAt: this.expiresAt,
      enterUrl: ENTER_URL,
    };
  }

  async poll() {
    if (!this.code || !this.privateKey) {
      throw new Error("QuickLogin.create() must be called first.");
    }
    const res = await this._request("post", `${TOKEN_API}/status`, {
      code: this.code,
      privateKey: this.privateKey,
    });
    // shortcut: any 400 treated as cancelled; Roblox returns 400/"CodeInvalid" for expired codes
    if (res.status === 400) {
      this.status = "Cancelled";
      return { status: this.status, reason: "CodeInvalid" };
    }
    if (res.status >= 400) {
      throw new TransportError(`Quick login status failed: HTTP ${res.status}`);
    }
    this.status = res.data?.status || this.status;
    return { ...res.data, status: this.status };
  }

  async waitForLogin({ interval = 3000, timeout = 5 * 60_000, onStatus } = {}) {
    if (!this.code) await this.create();
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const state = await this.poll();
      if (onStatus) onStatus(state);
      if (state.status === "Validated") return this.redeem();
      if (state.status === "Cancelled") {
        throw new AuthError("Quick login cancelled or the code expired.");
      }
      await sleep(interval);
    }
    throw new AuthError("Quick login timed out waiting for approval.");
  }

  async redeem() {
    if (!this.code) {
      throw new Error("QuickLogin.create() must be called first.");
    }
    const res = await this._request("post", `${AUTH_API}/login`, {
      ctype: "AuthToken",
      cvalue: this.code,
      password: this.privateKey,
    });
    if (res.status >= 400) {
      if (res.headers?.["rblx-challenge-id"]) {
        throw new AuthError(
          `Roblox requires ${res.headers["rblx-challenge-type"] || "additional verification"} for this login. Use the .ROBLOSECURITY escape hatch instead.`
        );
      }
      throw new AuthError(`Quick login redeem failed: HTTP ${res.status}`);
    }
    const cookie = extractCookie(res.headers?.["set-cookie"]);
    if (!cookie) {
      throw new AuthError("Quick login redeem returned no .ROBLOSECURITY cookie.");
    }
    this.cookie = cookie;
    this.status = "LoggedIn";
    return { cookie, code: this.code };
  }

  async login({ interval, timeout, onCode, onStatus } = {}) {
    const created = await this.create();
    if (onCode) onCode(created);
    return this.waitForLogin({ interval, timeout, onStatus });
  }

  async logout(cookie = this.cookie) {
    if (!cookie) throw new AuthError("No cookie to log out.");
    const res = await this._request(
      "post",
      `${AUTH_API}/logout`,
      {},
      { Cookie: `.ROBLOSECURITY=${cookie}` }
    );
    if (res.status >= 400) {
      throw new TransportError(`Logout failed: HTTP ${res.status}`);
    }
    if (cookie === this.cookie) {
      this.cookie = null;
      this.status = "LoggedOut";
    }
    return { loggedOut: true };
  }
}

function extractCookie(setCookie) {
  const list = Array.isArray(setCookie)
    ? setCookie
    : setCookie
      ? [setCookie]
      : [];
  const hit = list.find((c) => String(c).startsWith(".ROBLOSECURITY="));
  return hit ? String(hit).split(";")[0].slice(".ROBLOSECURITY=".length) : null;
}

function describe(res) {
  if (typeof res.data === "string") return res.data;
  if (res.data) return JSON.stringify(res.data);
  return "";
}

export default QuickLogin;
