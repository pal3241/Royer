/**
 * Web transport — real implementation using the Roblox web API.
 *
 * Works today for authenticating and joining games/servers/users.
 * Falls back gracefully when RakNet is unavailable.
 */

import axios from "axios";
import { randomUUID } from "node:crypto";
import { Transport } from "./base.js";
import { AuthError, TransportError, NotImplementedError } from "../exceptions.js";

const BASE_URL = "https://www.roblox.com";
const AUTH_API = "https://auth.roblox.com/v1";
const GAMEJOIN_API = "https://gamejoin.roblox.com/v1";
const GAMES_API = "https://games.roblox.com/v1";
const FRIENDS_API = "https://friends.roblox.com/v1";
const USERS_API = "https://users.roblox.com/v1";
const PRESENCE_API = "https://presence.roblox.com/v1";
const UNIVERSES_API = "https://apis.roblox.com/universes/v1";

// gamejoin only issues a join script when the request claims to come from a
// real client. Without this header every join answers status 12, "Unable to
// join Game 311", even with a valid auth ticket.
const RBX_USER_AGENT = "Roblox/WinInet";

export class WebTransport extends Transport {
  constructor(options = {}) {
    super();
    this.cookie = options.cookie || null;
    this.username = options.username || null;
    this.password = options.password || null;
    this._csrf = new Map(); // origin -> token
    this._client = axios.create({
      baseURL: BASE_URL,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) robloxbot/0.1.0",
      },
      withCredentials: true,
    });
  }

  get connected() {
    return !!this.cookie;
  }

  async connect(options = {}) {
    const cookie = options.cookie || this.cookie;
    const username = options.username || this.username;
    const password = options.password || this.password;

    if (cookie) {
      this.cookie = cookie;
      this._client.defaults.headers.common["Cookie"] = `.ROBLOSECURITY=${cookie}`;
      this._connected = true;
      return { authenticated: true, method: "cookie" };
    }

    if (username && password) {
      return this._login(username, password);
    }

    throw new AuthError(
      "No credentials provided. Set ROBLOSECURITY or ROBLOX_USERNAME/ROBLOX_PASSWORD."
    );
  }

  async _login(username, password) {
    // /api/login was retired. v2/login is the live endpoint, still behind
    // XSRF and usually behind a captcha challenge for new sessions.
    try {
      const res = await this._request({
        method: "post",
        url: "https://auth.roblox.com/v2/login",
        headers: { "Content-Type": "application/json" },
        data: { ctype: "Username", cvalue: username, password },
      });

      if (res.status === 200) {
        const setCookie = res.headers["set-cookie"];
        const match = Array.isArray(setCookie)
          ? setCookie.find((c) => c.startsWith(".ROBLOSECURITY="))
          : null;
        if (!match) {
          throw new AuthError("Login succeeded but no .ROBLOSECURITY cookie was set.");
        }
        this.cookie = match.split(";")[0].split("=")[1];
        this._client.defaults.headers.common[
          "Cookie"
        ] = `.ROBLOSECURITY=${this.cookie}`;
        this._connected = true;
        return { authenticated: true, method: "login" };
      }

      const challenges = res.data?.errors?.[0]?.fieldData || {};
      if (challenges.captchaId || res.status === 403) {
        throw new AuthError(
          "Login needs a captcha or 2FA challenge, which this client cannot solve. " +
            "Use Quick Login (bot.loginWithCode) or paste a .ROBLOSECURITY cookie."
        );
      }
      throw new AuthError(
        `Login failed (HTTP ${res.status}): ${res.data?.errors?.[0]?.message || "unknown error"}`
      );
    } catch (err) {
      if (err instanceof AuthError) throw err;
      throw new TransportError(`Login request failed: ${err.message}`);
    }
  }

  async disconnect() {
    this.cookie = null;
    this._connected = false;
  }

  send(packet) {
    throw new NotImplementedError("WebTransport.send — use joinGame/joinServer instead.");
  }

  on(event, listener) {
    // Web transport is request/response, not event-driven.
    return () => {};
  }

  once(event, listener) {
    return this.on(event, listener);
  }

  off(event, listener) {
    return;
  }

  /**
   * Fetch-compatible helper for MapInject and other consumers.
   * Wraps the authenticated axios instance and returns a Response-like object.
   */
  async fetch(url, init = {}) {
    if (!this._connected) {
      throw new TransportError("Not connected. Call connect() first.");
    }
    const method = (init.method || "GET").toUpperCase();
    try {
      const res = await this._request({
        method,
        url,
        params: init.params || undefined,
        headers: init.headers || undefined,
        data: init.body,
      });
      return {
        ok: res.status >= 200 && res.status < 300,
        status: res.status,
        statusText: res.statusText,
        json: async () => res.data,
        text: async () => typeof res.data === "string" ? res.data : JSON.stringify(res.data),
        headers: res.headers || {},
      };
    } catch (err) {
      return {
        ok: false,
        status: err.response ? err.response.status : 0,
        statusText: err.message,
        json: async () => ({ error: err.message }),
        text: async () => err.message,
        headers: {},
      };
    }
  }

  /**
   * Authenticated request with XSRF handling.
   *
   * Roblox answers the first POST of a session with 403 plus an
   * x-csrf-token header. Cache it per origin and retry once.
   */
  async _request(config) {
    if (!this._connected) {
      throw new TransportError("Not connected. Call connect() first.");
    }

    const origin = config.origin || BASE_URL;
    const send = () =>
      this._client.request({
        validateStatus: () => true,
        ...config,
        headers: {
          Origin: origin,
          Referer: `${origin}/`,
          ...config.headers,
          ...(this._csrf.has(origin)
            ? { "x-csrf-token": this._csrf.get(origin) }
            : {}),
        },
      });

    let res = await send();
    if (res.status === 403 && res.headers["x-csrf-token"]) {
      this._csrf.set(origin, res.headers["x-csrf-token"]);
      res = await send();
    }
    return res;
  }

  /**
   * Get a short-lived authentication ticket. This is the credential the game
   * server accepts, and it is not the same thing as the .ROBLOSECURITY cookie.
   */
  async getAuthenticationTicket() {
    const res = await this._request({
      method: "post",
      url: `${AUTH_API}/authentication-ticket`,
      headers: { "Content-Type": "application/json" },
      data: {},
    });

    const ticket = res.headers["rbx-authentication-ticket"];
    if (!ticket) {
      throw new AuthError(
        `Could not obtain an authentication ticket (HTTP ${res.status}). ` +
          "The cookie is probably expired, or the account needs a challenge."
      );
    }
    return ticket;
  }

  async getUniverseId(placeId) {
    const res = await this._request({
      method: "get",
      url: `${UNIVERSES_API}/places/${Number(placeId)}/universe`,
    });
    const universeId = res.data?.universeId;
    if (!universeId) {
      throw new TransportError(
        `Could not resolve place ${placeId} to a universe (HTTP ${res.status}).`
      );
    }
    return universeId;
  }

  /**
   * Ask Roblox for a join script.
   *
   * The join script is what a real client receives when it joins: the server
   * address, the port, the ClientTicket the game server validates, and the
   * NetStack parameters. It does not spawn a character by itself.
   */
  async getJoinScript(placeId, options = {}) {
    const data = await this.getJoinReply(placeId, options);
    return data.joinScript;
  }

  /**
   * Raw gamejoin reply: joinScript plus joinTicket (SerializedClientFields /
   * EncryptedServerFields), which the native game transport needs to build its
   * join packet.
   */
  async getJoinReply(placeId, options = {}) {
    const place = Number(placeId);
    if (!Number.isInteger(place) || place <= 0) {
      throw new TransportError(`placeId must be a positive integer, got ${placeId}`);
    }

    const jobId = options.jobId || options.gameId || null;
    const ticket = await this.getAuthenticationTicket();

    const body = {
      placeId: place,
      isTeleport: !!options.isTeleport,
      gameJoinAttemptId: randomUUID(),
    };
    if (jobId) body.gameId = String(jobId);

    const res = await this._request({
      method: "post",
      url: jobId ? `${GAMEJOIN_API}/join-game-instance` : `${GAMEJOIN_API}/join-game`,
      headers: {
        "Content-Type": "application/json",
        "RBX-Authentication-Ticket": ticket,
        "rbx-user-agent": RBX_USER_AGENT,
        Referer: `${BASE_URL}/games/${place}/`,
      },
      data: body,
    });

    const data = res.data || {};
    if (!data.joinScript) {
      throw new TransportError(
        `Roblox refused the join (status ${data.status}: ${data.message || "no message"}). ` +
          "Status 12 usually means the place is private, age-gated, or full."
      );
    }
    return data;
  }

  /**
   * Turn a raw join script into the handful of fields a client needs.
   *
   * MachineAddress is often a private 10.x address. The reachable endpoint is
   * UdmuxEndpoints[0] (or ServerConnections[0] when that is missing).
   */
  _describeJoin(script) {
    const endpoint =
      script.UdmuxEndpoints?.[0] ||
      script.ServerConnections?.[0] ||
      (script.MachineAddress
        ? { Address: script.MachineAddress, Port: script.ServerPort }
        : null);

    let netStack = null;
    if (script.NetStackConfig) {
      try {
        netStack = JSON.parse(decodeURIComponent(script.NetStackConfig));
      } catch {
        netStack = null;
      }
    }

    return {
      placeId: script.PlaceId,
      universeId: script.UniverseId,
      jobId: script.GameId,
      userId: script.UserId,
      username: script.UserName,
      serverAddress: endpoint?.Address ?? null,
      serverPort: endpoint?.Port ?? null,
      machineAddress: script.MachineAddress ?? null,
      clientTicket: script.ClientTicket ?? null,
      netStackPort: script.NetStackPort ?? null,
      netStack,
      joinScript: script,
    };
  }

  async joinGame(placeId, options = {}) {
    const script = await this.getJoinScript(placeId, options);
    return this._describeJoin(script);
  }

  async joinUser(userId) {
    const presence = await this.getPresence([Number(userId)]);
    const entry = presence.find((p) => Number(p.userId) === Number(userId));
    if (!entry || entry.userPresenceType !== 2 || !entry.placeId) {
      throw new TransportError(
        `User ${userId} is not in a joinable game right now ` +
          `(presence type ${entry?.userPresenceType ?? "unknown"}).`
      );
    }
    const result = await this.joinGame(entry.placeId, { jobId: entry.gameId });
    return { ...result, userId: Number(userId) };
  }

  async joinServer(placeId, jobId) {
    if (!jobId) {
      throw new TransportError("joinServer needs a jobId (server instance id).");
    }
    const result = await this.joinGame(placeId, { jobId });
    return { ...result, jobId };
  }

  async leaveGame() {
    if (!this._connected) {
      throw new TransportError("Not connected. Call connect() first.");
    }
    // Best-effort. Roblox has no documented leave endpoint; the client just
    // drops its UDP session. Kept so callers do not have to branch.
    return { left: true };
  }

  async findServers(gameId, options = {}) {
    const {
      limit = 10,
      descending = true,
      ignoreFullServers = true,
    } = options;
    const res = await this._request({
      method: "get",
      url: `${GAMES_API}/games/${Number(gameId)}/servers/Public`,
      params: {
        sortOrder: descending ? "Desc" : "Asc",
        excludeFullGames: ignoreFullServers ? "true" : "false",
        limit,
      },
    });
    const data = res.data?.data || [];
    return data.map((s) => s.id);
  }

  async getPresence(userIds) {
    // presence lives on its own host; games.roblox.com/v1/users/presence is 404.
    const res = await this._request({
      method: "post",
      url: `${PRESENCE_API}/presence/users`,
      headers: { "Content-Type": "application/json" },
      data: { userIds: userIds.map(Number) },
    });
    return res.data?.userPresences || [];
  }

  async getAuthenticatedUser() {
    const res = await this._request({ method: "get", url: `${USERS_API}/users/authenticated` });
    if (res.status !== 200 || !res.data?.id) {
      throw new AuthError(
        `Cookie is not valid (HTTP ${res.status}). Log in again.`
      );
    }
    return res.data;
  }

  async getFriends(userId) {
    const id = userId ?? (await this.getAuthenticatedUser()).id;
    const res = await this._request({
      method: "get",
      url: `${FRIENDS_API}/users/${id}/friends`,
    });
    const friends = res.data?.data || [];
    // The friends list endpoint returns empty name/displayName fields, so
    // resolve real names in batches through the users endpoint.
    const names = await this.getUsersByIds(friends.map((f) => f.id));
    const byId = new Map(names.map((u) => [u.id, u]));
    return friends.map((f) => ({ ...f, ...(byId.get(f.id) || {}) }));
  }

  async getUsersByIds(userIds) {
    const out = [];
    for (let i = 0; i < userIds.length; i += 100) {
      const res = await this._request({
        method: "post",
        url: `${USERS_API}/users`,
        headers: { "Content-Type": "application/json" },
        data: { userIds: userIds.slice(i, i + 100).map(Number) },
      });
      out.push(...(res.data?.data || []));
    }
    return out;
  }

  async getFriendByUsername(username) {
    const friends = await this.getFriends();
    return friends.find(
      (f) =>
        String(f.name ?? f.username ?? "").toLowerCase() ===
        String(username).toLowerCase()
    );
  }
}

export default WebTransport;
