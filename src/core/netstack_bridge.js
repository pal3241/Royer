/**
 * NetStack bridge — drives the real game connection.
 *
 * The web transport can log in and get a join script, but spawning a character
 * needs Roblox's current game transport: RUPP-wrapped QUIC (ALPN `rbx-rtcio`,
 * capabilities in TLS ext 0xFF00) plus the session layer and the 0x9B
 * anti-cheat challenge. That stack is implemented in the sibling C++ project
 * `custom-client-1` (ngtcp2 + OpenSSL + Luau), built on this device; this
 * module shells out to its `rbxplay` binary so the Node bot can drive it.
 *
 * Env:
 *   RBXPLAY_BIN   — path to the rbxplay binary
 *                   (default ../custom-client-1/client/build/rbxplay)
 *   RBX_COOKIE    — .ROBLOSECURITY cookie (falls back to the bot's cookie)
 */

import { spawn } from "node:child_process";
import { writeFileSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_BIN = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../bin/rbxplay-arm64"
);

export class NetstackBridge {
  constructor(options = {}) {
    this.bin = options.bin || process.env.RBXPLAY_BIN || DEFAULT_BIN;
    this.cookie = options.cookie || process.env.RBX_COOKIE || null;
    if (!options.bin && !process.env.RBXPLAY_BIN && process.arch !== "arm64") {
      this.bin = null; // no bundled binary for this arch; spawnInGame will report it
    }
  }

  /**
   * Run a full join + connect + challenge-solve against a place.
   * Returns { challenge, answered, peerAssigned, solveMs, answer, log, exitCode }.
   * `peerAssigned` is the spawn gate: the server starts replication for us.
   */
  spawnInGame(placeId, options = {}) {
    const seconds = options.seconds ?? 45;
    const a7 = options.a7 ?? "real";
    // FINDINGS' live-accepted recipe is --a7 real --dummy full; the dummy
    // session is part of the challenge trigger there. (Without captures the
    // dummy gets drained early in some environments — pass dummy:"skip" to
    // use the ctrl path alone, which still reaches challenge+answer.)
    const dummy = options.dummy ?? "full";

    return new Promise((resolve) => {
      if (!this.cookie) {
        resolve({ error: "no cookie: set RBX_COOKIE or pass { cookie }" });
        return;
      }
      if (!this.bin) {
        resolve({
          error:
            "no rbxplay binary for this arch (" + process.arch + "). " +
            "the bundled bin/rbxplay-arm64 is arm64 only. Build custom-client-1 " +
            "or set RBXPLAY_BIN to a binary for this platform.",
        });
        return;
      }

      const dir = mkdtempSync(join(tmpdir(), "rbx-"));
      const cookieFile = join(dir, "cookie.txt");
      writeFileSync(cookieFile, this.cookie, { mode: 0o600 });

      const args = ["--seconds", String(seconds), "--a7", a7, "--dummy", dummy];
      if (options.joinReply) {
        // rbxplay parses --place as int32, so place ids above 2^31-1 overflow.
        // Hand it the raw gamejoin reply instead; it reads the endpoint and
        // join ticket from there.
        const joinFile = join(dir, "join.json");
        // rbxplay's --save-join format wraps the gamejoin reply under "reply"
        // (with joinScript duplicated at top level). Handing it the raw API
        // reply makes build90 miss reply.joinTicket and the server drains us.
        const joinData =
          options.joinReply && !options.joinReply.reply && options.joinReply.joinScript
            ? { joinScript: options.joinReply.joinScript, reply: options.joinReply }
            : options.joinReply;
        writeFileSync(joinFile, JSON.stringify(joinData), { mode: 0o600 });
        args.push("--join-json", joinFile);
      } else {
        args.push("--place", String(placeId), "--cookie-file", cookieFile);
      }
      if (options.job) args.push("--job", String(options.job));

      let log = "";
      // rbxplay resolves py/captures (A7 / 0x90 templates) and run/ relative
      // to its cwd. The captures live in the sibling custom-client-1 checkout;
      // run from there when present so templates are found from any cwd.
      const libRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
      const clientDir = join(dirname(libRoot), "custom-client-1");
      const cwd = existsSync(join(clientDir, "py", "captures")) ? clientDir : undefined;
      const child = spawn(this.bin, args, { stdio: ["ignore", "pipe", "pipe"], cwd });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
      }, (seconds + 30) * 1000);

      child.stdout.on("data", (d) => { log += d.toString(); });
      child.stderr.on("data", (d) => { log += d.toString(); });
      child.on("error", (err) => {
        clearTimeout(timer);
        rmSync(dir, { recursive: true, force: true });
        resolve({ error: `failed to start ${this.bin}: ${err.message}` });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        rmSync(dir, { recursive: true, force: true });
        resolve(parseSummary(log, code));
      });
    });
  }
}

function parseSummary(log, exitCode) {
  const grab = (re) => {
    const m = log.match(re);
    return m ? m[1] : null;
  };
  const summary = grab(/== summary == (.*)/);
  const solved = grab(/== solved=(\w+)/);
  return {
    exitCode,
    summary: summary || null,
    handshake: grab(/handshake=(OK|FAIL)/),
    challenge: /challenge=yes/.test(log),
    answered: /answered=yes/.test(log),
    peerAssigned: /peer=yes/.test(log),
    solveMs: Number(grab(/solve_ms=(\d+)/) || 0),
    answer: grab(/answer=(0x[0-9a-f]+)/),
    solved: solved === "yes",
    log,
  };
}

export default NetstackBridge;
