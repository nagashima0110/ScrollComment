"use strict";

const { app, BrowserWindow, ipcMain, screen } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const QRCode = require("qrcode");

const isMac = process.platform === "darwin";
const appConfig = readJson(path.join(__dirname, "..", "config.json"), {});

const DEFAULT_SETTINGS = {
  serverUrl: appConfig.defaultServerUrl || "http://localhost:8787",
  eventId: "",
  eventName: "",
  displayIds: [],
  qrCorner: "bottom-right", // top-left | top-right | bottom-left | bottom-right
  qrSize: 180,
  fontSize: 48,
  durationSec: 7,
  opacity: 1,
};

let settings = { ...DEFAULT_SETTINGS };
let controlWin = null;
/** displayId -> BrowserWindow */
const overlays = new Map();
/** displayId -> { connected, received } */
const overlayStatus = new Map();
let paused = false;
let topmostTimer = null;

// ---------- 設定の保存と読み込み ----------

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function settingsPath() {
  return path.join(app.getPath("userData"), "settings.json");
}

function loadSettings() {
  settings = { ...DEFAULT_SETTINGS, ...readJson(settingsPath(), {}) };
}

function saveSettings() {
  try {
    fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
    fs.writeFileSync(settingsPath(), JSON.stringify(settings, null, 2));
  } catch (err) {
    console.error("設定を保存できませんでした", err);
  }
}

function normalizedServerUrl() {
  return String(settings.serverUrl || "").trim().replace(/\/+$/, "");
}

function postUrl() {
  return `${normalizedServerUrl()}/e/${settings.eventId}`;
}

function overlaySettings() {
  const { qrCorner, qrSize, fontSize, durationSec, opacity } = settings;
  return { qrCorner, qrSize, fontSize, durationSec, opacity };
}

// ---------- 画面（ディスプレイ）の一覧 ----------

function listDisplays() {
  const primaryId = screen.getPrimaryDisplay().id;
  return screen.getAllDisplays().map((d, i) => ({
    id: d.id,
    index: i + 1,
    label: d.label || `画面 ${i + 1}`,
    width: Math.round(d.bounds.width * d.scaleFactor),
    height: Math.round(d.bounds.height * d.scaleFactor),
    bounds: d.bounds,
    primary: d.id === primaryId,
  }));
}

// ---------- サーバーとの通信 ----------

async function api(method, pathname, body) {
  const base = normalizedServerUrl();
  if (!/^https?:\/\//.test(base)) throw new Error("サーバー URL が正しくありません");
  let res;
  try {
    res = await fetch(base + pathname, {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new Error("サーバーにつながりません。サーバー URL とネットワークを確認してください");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `エラー (${res.status})`);
  return data;
}

// ---------- 設定画面 ----------

function createControlWindow() {
  controlWin = new BrowserWindow({
    width: 520,
    height: 860,
    minWidth: 440,
    minHeight: 600,
    title: "ScrollComment",
    backgroundColor: "#f4f5f7",
    webPreferences: {
      preload: path.join(__dirname, "preload-control.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  controlWin.setMenuBarVisibility(false);
  controlWin.loadFile(path.join(__dirname, "control.html"));
  controlWin.on("closed", () => {
    controlWin = null;
    // 設定画面を閉じたらアプリを終える（オーバーレイだけが残って操作できなくなるのを防ぐ）
    app.quit();
  });
}

function sendToControl(channel, payload) {
  if (controlWin && !controlWin.isDestroyed()) controlWin.webContents.send(channel, payload);
}

function broadcastStatus() {
  const list = [...overlayStatus.entries()].map(([displayId, s]) => ({ displayId, ...s }));
  sendToControl("overlay:status", { running: overlays.size > 0, paused, overlays: list });
}

// ---------- オーバーレイ ----------

function createOverlay(display, initPayload) {
  const { bounds } = display;
  const win = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    enableLargerThanScreen: true,
    webPreferences: {
      preload: path.join(__dirname, "preload-overlay.js"),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  // クリックやキー操作は下のアプリ（PowerPoint など）にそのまま届ける
  win.setIgnoreMouseEvents(true);
  win.setAlwaysOnTop(true, "screen-saver");
  // Mac: 全画面のスライドショー（別スペース）の上にも出す
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  win.loadFile(path.join(__dirname, "overlay.html"));

  win.webContents.once("did-finish-load", () => {
    win.webContents.send("overlay:init", { ...initPayload, displayId: display.id });
    win.showInactive();
    // 拡大率の違う画面をまたぐとサイズがずれることがあるので、表示後にもう一度合わせる
    win.setBounds(bounds);
  });

  win.on("closed", () => {
    overlays.delete(display.id);
    overlayStatus.delete(display.id);
    broadcastStatus();
  });

  overlays.set(display.id, win);
  overlayStatus.set(display.id, { connected: false, received: 0 });
  return win;
}

async function startOverlays() {
  if (!/^\d{6}$/.test(settings.eventId)) throw new Error("先にイベントを作るか、イベント ID を確認してください");
  const displays = screen.getAllDisplays().filter((d) => settings.displayIds.includes(d.id));
  if (displays.length === 0) throw new Error("コメントを流す画面を選んでください");

  stopOverlays();
  paused = false;
  const url = postUrl();
  const qrDataUrl = await QRCode.toDataURL(url, { margin: 1, width: 512, errorCorrectionLevel: "M" });
  const initPayload = {
    serverUrl: normalizedServerUrl(),
    eventId: settings.eventId,
    eventName: settings.eventName,
    postUrl: url,
    qrDataUrl,
    settings: overlaySettings(),
  };
  for (const d of displays) createOverlay(d, initPayload);

  // 他のアプリが最前面を取った場合に備えて、定期的に最前面へ戻す
  clearInterval(topmostTimer);
  topmostTimer = setInterval(() => {
    for (const win of overlays.values()) {
      if (win.isDestroyed()) continue;
      win.setAlwaysOnTop(true, "screen-saver");
      if (!isMac) win.moveTop();
    }
  }, 3000);

  broadcastStatus();
}

function stopOverlays() {
  clearInterval(topmostTimer);
  topmostTimer = null;
  for (const win of [...overlays.values()]) {
    if (!win.isDestroyed()) win.destroy();
  }
  overlays.clear();
  overlayStatus.clear();
  paused = false;
  broadcastStatus();
}

function sendToOverlays(channel, payload) {
  for (const win of overlays.values()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload);
  }
}

/** 各画面に大きく番号を出して、どれが何番か分かるようにする */
function identifyDisplays() {
  for (const d of listDisplays()) {
    const w = new BrowserWindow({
      x: d.bounds.x + Math.round(d.bounds.width / 2) - 150,
      y: d.bounds.y + Math.round(d.bounds.height / 2) - 150,
      width: 300,
      height: 300,
      frame: false,
      transparent: true,
      focusable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      resizable: false,
      show: false,
      webPreferences: { contextIsolation: true },
    });
    w.setAlwaysOnTop(true, "screen-saver");
    w.setIgnoreMouseEvents(true);
    const html = `<html><body style="margin:0;display:flex;align-items:center;justify-content:center;height:100vh;
      background:rgba(37,99,235,.92);color:#fff;font:700 180px system-ui;border-radius:32px">${d.index}</body></html>`;
    w.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html));
    w.once("ready-to-show", () => w.showInactive());
    setTimeout(() => !w.isDestroyed() && w.destroy(), 2500);
  }
}

// ---------- IPC ----------

function registerIpc() {
  ipcMain.handle("settings:get", () => settings);

  ipcMain.handle("settings:set", (_e, patch) => {
    settings = { ...settings, ...patch };
    saveSettings();
    sendToOverlays("overlay:settings", overlaySettings());
    return settings;
  });

  ipcMain.handle("displays:list", () => listDisplays());
  ipcMain.handle("displays:identify", () => identifyDisplays());

  ipcMain.handle("event:create", async (_e, name) => {
    const data = await api("POST", "/api/events", { name });
    settings = { ...settings, eventId: data.id, eventName: data.name };
    saveSettings();
    return data;
  });

  ipcMain.handle("event:lookup", async (_e, id) => {
    const data = await api("GET", `/api/events/${encodeURIComponent(id)}`);
    settings = { ...settings, eventId: data.id, eventName: data.name };
    saveSettings();
    return data;
  });

  ipcMain.handle("event:postUrl", () => (settings.eventId ? postUrl() : ""));

  ipcMain.handle("overlay:start", () => startOverlays());
  ipcMain.handle("overlay:stop", () => stopOverlays());
  ipcMain.handle("overlay:pause", (_e, value) => {
    paused = Boolean(value);
    sendToOverlays("overlay:command", { type: paused ? "pause" : "resume" });
    broadcastStatus();
  });
  ipcMain.handle("overlay:clear", () => sendToOverlays("overlay:command", { type: "clear" }));
  ipcMain.handle("overlay:test", () => sendToOverlays("overlay:command", { type: "test" }));

  // オーバーレイ → 設定画面への状態通知
  ipcMain.on("overlay:report", (_e, report) => {
    if (!overlayStatus.has(report.displayId)) return;
    overlayStatus.set(report.displayId, { connected: report.connected, received: report.received });
    broadcastStatus();
  });
}

// ---------- 動作確認用（npm run selftest） ----------

async function runSelfTest() {
  const outDir = process.cwd();
  const primary = screen.getPrimaryDisplay();
  settings.displayIds = [primary.id];
  const eventArg = process.argv.find((a) => a.startsWith("--event="));
  if (eventArg) settings.eventId = eventArg.split("=")[1];
  if (!/^\d{6}$/.test(settings.eventId)) settings.eventId = "000000";
  await startOverlays();
  const win = overlays.get(primary.id);
  await new Promise((r) => setTimeout(r, 1500));
  sendToOverlays("overlay:command", { type: "test" });
  await new Promise((r) => setTimeout(r, 3500));
  const image = await win.webContents.capturePage();
  const file = path.join(outDir, `selftest-${Date.now()}.png`);
  fs.writeFileSync(file, image.toPNG());
  console.log("SELFTEST_CAPTURE", file);
  console.log("SELFTEST_STATUS", JSON.stringify([...overlayStatus.values()]));
  app.quit();
}

// ---------- 起動 ----------

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (controlWin) {
      if (controlWin.isMinimized()) controlWin.restore();
      controlWin.focus();
    }
  });

  app.whenReady().then(() => {
    loadSettings();
    registerIpc();

    screen.on("display-removed", (_e, display) => {
      const win = overlays.get(display.id);
      if (win && !win.isDestroyed()) win.destroy();
      sendToControl("displays:changed");
    });
    screen.on("display-added", () => sendToControl("displays:changed"));
    screen.on("display-metrics-changed", (_e, display) => {
      const win = overlays.get(display.id);
      if (win && !win.isDestroyed()) win.setBounds(display.bounds);
      sendToControl("displays:changed");
    });

    if (process.argv.includes("--selftest-control")) {
      // 設定画面の見た目を確かめる（画像を書き出して終了）
      createControlWindow();
      controlWin.webContents.once("did-finish-load", () => {
        setTimeout(async () => {
          const wc = controlWin.webContents;
          const image = await wc.capturePage();
          const file = path.join(process.cwd(), `selftest-control-${Date.now()}.png`);
          fs.writeFileSync(file, image.toPNG());
          console.log("SELFTEST_CAPTURE", file);
          // 画面の操作を通しで試す: イベント作成 → 1番目の画面を選ぶ → 表示開始 → 状態を読む → 終了
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          const js = (code) => wc.executeJavaScript(code);
          await js(`document.getElementById("event-name").value = "自動テスト";
            document.getElementById("create-form").requestSubmit();`);
          await wait(1500);
          console.log("SELFTEST_EVENT_MSG", await js(`document.getElementById("event-msg").textContent`));
          await js(`(() => { const cb = document.querySelector("#displays input"); if (!cb.checked) cb.click(); })()`);
          await wait(300);
          await js(`document.getElementById("start").click()`);
          await wait(3000);
          await js(`document.getElementById("test").click()`);
          await wait(1000);
          console.log("SELFTEST_RUN_MSG", await js(`document.getElementById("run-msg").textContent`));
          console.log("SELFTEST_PILL", await js(`document.getElementById("conn").textContent`));
          console.log("SELFTEST_STATS", await js(`document.getElementById("stats").textContent`));
          await js(`document.getElementById("stop").click()`);
          await wait(500);
          console.log("SELFTEST_AFTER_STOP", await js(`document.getElementById("conn").textContent`), overlays.size);
          app.quit();
        }, 1500);
      });
      return;
    }

    if (process.argv.includes("--selftest")) {
      runSelfTest().catch((err) => {
        console.error("SELFTEST_ERROR", err);
        app.exit(1);
      });
      return;
    }

    createControlWindow();
  });

  app.on("window-all-closed", () => app.quit());
}
