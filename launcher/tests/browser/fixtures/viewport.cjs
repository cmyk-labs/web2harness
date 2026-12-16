const { app, BrowserWindow, WebContentsView } = require("electron");
const { BrowserHost } = require("../../../electron/browser/browser-host.cjs");
const { BrowserInputGuard } = require("../../../electron/browser/browser-input-guard.cjs");

app.whenReady().then(async () => {
  const window = new BrowserWindow({ width: 1120, height: 760, show: false });
  await window.loadURL("about:blank");
  const view = new WebContentsView();
  window.contentView.addChildView(view);
  await view.webContents.loadURL("about:blank");
  const host = Object.assign(Object.create(BrowserHost.prototype), {
    window, view, boundsReady: true,
    bounds: { x: 280, y: 64, width: 840, height: 656 },
    visible: true, surfaceActive: true, authView: null,
    turnTabs: new Map(), selectedTabId: "second", closedTurnOwners: new Map(),
    state: { zoomFactor: 1 }, userCancelledTurnOwners: new Set(), logger: { info() {}, error: console.error },
    bindShellZoomShortcuts() {}, bindTurnContents() {},
    async initializeTurnTab(tab) {
      await tab.view.webContents.loadURL("about:blank");
      tab.rendererReady = true;
      tab.initializingSurface = false;
    },
    syncPowerSaveBlocker() {}, snapshot() { return {}; }, writeDescriptor() {},
  });
  host.bindWindowVisibility();
  host.inputGuard = new BrowserInputGuard(window, { logger: host.logger });
  await host.inputGuard.ready;
  host.focusRequests = 0;
  const focus = host.inputGuard.focus.bind(host.inputGuard);
  host.inputGuard.focus = () => { host.focusRequests++; focus(); };
  for (const id of ["first", "second"]) {
    const view = new WebContentsView({ webPreferences: { backgroundThrottling: false } });
    const tab = {
      id, view, status: "running", interactionMode: "automatic", rendererReady: false,
      deviceEmulationDirty: true, deviceEmulationViewport: null,
    };
    host.turnTabs.set(id, tab);
    window.contentView.addChildView(view);
    host.presentTurnView(tab, false);
    await view.webContents.loadURL("data:text/html," + encodeURIComponent(`
      <button onclick="document.querySelector('[role=menu]').hidden=false">Models</button>
      <div role="menu" hidden><button role="menuitemradio" aria-checked="false"
        onclick="this.setAttribute('aria-checked','true')">GPT-5.6 Sol</button></div>
      <script>window.resizes=[];addEventListener('resize',()=>{
        resizes.push([innerWidth,innerHeight]);document.querySelector('[role=menu]').hidden=true;
      });</script>`) + "#" + id);
    tab.rendererReady = true;
  }
  window.showInactive();
  host.syncViewVisibility();
  global.viewportFixture = host;
});
