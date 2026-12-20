/**
 * Chat actions — routed through the RakNet transport.
 * Requires an active RakNet connection to the Roblox game server.
 */

export class Chat {
  constructor(transport, bot = null) {
    this.transport = transport;
    this.bot = bot;
    this._messageHistory = [];
  }

  _requireTransport() {
    if (!this.transport || !this.transport.connected) {
      throw new Error("Chat requires an active RakNet transport connection. Call bot.start() first.");
    }
    if (!this.transport.send) {
      throw new Error("Transport does not implement send(). Is RakNet transport active?");
    }
  }

  async say(message) {
    if (!message || typeof message !== "string") {
      throw new Error("Chat message must be a non-empty string.");
    }

    this._requireTransport();

    const packet = {
      opcode: 0x90,
      userId: this.bot?.character?.userId || 0,
      username: this.bot?.character?.username || "bot",
      message,
      channel: 0,
      targetUserId: 0,
      timestamp: Date.now(),
    };

    await this.transport.send(packet);

    const chatEntry = { message, to: "all", timestamp: Date.now(), sent: true };
    this._messageHistory.push(chatEntry);

    if (this.bot) {
      this.bot.emit("message", { ...chatEntry });
      this.bot.emit("chat", { player: this.bot.character?.username || "bot", message });
    }

    return { message, sent: true, simulated: false };
  }

  async whisper(player, message) {
    if (!message || typeof message !== "string") {
      throw new Error("Chat message must be a non-empty string.");
    }

    this._requireTransport();

    const targetUserId = this._resolveUserId(player);
    if (!targetUserId) {
      // Sending channel 2 with targetUserId 0 is a whisper to nobody, and the
      // old code returned { sent: true } anyway. Refuse instead of lying.
      throw new Error(
        `Cannot whisper to "${player}": no userId known. Pass a numeric userId, ` +
          "or load the entities plugin and wait for a playerJoin event."
      );
    }

    const packet = {
      opcode: 0x90,
      userId: this.bot?.character?.userId || 0,
      username: this.bot?.character?.username || "bot",
      message,
      channel: 2,
      targetUserId,
      timestamp: Date.now(),
    };

    await this.transport.send(packet);

    const chatEntry = { message, to: player, timestamp: Date.now(), sent: true };
    this._messageHistory.push(chatEntry);

    if (this.bot) {
      this.bot.emit("message", { ...chatEntry });
      this.bot.emit("chat", { player: this.bot.character?.username || "bot", message });
    }

    return { message, to: player, sent: true, simulated: false };
  }

  /**
   * Resolve a whisper target to a numeric userId.
   * Accepts a userId directly, or looks the name up in bot.entities.
   */
  _resolveUserId(player) {
    if (typeof player === "number" && Number.isFinite(player) && player > 0) {
      return player;
    }
    const entities = this.bot?.entities;
    if (!entities || typeof entities.get !== "function") return null;

    const direct = entities.get(player);
    if (direct?.userId) return Number(direct.userId);

    const wanted = String(player).toLowerCase();
    const match = entities
      .getAll()
      .find((e) => String(e.username ?? "").toLowerCase() === wanted);
    return match?.userId ? Number(match.userId) : null;
  }

  get messageHistory() {
    return [...this._messageHistory];
  }

  clearHistory() {
    this._messageHistory = [];
  }
}

export default Chat;