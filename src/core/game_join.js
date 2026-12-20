/**
 * Game joining / leaving.
 *
 * Two different things live here:
 *   joinGame / joinServer / joinFriend — web API calls that return a join
 *     script: the real server address, port and ClientTicket.
 *   connectGame — opens the UDP game transport with that ticket. Roblox's
 *     current servers do not answer plain RakNet, so this is best-effort and
 *     reports what actually happened.
 */

export class GameJoin {
  constructor(transport) {
    this.transport = transport;
  }

  async joinGame(placeId, options = {}) {
    return this.transport.joinGame(Number(placeId), options);
  }

  async getJoinScript(placeId, options = {}) {
    return this.transport.getJoinScript(Number(placeId), options);
  }

  async joinUser(userId) {
    return this.transport.joinUser(Number(userId));
  }

  async joinServer(placeId, jobId) {
    return this.transport.joinServer(Number(placeId), String(jobId));
  }

  async leaveGame() {
    return this.transport.leaveGame();
  }

  async findServers(placeId, options = {}) {
    return this.transport.findServers(Number(placeId), options);
  }

  async joinFriend(username) {
    const friend = await this.transport.getFriendByUsername(username);
    if (!friend) {
      throw new Error(`Friend not found: ${username}`);
    }
    const result = await this.transport.joinUser(Number(friend.id));
    return { friend, ...result };
  }

  async listFriends() {
    return this.transport.getFriends();
  }

  /**
   * Open the UDP game transport for a join result.
   *
   * endpoint: { serverAddress, serverPort, clientTicket } from joinGame().
   * Resolves with a connected RakNetTransport, or throws the transport error.
   */
  async connectGame(endpoint, options = {}) {
    if (!endpoint?.serverAddress || !endpoint?.serverPort) {
      throw new Error("connectGame needs serverAddress and serverPort from joinGame().");
    }

    const { RakNetTransport } = await import("../transport/raknet.js");
    const transport = new RakNetTransport({
      host: endpoint.serverAddress,
      port: endpoint.serverPort,
    });

    const info = await transport.connect({
      host: endpoint.serverAddress,
      port: endpoint.serverPort,
      ticket: endpoint.clientTicket || "",
      timeout: options.timeout,
    });

    return { transport, ...info };
  }
}

export default GameJoin;
