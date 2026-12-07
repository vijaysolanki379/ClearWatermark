/**
 * Node worker_threads shim that executes the real /js/video-worker.js
 * (which in turn loads real /js/watermark-engine.js and /js/video-engine.js)
 * inside a genuine off-main-thread OS worker thread with a pixel-accurate
 * OffscreenCanvas + transferable ImageBitmap runtime.
 */
import fs from "fs";
import path from "path";
import vm from "vm";
import { parentPort, workerData } from "worker_threads";

const rootDir = workerData.rootDir;
const jsDir = path.join(rootDir, "js");

class MockOffscreenCanvas {
  constructor(w, h) {
    this._w = Math.max(0, w | 0);
    this._h = Math.max(0, h | 0);
    this._data = new Uint8ClampedArray(this._w * this._h * 4);
    this._ctx = null;
  }

  get width() {
    return this._w;
  }
  set width(val) {
    const nw = Math.max(0, val | 0);
    if (nw !== this._w) {
      this._w = nw;
      this._data = new Uint8ClampedArray(this._w * this._h * 4);
    }
  }

  get height() {
    return this._h;
  }
  set height(val) {
    const nh = Math.max(0, val | 0);
    if (nh !== this._h) {
      this._h = nh;
      this._data = new Uint8ClampedArray(this._w * this._h * 4);
    }
  }

  getContext(type) {
    if (type !== "2d") return null;
    if (this._ctx) return this._ctx;
    const canvas = this;
    this._ctx = {
      canvas,
      imageSmoothingEnabled: true,
      drawImage(src, ...args) {
        if (!src || !src._data || !src.width || !src.height) return;
        const swFull = src.width;
        const shFull = src.height;
        let sx = 0, sy = 0, sw = swFull, sh = shFull;
        let dx = 0, dy = 0, dw = canvas._w, dh = canvas._h;
        if (args.length === 2) {
          [dx, dy] = args;
          dw = swFull;
          dh = shFull;
        } else if (args.length === 4) {
          [dx, dy, dw, dh] = args;
        } else if (args.length >= 8) {
          [sx, sy, sw, sh, dx, dy, dw, dh] = args;
        }
        const srcData = src._data;
        const dst = canvas._data;
        const cw = canvas._w;
        const ch = canvas._h;
        if (sx === 0 && sy === 0 && dx === 0 && dy === 0 && sw === swFull && sh === shFull && dw === cw && dh === ch && sw === dw && sh === dh) {
          dst.set(srcData);
          return;
        }
        const scaleX = sw / Math.max(1, dw);
        const scaleY = sh / Math.max(1, dh);
        if (this.imageSmoothingEnabled === false) {
          for (let y = 0; y < dh; y++) {
            const ty = Math.round(dy + y);
            if (ty < 0 || ty >= ch) continue;
            const py = Math.min(shFull - 1, Math.max(0, Math.floor(sy + (y + 0.5) * scaleY)));
            const row = py * swFull;
            for (let x = 0; x < dw; x++) {
              const tx = Math.round(dx + x);
              if (tx < 0 || tx >= cw) continue;
              const px = Math.min(swFull - 1, Math.max(0, Math.floor(sx + (x + 0.5) * scaleX)));
              const sp = (row + px) * 4;
              const dp = (ty * cw + tx) * 4;
              dst[dp] = srcData[sp];
              dst[dp + 1] = srcData[sp + 1];
              dst[dp + 2] = srcData[sp + 2];
              dst[dp + 3] = srcData[sp + 3];
            }
          }
          return;
        }
        for (let y = 0; y < dh; y++) {
          const ty = Math.round(dy + y);
          if (ty < 0 || ty >= ch) continue;
          const sy0 = Math.max(0, Math.floor(sy + y * scaleY));
          const sy1 = Math.min(shFull, Math.max(sy0 + 1, Math.ceil(sy + (y + 1) * scaleY)));
          for (let x = 0; x < dw; x++) {
            const tx = Math.round(dx + x);
            if (tx < 0 || tx >= cw) continue;
            const sx0 = Math.max(0, Math.floor(sx + x * scaleX));
            const sx1 = Math.min(swFull, Math.max(sx0 + 1, Math.ceil(sx + (x + 1) * scaleX)));
            let r = 0, g = 0, b = 0, a = 0, cnt = 0;
            for (let py = sy0; py < sy1; py++) {
              const row = py * swFull;
              for (let px = sx0; px < sx1; px++) {
                const sp = (row + px) * 4;
                r += srcData[sp];
                g += srcData[sp + 1];
                b += srcData[sp + 2];
                a += srcData[sp + 3];
                cnt++;
              }
            }
            const dp = (ty * cw + tx) * 4;
            dst[dp] = Math.round(r / cnt);
            dst[dp + 1] = Math.round(g / cnt);
            dst[dp + 2] = Math.round(b / cnt);
            dst[dp + 3] = Math.round(a / cnt);
          }
        }
      },
      getImageData(sx, sy, sw, sh) {
        const out = new Uint8ClampedArray(sw * sh * 4);
        const cw = canvas._w;
        const ch = canvas._h;
        const src = canvas._data;
        for (let y = 0; y < sh; y++) {
          const cy = sy + y;
          if (cy < 0 || cy >= ch) continue;
          const srcOff = (cy * cw + Math.max(0, sx)) * 4;
          const copyX0 = Math.max(0, sx);
          const copyX1 = Math.min(cw, sx + sw);
          if (copyX1 <= copyX0) continue;
          const dstOff = (y * sw + (copyX0 - sx)) * 4;
          out.set(src.subarray(srcOff, srcOff + (copyX1 - copyX0) * 4), dstOff);
        }
        return { data: out, width: sw, height: sh };
      },
      putImageData(imgData, dx, dy) {
        const sw = imgData.width;
        const sh = imgData.height;
        const src = imgData.data;
        const cw = canvas._w;
        const ch = canvas._h;
        const dst = canvas._data;
        for (let y = 0; y < sh; y++) {
          const cy = dy + y;
          if (cy < 0 || cy >= ch) continue;
          const x0 = Math.max(0, dx);
          const x1 = Math.min(cw, dx + sw);
          if (x1 <= x0) continue;
          const srcOff = (y * sw + (x0 - dx)) * 4;
          const dstOff = (cy * cw + x0) * 4;
          dst.set(src.subarray(srcOff, srcOff + (x1 - x0) * 4), dstOff);
        }
      },
    };
    return this._ctx;
  }

  transferToImageBitmap() {
    // Transfer a fresh copy matching OffscreenCanvas.transferToImageBitmap semantics
    const copy = new Uint8ClampedArray(this._data.length);
    copy.set(this._data);
    return {
      __isMockBitmap: true,
      width: this._w,
      height: this._h,
      _data: copy,
      closed: false,
      close() {
        this.closed = true;
        this._data = null;
      },
    };
  }
}

const sandbox = {
  console,
  Math,
  Float32Array,
  Uint8Array,
  Uint8ClampedArray,
  Int32Array,
  Uint32Array,
  ArrayBuffer,
  performance,
  setTimeout,
  clearTimeout,
  OffscreenCanvas: MockOffscreenCanvas,
  navigator: { hardwareConcurrency: workerData.hardwareConcurrency || 4 },
};
sandbox.self = sandbox;
sandbox.globalThis = sandbox;

let inputBitmapsClosed = 0;

sandbox.importScripts = function (...urls) {
  for (const rawUrl of urls) {
    const cleanName = String(rawUrl).split("?")[0].replace(/^\.\//, "");
    const filePath = path.join(jsDir, cleanName);
    const code = fs.readFileSync(filePath, "utf8");
    vm.runInContext(code, ctx, { filename: filePath });
  }
};

sandbox.postMessage = function (msg) {
  if (msg && msg.bitmap && msg.bitmap.__isMockBitmap) {
    // Pass underlying buffer back cleanly over worker_threads MessagePort
    const rawBuf = msg.bitmap._data.buffer;
    const out = {
      ...msg,
      bitmap: {
        __isSerializedBitmap: true,
        width: msg.bitmap.width,
        height: msg.bitmap.height,
        buffer: rawBuf,
      },
      __workerInputClosedCount: inputBitmapsClosed,
    };
    parentPort.postMessage(out, [rawBuf]);
  } else {
    parentPort.postMessage({ ...msg, __workerInputClosedCount: inputBitmapsClosed });
  }
};

const ctx = vm.createContext(sandbox);
const workerCode = fs.readFileSync(path.join(jsDir, "video-worker.js"), "utf8");
vm.runInContext(workerCode, ctx, { filename: path.join(jsDir, "video-worker.js") });

parentPort.on("message", (rawMsg) => {
  const msg = { ...rawMsg };
  if (msg.bitmap && msg.bitmap.__isSerializedBitmap) {
    const data = new Uint8ClampedArray(msg.bitmap.buffer);
    msg.bitmap = {
      __isMockBitmap: true,
      width: msg.bitmap.width,
      height: msg.bitmap.height,
      _data: data,
      closed: false,
      close() {
        if (!this.closed) {
          this.closed = true;
          this._data = null;
          inputBitmapsClosed++;
        }
      },
    };
  }
  if (typeof sandbox.onmessage === "function") {
    sandbox.onmessage({ data: msg });
  }
});
