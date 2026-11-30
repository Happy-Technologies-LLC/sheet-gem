import { app, BrowserWindow, ipcMain, dialog, utilityProcess, shell } from "electron";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";

const dir = path.dirname(fileURLToPath(import.meta.url));
let win, worker, inspector, lastPdf;

function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 860, minWidth: 940, minHeight: 620, title: "Sheet Gem | Jewels by Juls", backgroundColor: "#FEF2B8",
    // Blend the title bar into the app: macOS keeps its traffic lights over the panel, Windows keeps its caption buttons.
    titleBarStyle: "hidden", trafficLightPosition: { x: 16, y: 14 },
    ...(process.platform === "darwin" ? {} : { titleBarOverlay: { color: "#FEF2B8", symbolColor: "#565656", height: 34 } }),
    webPreferences: { preload: path.join(dir, "preload.cjs"), contextIsolation: true, sandbox: true },
  });
  if (process.env.VITE_DEV) win.loadURL("http://localhost:5173");
  else win.loadFile(path.join(dir, "../dist/index.html"));
}

ipcMain.handle("pick-pdf", async () => {
  const r = await dialog.showOpenDialog(win, { properties: ["openFile"], filters: [{ name: "Pattern PDF", extensions: ["pdf"] }] });
  return r.canceled ? null : r.filePaths[0];
});

// Our own kills must read as "Cancelled", not as a crash, whatever exit code the platform reports.
const stop = w => { if (w) { w.cancelled = true; w.kill(); } };
// One utility process per job; resolves with the first `done` message's payload via `pick`, forwarding logs to the window.
function job(w, msg, doneType, pick) {
  return new Promise((resolve, reject) => {
    let settled = false;
    w.on("message", m => {
      if (m.type === "log") win.webContents.send("log", m.text);
      else if (m.type === doneType) { settled = true; resolve(pick(m)); w.kill(); }
      else if (m.type === "error") { settled = true; reject(new Error(m.message)); w.kill(); }
    });
    w.on("exit", code => { if (!settled) reject(new Error(w.cancelled || code === 0 ? "Cancelled" : `Processing stopped unexpectedly (code ${code})`)); });
    w.postMessage(msg);
  });
}
const fork = () => utilityProcess.fork(path.join(dir, "worker.js"), [], { serviceName: "Sheet Gem worker" });

ipcMain.handle("run", (_e, { file, opts }) => {
  stop(worker);
  const out = path.join(os.tmpdir(), `sheet-gem-${Date.now()}.pdf`);
  return job((worker = fork()), { kind: "tile", file, opts, out }, "done", m => { lastPdf = m.pdfPath; return { report: m.report, previews: m.previews }; });
});

// Page thumbnails + size sections; a new pick supersedes any inspect still reading the previous file.
ipcMain.handle("inspect", (_e, { file }) => {
  stop(inspector);
  return job((inspector = fork()), { kind: "inspect", file }, "inspected", m => ({ pages: m.pages, sections: m.sections }));
});

ipcMain.handle("cancel", () => { stop(worker); stop(inspector); worker = inspector = null; });

ipcMain.handle("save", async (_e, { suggested }) => {
  if (!lastPdf) return null;
  const r = await dialog.showSaveDialog(win, { defaultPath: suggested, filters: [{ name: "PDF", extensions: ["pdf"] }] });
  if (r.canceled) return null;
  fs.copyFileSync(lastPdf, r.filePath);
  return r.filePath;
});

ipcMain.handle("reveal", (_e, p) => shell.showItemInFolder(p));

app.whenReady().then(() => {
  createWindow();
  app.on("activate", () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
});
app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });

// Headless smoke test: PT_SMOKE=/path/pattern.pdf PT_SHOT=out.png electron .
if (process.env.PT_SMOKE) {
  ipcMain.removeHandler("pick-pdf");
  ipcMain.handle("pick-pdf", () => process.env.PT_SMOKE);
  app.whenReady().then(() => win.webContents.once("did-finish-load", async () => {
    const js = s => win.webContents.executeJavaScript(s);
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const shot = async suffix => fs.writeFileSync(process.env.PT_SHOT.replace(".png", suffix), (await win.webContents.capturePage()).toPNG());
    await wait(500); await js(`document.querySelector(".file").click()`);
    // Inspect is done once the page picker is enabled (or the file was rejected).
    for (let i = 0; i < 180 && !(await js(`!!document.querySelector(".pages-input:not([disabled]), .error")`)); i++) await wait(1000);
    await wait(500);
    // PT_SIZE: pick the size whose label contains this text; PT_PAGES: 1-based ranges typed into the page field;
    // PT_PAPER: paper option to pick (e.g. FIT).
    if (process.env.PT_SIZE) await js(`(() => { const s = document.querySelector("select"), o = [...s.options].find(o => o.text.includes(${JSON.stringify(process.env.PT_SIZE)}));
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(s, o.value); s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
    if (process.env.PT_PAGES) await js(`(() => { const el = document.querySelector(".pages-input"); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, ${JSON.stringify(process.env.PT_PAGES)}); el.dispatchEvent(new Event("input", { bubbles: true })); })()`);
    if (process.env.PT_PAPER) await js(`document.querySelector(${JSON.stringify(`input[name=paper][value="${process.env.PT_PAPER}"]`)}).click()`);
    await wait(800); await shot("-ready.png");
    await js(`document.querySelector(".primary").click()`);
    await wait(4000); await shot("-running.png");
    for (let i = 0; i < 120 && !(await js(`!!document.querySelector(".done, .error")`)); i++) await wait(1000);
    await wait(2000); console.log("RESULT:", await js(`(document.querySelector(".done, .error")||{}).innerText`));
    await shot(".png");
    app.quit();
  }));
}
