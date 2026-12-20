import { describe, it, expect, vi } from "vitest";
import dgram from "node:dgram";
import { WebTransport } from "../src/transport/web.js";
import {
  encodePacket,
  decodePacket,
  isPacketDefined,
  RakNetTransport,
} from "../src/transport/raknet.js";
import { PACKET_OPCODES } from "../src/constants/packets.js";

const MAGIC = Buffer.from([
  0x00, 0xff, 0xff, 0x00, 0xfe, 0xfe, 0xfe, 0xfe,
  0xfd, 0xfd, 0xfd, 0xfd, 0x12, 0x34, 0x56, 0x78,
]);

const JOIN_SCRIPT = {
  PlaceId: 189707,
  UniverseId: 65241,
  GameId: "a766ba3b-76a8-48b0-8f3d-ae3ec34b4c89",
  UserId: 9298171506,
  UserName: "ggva085",
  MachineAddress: "10.20.5.220",
  ServerPort: 50924,
  UdmuxEndpoints: [{ Address: "128.116.50.33", Port: 50924 }],
  ClientTicket: "client-ticket",
  NetStackPort: 62745,
  NetStackConfig: encodeURIComponent(JSON.stringify({ port: 62745, caps: "120ddbc750b31896" })),
};

/**
 * Stub the axios instance. Every WebTransport call now goes through
 * _client.request so the XSRF retry path is exercised.
 */
function stubTransport(handler) {
  const t = new WebTransport({ cookie: "abc" });
  t._connected = true;
  t._client = {
    request: vi.fn(async (config) => {
      const res = await handler(config);
      return {
        status: 200,
        statusText: "OK",
        headers: {},
        data: {},
        ...res,
      };
    }),
  };
  return t;
}

describe("WebTransport", () => {
  it("reports connected when cookie set", () => {
    const t = new WebTransport({ cookie: "abc123" });
    expect(t.connected).toBe(true);
  });

  it("reports not connected without cookie", () => {
    const t = new WebTransport({});
    expect(t.connected).toBe(false);
  });

  it("retries a 403 with the XSRF token", async () => {
    const seen = [];
    const t = stubTransport((cfg) => {
      seen.push(cfg);
      if (seen.length === 1) {
        return { status: 403, headers: { "x-csrf-token": "tok-1" }, data: {} };
      }
      return { status: 200, headers: { "rbx-authentication-ticket": "ticket-1" } };
    });

    await expect(t.getAuthenticationTicket()).resolves.toBe("ticket-1");
    expect(seen).toHaveLength(2);
    expect(seen[1].headers["x-csrf-token"]).toBe("tok-1");
  });

  it("throws a clear error when no ticket comes back", async () => {
    const t = stubTransport(() => ({ status: 401, headers: {} }));
    await expect(t.getAuthenticationTicket()).rejects.toThrow(/HTTP 401/);
  });

  it("joinGame posts to join-game with a client user agent", async () => {
    const seen = [];
    const t = stubTransport((cfg) => {
      seen.push(cfg);
      if (cfg.url.includes("authentication-ticket")) {
        return { headers: { "rbx-authentication-ticket": "ticket-1" } };
      }
      return { data: { status: 2, joinScript: JOIN_SCRIPT } };
    });

    const join = await t.joinGame(189707);

    expect(join.serverAddress).toBe("128.116.50.33");
    expect(join.serverPort).toBe(50924);
    expect(join.clientTicket).toBe("client-ticket");
    expect(join.netStack.port).toBe(62745);

    const gamejoin = seen.find((c) => c.url.includes("gamejoin.roblox.com"));
    expect(gamejoin.url).toContain("/v1/join-game");
    expect(gamejoin.headers["rbx-user-agent"]).toBe("Roblox/WinInet");
    expect(gamejoin.headers["RBX-Authentication-Ticket"]).toBe("ticket-1");
    expect(gamejoin.data.placeId).toBe(189707);
    expect(gamejoin.data.gameJoinAttemptId).toBeTruthy();
  });

  it("joinServer targets join-game-instance with the jobId", async () => {
    const seen = [];
    const t = stubTransport((cfg) => {
      seen.push(cfg);
      if (cfg.url.includes("authentication-ticket")) {
        return { headers: { "rbx-authentication-ticket": "t" } };
      }
      return { data: { status: 2, joinScript: JOIN_SCRIPT } };
    });

    const result = await t.joinServer(189707, "job-1");

    expect(result.jobId).toBe("job-1");
    const gamejoin = seen.find((c) => c.url.includes("gamejoin.roblox.com"));
    expect(gamejoin.url).toContain("/v1/join-game-instance");
    expect(gamejoin.data.gameId).toBe("job-1");
  });

  it("surfaces Roblox's refusal instead of returning a half result", async () => {
    const t = stubTransport((cfg) => {
      if (cfg.url.includes("authentication-ticket")) {
        return { headers: { "rbx-authentication-ticket": "t" } };
      }
      return { data: { status: 12, message: "Unable to join Game 311" } };
    });

    await expect(t.joinGame(189707)).rejects.toThrow(/status 12/);
  });

  it("joinUser reads presence and joins that instance", async () => {
    const seen = [];
    const t = stubTransport((cfg) => {
      seen.push(cfg);
      if (cfg.url.includes("presence")) {
        return {
          data: {
            userPresences: [
              { userId: 7, userPresenceType: 2, placeId: 189707, gameId: "job-7" },
            ],
          },
        };
      }
      if (cfg.url.includes("authentication-ticket")) {
        return { headers: { "rbx-authentication-ticket": "t" } };
      }
      return { data: { status: 2, joinScript: JOIN_SCRIPT } };
    });

    const result = await t.joinUser(7);

    expect(result.userId).toBe(7);
    const gamejoin = seen.find((c) => c.url.includes("gamejoin.roblox.com"));
    expect(gamejoin.data.gameId).toBe("job-7");
  });

  it("joinUser refuses when the friend is not in a game", async () => {
    const t = stubTransport(() => ({
      data: { userPresences: [{ userId: 7, userPresenceType: 0 }] },
    }));
    await expect(t.joinUser(7)).rejects.toThrow(/not in a joinable game/);
  });

  it("findServers calls the public servers endpoint", async () => {
    const t = stubTransport(() => ({
      data: { data: [{ id: "s1" }, { id: "s2" }] },
    }));
    const ids = await t.findServers(555);
    expect(ids).toEqual(["s1", "s2"]);
    expect(t._client.request).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "https://games.roblox.com/v1/games/555/servers/Public",
        params: expect.any(Object),
      })
    );
  });

  it("getFriends resolves the current user then calls the friends API", async () => {
    const t = stubTransport((cfg) => {
      if (cfg.url.includes("users/authenticated")) {
        return { data: { id: 42, name: "TestBot" } };
      }
      return { data: { data: [{ id: 1, name: "Friend1" }] } };
    });

    const friends = await t.getFriends();
    expect(friends).toEqual([{ id: 1, name: "Friend1" }]);
    expect(t._client.request).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "https://friends.roblox.com/v1/users/42/friends",
      })
    );
  });

  it("getFriendByUsername matches case-insensitively", async () => {
    const t = stubTransport((cfg) => {
      if (cfg.url.includes("users/authenticated")) {
        return { data: { id: 42, name: "TestBot" } };
      }
      return { data: { data: [{ id: 1, name: "Friend1" }] } };
    });
    await expect(t.getFriendByUsername("friend1")).resolves.toEqual({
      id: 1,
      name: "Friend1",
    });
  });

  it("getFriendByUsername returns undefined when not found", async () => {
    const t = stubTransport((cfg) => {
      if (cfg.url.includes("users/authenticated")) {
        return { data: { id: 42, name: "TestBot" } };
      }
      return { data: { data: [] } };
    });
    await expect(t.getFriendByUsername("NoOne")).resolves.toBeUndefined();
  });

  it("fetch returns a Response-like object", async () => {
    const t = stubTransport(() => ({ data: { id: 1, name: "TestPlace" } }));
    const res = await t.fetch("https://games.roblox.com/v1/games/123");
    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ id: 1, name: "TestPlace" });
  });
});

describe("RakNet packet encoding", () => {
  it("isPacketDefined returns true for known opcodes", () => {
    expect(isPacketDefined(PACKET_OPCODES.ROBLOX_CHAT_MESSAGE)).toBe(true);
    expect(isPacketDefined(0x99)).toBe(false);
  });

  it("encodePacket and decodePacket round-trip a chat message", () => {
    const encoded = encodePacket({
      opcode: PACKET_OPCODES.ROBLOX_CHAT_MESSAGE,
      userId: 42,
      username: "TestPlayer",
      message: "Hello world",
      channel: 0,
      targetUserId: 0,
      timestamp: Date.now(),
    });
    expect(encoded.buffer).toBeInstanceOf(ArrayBuffer);
    expect(encoded.byteLength).toBeGreaterThan(0);

    const decoded = decodePacket(encoded.buffer);
    expect(decoded.opcode).toBe(PACKET_OPCODES.ROBLOX_CHAT_MESSAGE);
    expect(decoded.opcodeName).toBe("ROBLOX_CHAT_MESSAGE");
    expect(decoded.fields.userId).toBe(42);
    expect(decoded.fields.username).toBe("TestPlayer");
    expect(decoded.fields.message).toBe("Hello world");
    expect(decoded.fields.channel).toBe(0);
  });

  it("decodePacket returns _undefined for unknown opcodes", () => {
    const buf = new Uint8Array([0x99, 0x01, 0x02, 0x03]).buffer;
    const decoded = decodePacket(buf);
    expect(decoded._undefined).toBe(true);
    expect(decoded.opcode).toBe(0x99);
  });

  it("RakNetTransport send requires connection", () => {
    const t = new RakNetTransport({});
    expect(() =>
      t.send({
        opcode: PACKET_OPCODES.ROBLOX_CHAT_MESSAGE,
        userId: 1,
        username: "test",
        message: "hi",
        channel: 0,
        targetUserId: 0,
        timestamp: Date.now(),
      })
    ).toThrow("not connected");
  });
});

describe("RakNet handshake", () => {
  /**
   * Minimal RakNet server: answers an unconnected ping with a pong and a
   * connection request with an accept. Nothing else. This is the test that
   * was missing — the old suite only checked that a bad hostname fails, so
   * the handshake could not connect at all without anyone noticing.
   */
  async function startFakeServer() {
    const sock = dgram.createSocket("udp4");
    sock.on("message", (msg, rinfo) => {
      const id = msg[0];
      if (id === 0x01) {
        const name = Buffer.from("fake-server");
        const pong = Buffer.alloc(1 + 8 + 8 + 16 + 2 + name.length);
        pong.writeUInt8(0x1c, 0);
        pong.writeBigUInt64LE(BigInt(Date.now()), 1);
        pong.writeBigUInt64LE(0x1234n, 9);
        MAGIC.copy(pong, 17);
        pong.writeUInt16BE(name.length, 33);
        name.copy(pong, 35);
        sock.send(pong, 0, pong.length, rinfo.port, rinfo.address);
      } else if (id === 0x09) {
        const accept = Buffer.alloc(1 + 8 + 4 + 2 + 2);
        accept.writeUInt8(0x10, 0);
        accept.writeBigUInt64LE(0x1234n, 1);
        accept.writeUInt32BE(0, 9);
        accept.writeUInt16BE(rinfo.port, 13);
        accept.writeUInt16BE(1400, 15);
        sock.send(accept, 0, accept.length, rinfo.port, rinfo.address);
      }
    });
    await new Promise((resolve) => sock.bind(0, "127.0.0.1", resolve));
    return sock;
  }

  it("completes the ping + connection-request handshake", async () => {
    const server = await startFakeServer();
    const port = server.address().port;
    const t = new RakNetTransport({ host: "127.0.0.1", port });

    try {
      const info = await t.connect({ ticket: "ticket-abc" });
      expect(info.port).toBe(port);
      expect(t.connected).toBe(true);
      expect(t.handshakeState).toBe("connected");
      expect(t.remoteGuid).toBe(0x1234n);
      expect(t._mtu).toBe(1400);
    } finally {
      await t.disconnect();
      server.close();
    }
  }, 20000);

  it("rejects when the server never answers", async () => {
    const t = new RakNetTransport({ host: "127.0.0.1", port: 1 });
    await expect(t.connect()).rejects.toThrow(/ping timeout/);
  }, 20000);
});
