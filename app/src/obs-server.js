"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { EventEmitter } = require("node:events");

const FILES = {
  "/": ["overlay.html", "text/html; charset=utf-8"],
  "/overlay.html": ["overlay.html", "text/html; charset=utf-8"],
  "/overlay.css": ["overlay.css", "text/css; charset=utf-8"],
  "/overlay.js": ["overlay.js", "text/javascript; charset=utf-8"],
};
const HEARTBEAT_MS = 15_000;

/**
 * OBS の「ブラウザ」ソース用の小さな HTTP サーバー。
 * このPCの中（127.0.0.1）からだけ接続できる。
 * オーバーレイと同じページを配り、コメントは Server-Sent Events（/stream）で送る。
 * events: "status" ({ listening, port, error })
 */
class ObsServer extends EventEmitter {
  constructor({ port, staticDir, getInitPayload }) {
    super();
    this.port = port;
    this.staticDir = staticDir;
    this.getInitPayload = getInitPayload;
    this.clients = new Set();
    this.server = null;
    this.heartbeat = null;
    this.listening = false;
    this.error = "";
  }

  start() {
    if (this.server) return;
    this.server = http.createServer((req, res) => this.handle(req, res));
    this.server.on("error", (err) => {
      this.listening = false;
      this.error = err.code === "EADDRINUSE" ? `ポート ${this.port} は他のアプリが使っています` : err.message;
      this.server = null;
      this.emitStatus();
    });
    this.server.listen(this.port, "127.0.0.1", () => {
      this.listening = true;
      this.error = "";
      this.emitStatus();
    });
    this.heartbeat = setInterval(() => {
      for (const res of this.clients) res.write(": ping\n\n");
    }, HEARTBEAT_MS);
  }

  stop() {
    clearInterval(this.heartbeat);
    for (const res of this.clients) res.end();
    this.clients.clear();
    if (this.server) this.server.close();
    this.server = null;
    this.listening = false;
    this.emitStatus();
  }

  emitStatus() {
    this.emit("status", { listening: this.listening, port: this.port, error: this.error, clients: this.clients.size });
  }

  send(event, data) {
    const chunk = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of this.clients) res.write(chunk);
  }

  handle(req, res) {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/stream") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write("retry: 2000\n\n");
      const init = this.getInitPayload();
      res.write(`event: ${init ? "init" : "stop"}\ndata: ${JSON.stringify(init || {})}\n\n`);
      this.clients.add(res);
      this.emitStatus();
      req.on("close", () => {
        this.clients.delete(res);
        this.emitStatus();
      });
      return;
    }
    const file = FILES[url.pathname];
    if (!file || req.method !== "GET") {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    fs.readFile(path.join(this.staticDir, file[0]), (err, body) => {
      if (err) {
        res.writeHead(500);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": file[1], "Cache-Control": "no-store" });
      res.end(body);
    });
  }
}

module.exports = { ObsServer };
