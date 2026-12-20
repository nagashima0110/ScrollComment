"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("overlayBridge", {
  onInit: (fn) => ipcRenderer.on("overlay:init", (_e, p) => fn(p)),
  onSettings: (fn) => ipcRenderer.on("overlay:settings", (_e, s) => fn(s)),
  onCommand: (fn) => ipcRenderer.on("overlay:command", (_e, c) => fn(c)),
  report: (status) => ipcRenderer.send("overlay:report", status),
});
