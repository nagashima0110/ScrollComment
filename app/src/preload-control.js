"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("sc", {
  getSettings: () => ipcRenderer.invoke("settings:get"),
  setSettings: (patch) => ipcRenderer.invoke("settings:set", patch),
  listDisplays: () => ipcRenderer.invoke("displays:list"),
  identifyDisplays: () => ipcRenderer.invoke("displays:identify"),
  createEvent: (name) => ipcRenderer.invoke("event:create", name),
  lookupEvent: (id) => ipcRenderer.invoke("event:lookup", id),
  postUrl: () => ipcRenderer.invoke("event:postUrl"),
  start: () => ipcRenderer.invoke("overlay:start"),
  stop: () => ipcRenderer.invoke("overlay:stop"),
  pause: (value) => ipcRenderer.invoke("overlay:pause", value),
  clear: () => ipcRenderer.invoke("overlay:clear"),
  test: () => ipcRenderer.invoke("overlay:test"),
  onStatus: (fn) => ipcRenderer.on("overlay:status", (_e, s) => fn(s)),
  onDisplaysChanged: (fn) => ipcRenderer.on("displays:changed", () => fn()),
});
