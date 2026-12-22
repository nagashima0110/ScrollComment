"use strict";

const { app, BrowserWindow, ipcMain, screen, clipboard, safeStorage } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const QRCode = require("qrcode");
const { VenueSource } = require("./sources/venue");
const { TwitchSource, normalizeChannel } = require("./sources/twitch");
const { XSource, normalizeHashtags } = require("./sources/x");
const { ObsServer } = require("./obs-server");

const isMac = process.platform === "darwin";
const appConfig = readJson(path.join(__dirname, "..", "config.json"), {});

const DEFAULT_TWITCH_IGNORE = "nightbot, streamelements, streamlabs, moobot, fossabot, wizebot, soundalerts, sery_bot, kofistreambot";

const DEFAULT_SETTINGS = {
  // 配布版は config.json に書いたサーバー URL を使う。空なら設定画面で入力してもらう（開発中はローカルサーバー）
  serverUrl: appConfig.defaultServerUrl || (app.isPackaged ? "" : "http://localhost:8787"),
  eventId: "",
  eventName: "",
  displayIds: [],
  qrCorner: "bottom-right", // top-left | top-right | bottom-left | bottom-right
  qrSize: 180,
  fontSize: 48,
  durationSec: 7,
  opacity: 1,
  allowFixed: true,
  fixedSec: 3,
  // Twitch
  twitchEnabled: false,
  twitchChannel: "",
  twitchShowName: true,
  twitchMaxPerSec: 5,
  twitchIgnoreUsers: DEFAULT_TWITCH_IGNORE,
  twitchIgnoreCommands: true,
  // X（旧 Twitter）のハッシュタグ
  xEnabled: false,
  xHashtags: "",
  xShowName: true,
  xIntervalSec: 15,
  xSkipLinks: true,
  xHideTags: true,
  xNgWords: "",
  // Bearer Token。OS の仕組み（Windows: DPAPI、Mac: キーチェーン）で暗号化して保存し、設定画面には渡さない
  xTokenData: "",
  xTokenEncrypted: false,
  // OBS
  obsEnabled: true,
  obsPort: 17345,
  obsShowQr: false,
};

/** 表示に関わる設定（変えるとオーバーレイと OBS にすぐ反映する） */
const VIEW_KEYS = [
  "qrCorner",
  "qrSize",
  "fontSize",
  "durationSec",
  "opacity",
  "allowFixed",
  "fixedSec",
  "twitchShowName",
  "xShowName",
  "obsShowQr",
];
/** 変えると Twitch の接続をやり直す設定 */
const TWITCH_KEYS = ["twitchEnabled", "twitchChannel", "twitchIgnoreUsers", "twitchIgnoreCommands"];
/** 変えると X の取り込みをやり直す設定 */
const X_KEYS = ["xEnabled", "xHashtags", "xShowName", "xSkipLinks", "xHideTags", "xNgWords", "xTokenData"];
/** 設定画面から書き換えさせない設定 */
const PRIVATE_KEYS = ["xTokenData", "xTokenEncrypted"];

let settings = { ...DEFAULT_SETTINGS };
let controlWin = null;
/** displayId -> BrowserWindow */
const overlays = new Map();
let topmostTimer = null;

let running = false;
let paused = false;
/** 表示中のイベント情報（オーバーレイと OBS に最初に送る内容）。停止中は null */
let initPayload = null;
let venue = null;
let twitch = null;
let xSource = null;
let obs = null;
let obsStatus = { listening: false, port: 0, error: "", clients: 0 };
const received = { venue: 0, twitch: 0, x: 0 };
let twitchBucket = { second: 0, count: 0 };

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

function hasEvent() {
  return /^\d{6}$/.test(settings.eventId);
}

function twitchConfigured() {
  return settings.twitchEnabled && /^[a-z0-9_]{1,25}$/.test(normalizeChannel(settings.twitchChannel));
}

function getXToken() {
  if (process.env.SC_X_TOKEN && !app.isPackaged) return process.env.SC_X_TOKEN;
  if (!settings.xTokenData) return "";
  if (!settings.xTokenEncrypted) return Buffer.from(settings.xTokenData, "base64").toString("utf8");
  try {
    return safeStorage.decryptString(Buffer.from(settings.xTokenData, "base64"));
  } catch {
    // 別の PC からコピーした設定などで読めないときは、入れ直してもらう
    return "";
  }
}

function setXToken(token) {
  const value = String(token || "")
    .trim()
    .replace(/^Bearer\s+/i, "");
  if (!value) {
    settings = { ...settings, xTokenData: "", xTokenEncrypted: false };
  } else if (safeStorage.isEncryptionAvailable()) {
    settings = { ...settings, xTokenData: safeStorage.encryptString(value).toString("base64"), xTokenEncrypted: true };
  } else {
    settings = { ...settings, xTokenData: Buffer.from(value, "utf8").toString("base64"), xTokenEncrypted: false };
  }
  saveSettings();
}

function xConfigured() {
  return settings.xEnabled && Boolean(getXToken()) && normalizeHashtags(settings.xHashtags).length > 0;
}

/** 設定画面に渡す設定（トークンそのものは渡さない） */
function publicSettings() {
  const pub = { ...settings, xHasToken: Boolean(getXToken()) };
  for (const k of PRIVATE_KEYS) delete pub[k];
  return pub;
}

function postUrl() {
  return `${normalizedServerUrl()}/e/${settings.eventId}`;
}

function viewSettings() {
  return Object.fromEntries(VIEW_KEYS.map((k) => [k, settings[k]]));
}

function obsUrl() {
  return `http://127.0.0.1:${settings.obsPort}/`;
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
  if (!base) throw new Error("サーバー URL が設定されていません。画面下の「詳細設定」で入力してください");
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
    width: 540,
    height: 900,
    minWidth: 460,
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

function currentStatus() {
  return {
    running,
    paused,
    displays: overlays.size,
    venue: venue ? { enabled: true, connected: venue.connected } : { enabled: false, connected: false },
    twitch: twitch ? { enabled: true, status: twitch.status, channel: twitch.channel } : { enabled: false, status: "disconnected", channel: "" },
    x: xSource
      ? {
          enabled: true,
          status: xSource.status,
          detail: xSource.detail,
          hashtags: xSource.hashtagLabel,
          reads: { ...xSource.reads },
          cost: xSource.estimatedCost,
        }
      : { enabled: false, status: "disconnected", detail: "", hashtags: "", reads: { posts: 0, users: 0 }, cost: 0 },
    received: { ...received },
    obs: { ...obsStatus, enabled: settings.obsEnabled, url: obsUrl() },
  };
}

let statusTimer = null;
/** 状態の通知はまとめて送る（コメントが多いときに設定画面が重くならないように） */
function broadcastStatus() {
  if (statusTimer) return;
  statusTimer = setTimeout(() => {
    statusTimer = null;
    const status = currentStatus();
    sendToControl("app:status", status);
    sendToOverlays("overlay:connection", { venue: status.venue.enabled ? status.venue.connected : null });
  }, 150);
}

// ---------- オーバーレイ ----------

function createOverlay(display) {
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
    win.webContents.send("overlay:init", { ...initPayload, mode: "window" });
    win.showInactive();
    // 拡大率の違う画面をまたぐとサイズがずれることがあるので、表示後にもう一度合わせる
    win.setBounds(bounds);
    broadcastStatus();
  });

  win.on("closed", () => {
    overlays.delete(display.id);
    broadcastStatus();
  });

  overlays.set(display.id, win);
  return win;
}

function sendToOverlays(channel, payload) {
  for (const win of overlays.values()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload);
  }
}

// ---------- コメントの受信と配信 ----------

/** Twitch のコメントは1秒あたりの上限を超えたら捨てる（人気チャンネルで画面が埋まらないように） */
function allowTwitch() {
  const sec = Math.floor(Date.now() / 1000);
  if (twitchBucket.second !== sec) twitchBucket = { second: sec, count: 0 };
  if (twitchBucket.count >= settings.twitchMaxPerSec) return false;
  twitchBucket.count++;
  return true;
}

function dispatch(comment) {
  if (!running || paused) return;
  if (comment.source === "twitch" && !comment.test && !allowTwitch()) return;
  if (!comment.test) received[comment.source]++;
  sendToOverlays("overlay:comment", comment);
  if (obs) obs.send("comment", comment);
  broadcastStatus();
}

function startTwitch() {
  stopTwitch();
  if (!twitchConfigured()) return;
  twitch = new TwitchSource({
    channel: settings.twitchChannel,
    ignoreUsers: String(settings.twitchIgnoreUsers || "").split(/[,\s]+/),
    ignoreCommands: settings.twitchIgnoreCommands,
  });
  twitch.on("comment", dispatch);
  twitch.on("status", broadcastStatus);
  twitch.start();
}

function startX() {
  // 同じハッシュタグなら、読み取り済みの続きから取る（同じ投稿を二重に読んで料金がかからないように）
  const resume =
    xSource && xSource.hashtagLabel === normalizeHashtags(settings.xHashtags).map((t) => `#${t}`).join(" ")
      ? { sinceId: xSource.sinceId, reads: xSource.reads }
      : null;
  stopX();
  if (!xConfigured()) return;
  xSource = new XSource({
    token: getXToken(),
    hashtags: settings.xHashtags,
    intervalSec: settings.xIntervalSec,
    showName: settings.xShowName,
    skipLinks: settings.xSkipLinks,
    hideTags: settings.xHideTags,
    ngWords: String(settings.xNgWords || "").split(/[,、，\n]+/),
  });
  xSource.on("comment", dispatch);
  xSource.on("status", broadcastStatus);
  xSource.start(resume);
}

function stopX() {
  if (!xSource) return;
  xSource.removeAllListeners();
  xSource.stop();
  xSource = null;
}

function stopTwitch() {
  if (!twitch) return;
  twitch.removeAllListeners();
  twitch.stop();
  twitch = null;
}

async function start() {
  const useVenue = hasEvent();
  const useTwitch = twitchConfigured();
  const useX = xConfigured();
  if (!useVenue && !useTwitch && !useX) {
    throw new Error("先にイベントを作るか、Twitch のチャンネル名か X のハッシュタグを設定してください");
  }
  const displays = screen.getAllDisplays().filter((d) => settings.displayIds.includes(d.id));
  if (displays.length === 0 && !settings.obsEnabled) {
    throw new Error("コメントを流す画面を選ぶか、OBS 用の画面を有効にしてください");
  }

  stop();
  paused = false;
  received.venue = 0;
  received.twitch = 0;
  received.x = 0;

  initPayload = {
    eventId: useVenue ? settings.eventId : "",
    eventName: useVenue ? settings.eventName : "",
    postUrl: useVenue ? postUrl() : "",
    qrDataUrl: useVenue ? await QRCode.toDataURL(postUrl(), { margin: 1, width: 512, errorCorrectionLevel: "M" }) : "",
    settings: viewSettings(),
  };
  running = true;

  if (useVenue) {
    venue = new VenueSource({ serverUrl: normalizedServerUrl(), eventId: settings.eventId });
    venue.on("comment", dispatch);
    venue.on("status", broadcastStatus);
    venue.start();
  }
  if (useTwitch) startTwitch();
  if (useX) startX();

  for (const d of displays) createOverlay(d);
  if (obs) obs.send("init", { ...initPayload, mode: "obs" });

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

function stop() {
  clearInterval(topmostTimer);
  topmostTimer = null;
  if (venue) {
    venue.removeAllListeners();
    venue.stop();
    venue = null;
  }
  stopTwitch();
  stopX();
  for (const win of [...overlays.values()]) {
    if (!win.isDestroyed()) win.destroy();
  }
  overlays.clear();
  running = false;
  paused = false;
  initPayload = null;
  if (obs) obs.send("stop", {});
  broadcastStatus();
}

// ---------- テスト表示 ----------

const SAMPLES = [
  ["こんにちは！", "white", "venue"],
  ["見えてますか〜", "yellow", "venue"],
  ["8888888888", "white", "venue"],
  ["配信から見てます！", "white", "twitch", "PurpleFan"],
  ["すごい", "red", "venue"],
  ["なるほど、そういうことか", "cyan", "venue"],
  ["音声クリアです", "white", "twitch", "たなか_live"],
  ["スライドの文字がちょっと小さいかも", "white", "venue"],
  ["wwwwwww", "green", "venue"],
  ["質問です！後でもう一度説明してほしいです", "orange", "venue"],
  ["GG", "white", "twitch", "night_owl"],
  ["ディスコボール最高！", "white", "x", "BCS"],
  ["次回も楽しみ", "white", "x", "よーこ氏"],
  ["わかりやすい！", "purple", "venue"],
  ["長いコメントのテストです。180文字まで投稿できます。どのコメントも同じ時間で画面を横切るので、長いコメントほど速く流れます（ニコニコ動画と同じ）。", "white", "venue"],
  ["上に固定されるコメント", "yellow", "venue", undefined, "top"],
  ["下に固定されるコメント", "cyan", "venue", undefined, "bottom"],
];

function runTest() {
  SAMPLES.forEach(([text, color, source, author, position], i) => {
    setTimeout(() => {
      dispatch({ id: `test-${Date.now()}-${i}`, text, color, source, author, position, test: true });
    }, i * 180);
  });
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

// ---------- OBS ----------

function startObsServer() {
  stopObsServer();
  if (!settings.obsEnabled) return;
  obs = new ObsServer({
    port: settings.obsPort,
    staticDir: __dirname,
    getInitPayload: () => (initPayload ? { ...initPayload, mode: "obs" } : null),
  });
  obs.on("status", (s) => {
    obsStatus = s;
    broadcastStatus();
  });
  obs.start();
}

function stopObsServer() {
  if (!obs) return;
  obs.removeAllListeners();
  obs.stop();
  obs = null;
  obsStatus = { listening: false, port: 0, error: "", clients: 0 };
}

// ---------- IPC ----------

function registerIpc() {
  ipcMain.handle("settings:get", () => publicSettings());
  ipcMain.handle("x:setToken", (_e, token) => {
    setXToken(token);
    if (running) startX();
    broadcastStatus();
    return publicSettings();
  });
  ipcMain.handle("app:version", () => app.getVersion());

  ipcMain.handle("settings:set", (_e, rawPatch) => {
    const patch = { ...rawPatch };
    for (const k of [...PRIVATE_KEYS, "xHasToken"]) delete patch[k];
    const before = settings;
    settings = { ...settings, ...patch };
    if (patch.twitchChannel !== undefined) settings.twitchChannel = normalizeChannel(patch.twitchChannel);
    saveSettings();
    const changed = (keys) => keys.some((k) => before[k] !== settings[k]);

    if (changed(VIEW_KEYS)) {
      const view = viewSettings();
      if (initPayload) initPayload.settings = view;
      sendToOverlays("overlay:settings", view);
      if (obs) obs.send("settings", view);
    }
    if (running && changed(TWITCH_KEYS)) startTwitch();
    if (running && changed(X_KEYS)) startX();
    else if (xSource && changed(["xIntervalSec"])) xSource.intervalMs = Math.max(10, settings.xIntervalSec) * 1000;
    if (changed(["obsEnabled", "obsPort"])) startObsServer();
    broadcastStatus();
    return publicSettings();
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

  ipcMain.handle("event:clear", () => {
    settings = { ...settings, eventId: "", eventName: "" };
    saveSettings();
    return settings;
  });

  ipcMain.handle("event:postUrl", () => (hasEvent() ? postUrl() : ""));
  ipcMain.handle("status:get", () => currentStatus());

  ipcMain.handle("overlay:start", () => start());
  ipcMain.handle("overlay:stop", () => stop());
  ipcMain.handle("overlay:pause", (_e, value) => {
    paused = Boolean(value);
    broadcastStatus();
  });
  ipcMain.handle("overlay:clear", () => {
    sendToOverlays("overlay:command", { type: "clear" });
    if (obs) obs.send("command", { type: "clear" });
  });
  ipcMain.handle("overlay:test", () => runTest());
  ipcMain.handle("clipboard:write", (_e, text) => clipboard.writeText(String(text)));
}

// ---------- 動作確認用 ----------

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** npm run selftest -- --event=123456 --twitch=channel : メイン画面に表示してテスト表示し、画像を書き出して終了 */
async function runSelfTest() {
  const primary = screen.getPrimaryDisplay();
  settings.displayIds = [primary.id];
  const arg = (name) => (process.argv.find((a) => a.startsWith(`--${name}=`)) || "").split("=")[1];
  settings.eventId = arg("event") || "";
  if (arg("twitch")) {
    settings.twitchEnabled = true;
    settings.twitchChannel = arg("twitch");
  } else {
    settings.twitchEnabled = false;
  }
  // --x=ハッシュタグ：X の取り込みも試す（トークンは環境変数 SC_X_TOKEN、接続先は SC_X_API_BASE で差し替え）
  settings.xEnabled = Boolean(arg("x"));
  if (arg("x")) settings.xHashtags = decodeURIComponent(arg("x"));
  if (arg("xinterval")) settings.xIntervalSec = Number(arg("xinterval"));
  if (!settings.eventId && !settings.twitchEnabled && !settings.xEnabled) settings.eventId = "000000";
  startObsServer();
  await start();
  // --hold=ミリ秒：テスト表示の前に待つ（その間に OBS 用のページを開いて確かめられる）
  await wait(Number(arg("hold")) || (arg("twitch") || arg("x") ? 9000 : 1500));
  runTest();
  await wait(3500);
  const win = overlays.get(primary.id);
  const image = await win.webContents.capturePage();
  const file = path.join(process.cwd(), `selftest-${Date.now()}.png`);
  fs.writeFileSync(file, image.toPNG());
  console.log("SELFTEST_CAPTURE", file);
  console.log("SELFTEST_STATUS", JSON.stringify(currentStatus()));
  app.quit();
}

/** 設定画面の見た目と、イベント作成 → 表示開始 → 終了までの操作を通しで試す */
function runControlSelfTest() {
  createControlWindow();
  const wc = controlWin.webContents;
  wc.once("did-finish-load", async () => {
    await wait(1500);
    const image = await wc.capturePage();
    const file = path.join(process.cwd(), `selftest-control-${Date.now()}.png`);
    fs.writeFileSync(file, image.toPNG());
    console.log("SELFTEST_CAPTURE", file);
    const js = (code) => wc.executeJavaScript(code);
    // Twitch と OBS の欄も撮る
    await js(`(() => { document.getElementById("twitchEnabled").closest("section").scrollIntoView(); window.scrollBy(0, -64); })()`);
    await wait(300);
    const file2 = path.join(process.cwd(), `selftest-control-2-${Date.now()}.png`);
    fs.writeFileSync(file2, (await wc.capturePage()).toPNG());
    console.log("SELFTEST_CAPTURE", file2);
    // X の欄：トークンを保存すると「保存済み」になり、消すと元に戻るか
    // 前の欄を一時的に隠して、X の欄を画面の上に出して撮る
    await js(`(() => { const sec = document.getElementById("xEnabled").closest("section"); let p = sec.previousElementSibling; while (p) { if (p.tagName === "SECTION") p.style.display = "none"; p = p.previousElementSibling; } })()`);
    await js(`document.getElementById("xToken").value = "selftest-token"; document.getElementById("save-x-token").click();`);
    await wait(500);
    const file3 = path.join(process.cwd(), `selftest-control-3-${Date.now()}.png`);
    fs.writeFileSync(file3, (await wc.capturePage()).toPNG());
    console.log("SELFTEST_CAPTURE", file3);
    console.log("SELFTEST_X_TOKEN", getXToken() === "selftest-token", settings.xTokenEncrypted, String(settings.xTokenData).includes("selftest"));
    await js(`document.getElementById("clear-x-token").click()`);
    await wait(300);
    console.log("SELFTEST_X_CLEARED", getXToken() === "", await js(`document.getElementById("x-token-state").textContent`));
    await js(`document.querySelectorAll("section").forEach((sec) => { sec.style.display = ""; })`);
    await js(`window.scrollTo(0, 0)`);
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
  });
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

    if (process.argv.includes("--selftest")) {
      runSelfTest().catch((err) => {
        console.error("SELFTEST_ERROR", err);
        app.exit(1);
      });
      return;
    }

    startObsServer();
    if (process.argv.includes("--selftest-control")) {
      runControlSelfTest();
      return;
    }
    createControlWindow();
  });

  app.on("window-all-closed", () => app.quit());
  app.on("before-quit", () => {
    stop();
    stopObsServer();
  });
}
