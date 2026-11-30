// Runs in an Electron utility process so the window stays responsive.
import fs from "node:fs";

// pdf.js treats any Electron process whose process.type isn't "browser" as a web page and reaches for `document`.
// A utility process is plain Node, so hide process.type while pdf.js (and its in-process worker) evaluate that check.
const tiler = (async () => {
  const type = Object.getOwnPropertyDescriptor(process, "type");
  delete process.type;
  try {
    globalThis.pdfjsWorker = await import("pdfjs-dist/legacy/build/pdf.worker.mjs");
    return await import("../tiler/tiler.js");
  } finally {
    Object.defineProperty(process, "type", type);
  }
})();

// Registered synchronously so the job message main.js posts right after fork() is never missed.
// kind "inspect" reads page thumbnails + size sections; anything else is a tile job.
const dataUrl = b => "data:image/png;base64," + Buffer.from(b).toString("base64");
process.parentPort.on("message", async ({ data }) => {
  const send = m => process.parentPort.postMessage(m);
  const log = text => send({ type: "log", text });
  try {
    const { tile, inspect } = await tiler;
    if (data.kind === "inspect") {
      const { pages, sections } = await inspect(fs.readFileSync(data.file), { log });
      send({ type: "inspected", pages: pages.map(p => ({ ...p, thumb: dataUrl(p.thumb) })), sections });
      return;
    }
    const { pdf, previews, report } = await tile(fs.readFileSync(data.file), {
      ...data.opts, previewScale: 3, log, // 100 dpi previews stay sharp when zoomed in
    });
    fs.writeFileSync(data.out, pdf);
    send({ type: "done", report, pdfPath: data.out, previews: previews.map(dataUrl) });
  } catch (e) {
    send({ type: "error", message: e.message });
  }
});
