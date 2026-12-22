"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("sc", {
  getSettings: () => ipcRenderer.invoke("settings:get"),
  version: () => ipcRenderer.invoke("app:version"),
  setSettings: (patch) => ipcRenderer.invoke("settings:set", patch),
  setXToken: (token) => ipcRenderer.invoke("x:setToken", token),
  listDisplays: () => ipcRenderer.invoke("displays:list"),
  identifyDisplays: () => ipcRenderer.invoke("displays:identify"),
  createEvent: (name) => ipcRenderer.invoke("event:create", name),
  lookupEvent: (id) => ipcRenderer.invoke("event:lookup", id),
  clearEvent: () => ipcRenderer.invoke("event:clear"),
  postUrl: () => ipcRenderer.invoke("event:postUrl"),
  getStatus: () => ipcRenderer.invoke("status:get"),
  start: () => ipcRenderer.invoke("overlay:start"),
  stop: () => ipcRenderer.invoke("overlay:stop"),
  pause: (value) => ipcRenderer.invoke("overlay:pause", value),
  clear: () => ipcRenderer.invoke("overlay:clear"),
  test: () => ipcRenderer.invoke("overlay:test"),
  copy: (text) => ipcRenderer.invoke("clipboard:write", text),
  onStatus: (fn) => ipcRenderer.on("app:status", (_e, s) => fn(s)),
  onDisplaysChanged: (fn) => ipcRenderer.on("displays:changed", () => fn()),
});
