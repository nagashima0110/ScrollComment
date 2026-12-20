"use strict";

const { EventEmitter } = require("node:events");

/** Twitch チャットの IRC（WebSocket、暗号化あり）。テスト用に環境変数で差し替えられる */
const IRC_URL = process.env.SC_TWITCH_IRC_URL || "wss://irc-ws.chat.twitch.tv:443";
const RECONNECT_DELAYS = [1000, 3000, 5000, 10000, 30000];
/** JOIN してからこの時間内に ROOMSTATE が来なければ、チャンネルが見つからないとみなす */
const JOIN_TIMEOUT_MS = 8000;
/** Twitch はおよそ5分ごとに PING を送ってくる。これより長く何も来なければつなぎ直す */
const IDLE_TIMEOUT_MS = 6 * 60 * 1000;
const MAX_TEXT_LENGTH = 180;
const MAX_NAME_LENGTH = 20;

const TAG_ESCAPES = { ":": ";", s: " ", "\\": "\\", r: "\r", n: "\n" };

function unescapeTag(value) {
  return value.replace(/\\(.)/g, (_m, c) => TAG_ESCAPES[c] ?? c);
}

/**
 * IRC の1行を分解する。
 * 例: "@display-name=Foo;color=#FF0000 :foo!foo@foo.tmi.twitch.tv PRIVMSG #bar :hello"
 */
function parseIrcLine(line) {
  let rest = line;
  const tags = {};
  if (rest.startsWith("@")) {
    const sp = rest.indexOf(" ");
    for (const pair of rest.slice(1, sp).split(";")) {
      const eq = pair.indexOf("=");
      if (eq < 0) tags[pair] = "";
      else tags[pair.slice(0, eq)] = unescapeTag(pair.slice(eq + 1));
    }
    rest = rest.slice(sp + 1);
  }
  let prefix = "";
  if (rest.startsWith(":")) {
    const sp = rest.indexOf(" ");
    prefix = rest.slice(1, sp);
    rest = rest.slice(sp + 1);
  }
  let trailing = null;
  const colon = rest.indexOf(" :");
  if (colon >= 0) {
    trailing = rest.slice(colon + 2);
    rest = rest.slice(0, colon);
  }
  const [command, ...params] = rest.split(" ").filter(Boolean);
  if (trailing !== null) params.push(trailing);
  const nick = prefix.includes("!") ? prefix.slice(0, prefix.indexOf("!")) : "";
  return { tags, prefix, nick, command: command || "", params };
}

function truncate(text, max) {
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max - 1).join("") + "…" : text;
}

function normalizeChannel(value) {
  return String(value || "")
    .trim()
    .replace(/^https?:\/\/(www\.)?twitch\.tv\//i, "")
    .replace(/^#/, "")
    .split(/[/?#]/)[0]
    .toLowerCase();
}

/**
 * Twitch チャットをログインなし（読み取り専用）で受け取る。
 * events: "comment" ({ id, text, color, source, author }), "status" (status: string)
 * status: "connecting" | "joined" | "not-found" | "disconnected"
 */
class TwitchSource extends EventEmitter {
  constructor({ channel, ignoreUsers = [], ignoreCommands = true }) {
    super();
    this.channel = normalizeChannel(channel);
    this.ignoreUsers = new Set(ignoreUsers.map((u) => u.trim().toLowerCase()).filter(Boolean));
    this.ignoreCommands = ignoreCommands;
    this.ws = null;
    this.status = "disconnected";
    this.stopped = true;
    this.retry = 0;
    this.joinTimer = null;
    this.idleTimer = null;
    this.reconnectTimer = null;
  }

  start() {
    if (!/^[a-z0-9_]{1,25}$/.test(this.channel)) {
      this.setStatus("not-found");
      return;
    }
    this.stopped = false;
    this.connect();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.joinTimer);
    clearTimeout(this.idleTimer);
    clearTimeout(this.reconnectTimer);
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // 無視
      }
    }
    this.ws = null;
    this.setStatus("disconnected");
  }

  setStatus(status) {
    if (this.status === status) return;
    this.status = status;
    this.emit("status", status);
  }

  connect() {
    this.setStatus("connecting");
    let ws;
    try {
      ws = new WebSocket(IRC_URL);
    } catch {
      return this.scheduleReconnect();
    }
    this.ws = ws;
    ws.onopen = () => {
      const nick = `justinfan${10000 + Math.floor(Math.random() * 89999)}`;
      ws.send("CAP REQ :twitch.tv/tags twitch.tv/commands");
      ws.send("PASS SCHMOOPIIE");
      ws.send(`NICK ${nick}`);
      ws.send(`JOIN #${this.channel}`);
      clearTimeout(this.joinTimer);
      this.joinTimer = setTimeout(() => {
        if (this.status !== "joined") this.setStatus("not-found");
      }, JOIN_TIMEOUT_MS);
      this.touch();
    };
    ws.onmessage = (e) => {
      this.touch();
      for (const line of String(e.data).split("\r\n")) {
        if (line) this.handleLine(line);
      }
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      clearTimeout(this.joinTimer);
      clearTimeout(this.idleTimer);
      if (this.status !== "not-found") this.setStatus("disconnected");
      this.scheduleReconnect();
    };
    ws.onerror = () => {
      try {
        ws.close();
      } catch {
        // 無視
      }
    };
  }

  /** 何か届くたびに、無通信の見張りをやり直す */
  touch() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      try {
        this.ws && this.ws.close();
      } catch {
        // 無視
      }
    }, IDLE_TIMEOUT_MS);
  }

  handleLine(line) {
    const msg = parseIrcLine(line);
    switch (msg.command) {
      case "PING":
        this.ws.send(`PONG :${msg.params[0] || "tmi.twitch.tv"}`);
        break;
      case "ROOMSTATE":
        this.retry = 0;
        clearTimeout(this.joinTimer);
        this.setStatus("joined");
        break;
      case "RECONNECT":
        this.ws.close();
        break;
      case "NOTICE":
        if (/suspended|does not exist|banned/i.test(msg.tags["msg-id"] || msg.params[1] || "")) {
          this.setStatus("not-found");
        }
        break;
      case "PRIVMSG":
        this.handleMessage(msg);
        break;
      default:
        break;
    }
  }

  handleMessage(msg) {
    if (msg.params[0] !== `#${this.channel}`) return;
    let text = msg.params[1] || "";
    // /me の発言
    const action = /^\u0001ACTION (.*)\u0001$/.exec(text);
    if (action) text = action[1];
    text = text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
    if (!text) return;
    if (this.ignoreCommands && text.startsWith("!")) return;
    const login = (msg.nick || msg.tags.login || "").toLowerCase();
    if (this.ignoreUsers.has(login)) return;

    const author = truncate(msg.tags["display-name"] || msg.nick || "", MAX_NAME_LENGTH);
    this.emit("comment", {
      id: `t-${msg.tags.id || Date.now().toString(36) + Math.random().toString(36).slice(2)}`,
      text: truncate(text, MAX_TEXT_LENGTH),
      color: "white",
      source: "twitch",
      author,
    });
  }

  scheduleReconnect() {
    if (this.stopped) return;
    const delay = RECONNECT_DELAYS[Math.min(this.retry, RECONNECT_DELAYS.length - 1)];
    this.retry++;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }
}

module.exports = { TwitchSource, parseIrcLine, normalizeChannel };
