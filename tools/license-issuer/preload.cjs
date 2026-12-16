const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("issuer", Object.fromEntries(
  ["select-key", "initialize", "preview", "issue", "copy", "save", "copy-device-command"].map(name => [name, input => ipcRenderer.invoke(`issuer:${name}`, input)])
));
