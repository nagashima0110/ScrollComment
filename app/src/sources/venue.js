"use strict";

const { EventEmitter } = require("node:events");

const RECONNECT_DELAYS = [1000, 2000, 5000, 10000];
const PING_INTERVAL_MS = 25_000;

/**
 * 会場の投稿（Cloudflare のサーバー）を WebSocket で受け取る。
 * events: "comment" ({ id, text, color, source }), "status" (connected: boolean)
 */
class VenueSource extends EventEmitter {
  constructor({ serverUrl, eventId }) {
    super();
    this.url = `${serverUrl.replace(/^http/, "ws")}/api/events/${eventId}/ws`;
    this.ws = null;
    this.connected = false;
    this.stopped = false;
    this.retry = 0;
    this.pingTimer = null;
    this.reconnectTimer = null;
  }

  start() {
    this.stopped = false;
    this.connect();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.pingTimer);
    clearTimeout(this.reconnectTimer);
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // 無視
      }
    }
    this.ws = null;
    this.setConnected(false);
  }

  setConnected(value) {
    if (this.connected === value) return;
    this.connected = value;
    this.emit("status", value);
  }

  connect() {
    let ws;
    try {
      ws = new WebSocket(this.url);
    } catch {
      return this.scheduleReconnect();
    }
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      this.setConnected(true);
      clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.send("ping");
      }, PING_INTERVAL_MS);
    };
    ws.onmessage = (e) => {
      if (e.data === "pong") return;
      let msg;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return;
      }
      if (msg.type !== "comment" || typeof msg.text !== "string") return;
      this.emit("comment", {
        id: `v-${msg.id}`,
        text: msg.text,
        color: msg.color || "white",
        position: msg.position || "scroll",
        source: "venue",
      });
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      clearInterval(this.pingTimer);
      this.setConnected(false);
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

  scheduleReconnect() {
    if (this.stopped) return;
    const delay = RECONNECT_DELAYS[Math.min(this.retry, RECONNECT_DELAYS.length - 1)];
    this.retry++;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }
}

module.exports = { VenueSource };
