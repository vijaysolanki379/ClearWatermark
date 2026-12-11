/**
 * ClearWatermark — Video Playback Performance & Worker Architecture Benchmark
 *
 * Tests the REAL /js/video-worker.js + /js/video-engine.js + /js/watermark-engine.js
 * running inside genuine off-main-thread Node OS worker_threads, comparing:
 *   - BEFORE: Synchronous main-thread createVideoTracker().processFrame()
 *   - AFTER : Decoupled Web Worker + latest-frame-only createVideoPreviewScheduler()
 *
 * Covers:
 *   1. 720p, 1080p, 1440p, 4K @ 30 FPS & 60 FPS main-thread vs worker latency
 *   2. Latest-frame-only queue backlog prevention (strictly <= 1 active, <= 1 pending)
 *   3. Pause / Resume / Forward & Backward Seeking stale & out-of-order rejection
 *   4. Moving watermark, multiple watermarks, scene cuts, watermark disappearance, clean video
 *   5. Multiple consecutive uploads & 120-frame long-video memory & bitmap leak stability
 *   6. Automatic fallback on unsupported browser & runtime worker crash recovery
 */
import fs from "fs";
import path from "path";
import vm from "vm";
import { Worker as NodeWorker } from "worker_threads";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

// ---------------------------------------------------------------------------
// Pixel-accurate Main-Thread Canvas + ImageBitmap Simulator
// ---------------------------------------------------------------------------
function createPixelCanvas(w, h) {
  let _w = Math.max(0, w | 0);
  let _h = Math.max(0, h | 0);
  const canvas = {
    get width() {
      return _w;
    },
    set width(val) {
      const nw = Math.max(0, val | 0);
      if (nw !== _w) {
        _w = nw;
        this._data = new Uint8ClampedArray(_w * _h * 4);
      }
    },
    get height() {
      return _h;
    },
    set height(val) {
      const nh = Math.max(0, val | 0);
      if (nh !== _h) {
        _h = nh;
        this._data = new Uint8ClampedArray(_w * _h * 4);
      }
    },
    _data: new Uint8ClampedArray(_w * _h * 4),
    _ctx: null,
    getContext(type) {
      if (type !== "2d") return null;
      if (this._ctx) return this._ctx;
      const selfCanvas = this;
      this._ctx = {
        canvas: selfCanvas,
        imageSmoothingEnabled: true,
        drawImage(src, ...args) {
          if (!src || !src._data) return;
          const swFull = src.videoWidth || src.width;
          const shFull = src.videoHeight || src.height;
          if (!swFull || !shFull) return;
          let sx = 0, sy = 0, sw = swFull, sh = shFull;
          let dx = 0, dy = 0, dw = selfCanvas.width, dh = selfCanvas.height;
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
          const dst = selfCanvas._data;
          const cw = selfCanvas.width;
          const ch = selfCanvas.height;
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
          const cw = selfCanvas.width;
          const ch = selfCanvas.height;
          const src = selfCanvas._data;
          for (let y = 0; y < sh; y++) {
            const cy = sy + y;
            if (cy < 0 || cy >= ch) continue;
            const copyX0 = Math.max(0, sx);
            const copyX1 = Math.min(cw, sx + sw);
            if (copyX1 <= copyX0) continue;
            const srcOff = (cy * cw + copyX0) * 4;
            const dstOff = (y * sw + (copyX0 - sx)) * 4;
            out.set(src.subarray(srcOff, srcOff + (copyX1 - copyX0) * 4), dstOff);
          }
          return { data: out, width: sw, height: sh };
        },
        putImageData(imgData, dx, dy) {
          const sw = imgData.width;
          const sh = imgData.height;
          const src = imgData.data;
          const cw = selfCanvas.width;
          const ch = selfCanvas.height;
          const dst = selfCanvas._data;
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
    },
  };
  return canvas;
}

// Load WatermarkEngine + VideoEngine on the simulated main thread
const sandboxWindow = {};
const sandbox = {
  window: sandboxWindow,
  document: {
    createElement(tag) {
      if (tag === "canvas") return createPixelCanvas(1, 1);
      throw new Error(`Unsupported tag: ${tag}`);
    },
  },
  navigator: { hardwareConcurrency: 4 },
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
};
const mainVmCtx = vm.createContext(sandbox);
vm.runInContext(
  fs.readFileSync(path.join(ROOT, "js/watermark-engine.js"), "utf8"),
  mainVmCtx,
  { filename: "watermark-engine.js" }
);
vm.runInContext(
  fs.readFileSync(path.join(ROOT, "js/video-engine.js"), "utf8"),
  mainVmCtx,
  { filename: "video-engine.js" }
);

const WEngine = sandboxWindow.WatermarkEngine;
const VEngine = sandboxWindow.VideoEngine;

// ---------------------------------------------------------------------------
// Real OS Worker Thread Bridge + Bitmap Leak Tracker
// ---------------------------------------------------------------------------
function createWorkerBridge(hardwareConcurrency = 4) {
  let createdInputBitmaps = 0;
  let closedInputBitmapsMain = 0;
  let closedInputBitmapsWorker = 0;
  let createdOutputBitmaps = 0;
  let closedOutputBitmaps = 0;
  const activeWorkers = [];

  function customWorkerFactory() {
    const nw = new NodeWorker(path.join(__dirname, "video-worker-thread-shim.mjs"), {
      workerData: { rootDir: ROOT, hardwareConcurrency },
    });

    const adapter = {
      onmessage: null,
      onerror: null,
      _rawWorker: nw,
      postMessage(msg) {
        if (msg && msg.bitmap && msg.bitmap.__isMainMockBitmap) {
          const bmp = msg.bitmap;
          const copyBuf = bmp._data.buffer.slice(0);
          bmp.transferred = true;
          const payload = {
            ...msg,
            bitmap: {
              __isSerializedBitmap: true,
              width: bmp.width,
              height: bmp.height,
              buffer: copyBuf,
            },
          };
          nw.postMessage(payload, [copyBuf]);
        } else {
          nw.postMessage(msg);
        }
      },
      terminate() {
        return nw.terminate();
      },
    };

    nw.on("message", (raw) => {
      if (typeof raw.__workerInputClosedCount === "number") {
        closedInputBitmapsWorker = Math.max(closedInputBitmapsWorker, raw.__workerInputClosedCount);
      }
      const msg = { ...raw };
      if (msg.bitmap && msg.bitmap.__isSerializedBitmap) {
        createdOutputBitmaps++;
        const data = new Uint8ClampedArray(msg.bitmap.buffer);
        msg.bitmap = {
          __isMainMockBitmap: true,
          width: msg.bitmap.width,
          height: msg.bitmap.height,
          _data: data,
          closed: false,
          close() {
            if (!this.closed) {
              this.closed = true;
              this._data = null;
              closedOutputBitmaps++;
            }
          },
        };
      }
      if (typeof adapter.onmessage === "function") {
        adapter.onmessage({ data: msg });
      }
    });

    nw.on("error", (err) => {
      if (typeof adapter.onerror === "function") adapter.onerror(err);
    });

    activeWorkers.push(adapter);
    return adapter;
  }

  function captureBitmap(sourceVideo) {
    createdInputBitmaps++;
    const copy = new Uint8ClampedArray(sourceVideo._data.length);
    copy.set(sourceVideo._data);
    return Promise.resolve({
      __isMainMockBitmap: true,
      width: sourceVideo.videoWidth,
      height: sourceVideo.videoHeight,
      _data: copy,
      transferred: false,
      closed: false,
      close() {
        if (!this.closed) {
          this.closed = true;
          this._data = null;
          closedInputBitmapsMain++;
        }
      },
    });
  }

  function getBitmapAudit() {
    const totalInputClosed = closedInputBitmapsMain + closedInputBitmapsWorker;
    return {
      createdInputBitmaps,
      totalInputClosed,
      leakedInputBitmaps: createdInputBitmaps - totalInputClosed,
      createdOutputBitmaps,
      closedOutputBitmaps,
      leakedOutputBitmaps: createdOutputBitmaps - closedOutputBitmaps,
    };
  }

  async function terminateAll() {
    await Promise.all(activeWorkers.map((w) => w.terminate().catch(() => {})));
  }

  return { customWorkerFactory, captureBitmap, getBitmapAudit, terminateAll };
}

// ---------------------------------------------------------------------------
// Synthetic Video Frame Generator
// ---------------------------------------------------------------------------
function makeTexturedBg(w, h, seed = 0) {
  const out = new Uint8ClampedArray(w * h * 4);
  const s = seed * 17;
  for (let y = 0; y < h; y++) {
    const gy = (y / h) * 70;
    for (let x = 0; x < w; x++) {
      const p = (y * w + x) * 4;
      const gx = (x / w) * 60;
      const wave = Math.sin((x + s) * 0.04) * 14 + Math.cos((y - s) * 0.03) * 12;
      out[p] = Math.max(0, Math.min(255, Math.round(32 + gx + wave)));
      out[p + 1] = Math.max(0, Math.min(255, Math.round(44 + gy + wave * 0.7)));
      out[p + 2] = Math.max(0, Math.min(255, Math.round(62 + (gx + gy) * 0.4 - wave * 0.5)));
      out[p + 3] = 255;
    }
  }
  return out;
}

function makeBrightSceneBg(w, h) {
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = (y * w + x) * 4;
      out[p] = Math.min(255, 175 + Math.round((x / w) * 55));
      out[p + 1] = Math.min(255, 195 + Math.round((y / h) * 40));
      out[p + 2] = Math.min(255, 215 + Math.round(((x + y) / (w + h)) * 30));
      out[p + 3] = 255;
    }
  }
  return out;
}

function compositeWatermark(basePixels, w, h, targets) {
  const out = new Uint8ClampedArray(basePixels);
  for (const t of targets) {
    const maskObj = WEngine.getResizedSquareMask(t.size);
    const alphaMap = maskObj.alphaMap;
    const gain = t.alpha / (maskObj.peak || 0.5);
    for (let my = 0; my < t.size; my++) {
      const py = t.y + my;
      if (py < 0 || py >= h) continue;
      for (let mx = 0; mx < t.size; mx++) {
        const px = t.x + mx;
        if (px < 0 || px >= w) continue;
        const a = Math.min(0.95, alphaMap[my * t.size + mx] * gain);
        if (a <= 0.001) continue;
        const p = (py * w + px) * 4;
        out[p] = Math.round((1 - a) * out[p] + a * 255);
        out[p + 1] = Math.round((1 - a) * out[p + 1] + a * 255);
        out[p + 2] = Math.round((1 - a) * out[p + 2] + a * 255);
      }
    }
  }
  return out;
}

function measureRegionPSNR(restored, clean, w, h, target) {
  let sumSq = 0;
  let sumAbs = 0;
  let count = 0;
  for (let my = 0; my < target.size; my++) {
    const y = target.y + my;
    if (y < 0 || y >= h) continue;
    for (let mx = 0; mx < target.size; mx++) {
      const x = target.x + mx;
      if (x < 0 || x >= w) continue;
      const p = (y * w + x) * 4;
      for (let c = 0; c < 3; c++) {
        const d = Math.abs(restored[p + c] - clean[p + c]);
        sumAbs += d;
        sumSq += d * d;
        count++;
      }
    }
  }
  const mae = count ? sumAbs / count : 0;
  const mse = count ? sumSq / count : 0;
  const psnr = mse > 0 ? 10 * Math.log10((255 * 255) / mse) : 99.9;
  return { mae, psnr };
}

function countOutsideChanged(restored, watermarked, w, h, targets) {
  const pad = 2;
  let changed = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let inside = false;
      for (const t of targets) {
        if (x >= t.x - pad && x < t.x + t.size + pad && y >= t.y - pad && y < t.y + t.size + pad) {
          inside = true;
          break;
        }
      }
      if (inside) continue;
      const p = (y * w + x) * 4;
      if (
        restored[p] !== watermarked[p] ||
        restored[p + 1] !== watermarked[p + 1] ||
        restored[p + 2] !== watermarked[p + 2]
      ) {
        changed++;
      }
    }
  }
  return changed;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForCondition(predicate, timeoutMs = 8000, pollMs = 5) {
  const start = performance.now();
  while (performance.now() - start < timeoutMs) {
    if (predicate()) return true;
    await sleep(pollMs);
  }
  return predicate();
}

// ---------------------------------------------------------------------------
// 1. BEFORE vs AFTER Resolution & FPS Matrix (720p, 1080p, 1440p, 4K)
// ---------------------------------------------------------------------------
async function runResolutionBenchmark(label, w, h, wmSize, fps, frameCount) {
  const target = { x: w - wmSize - 40, y: h - wmSize - 40, size: wmSize, alpha: 0.42 };
  const cleanBg = makeTexturedBg(w, h, 3);
  const wmFrame = compositeWatermark(cleanBg, w, h, [target]);

  // --- BEFORE: Synchronous main-thread createVideoTracker ---
  const syncCanvas = createPixelCanvas(w, h);
  const syncCtx = syncCanvas.getContext("2d");
  const syncTracker = VEngine.createVideoTracker({ periodicFullScanInterval: 24 });
  const syncTimes = [];
  let syncBlockedOverBudget = 0;
  const frameBudgetMs = 1000 / fps;

  for (let i = 0; i < frameCount; i++) {
    syncCanvas._data.set(wmFrame);
    const t0 = performance.now();
    syncTracker.processFrame(syncCtx, w, h, { preset: "auto" }, i === 0);
    const dt = performance.now() - t0;
    syncTimes.push(dt);
    if (dt > frameBudgetMs) syncBlockedOverBudget++;
  }
  syncTracker.release();
  const beforeInitialMs = syncTimes[0];
  const beforeMaxMainMs = Math.max(...syncTimes);
  const beforeTrackedTimes = syncTimes.slice(1).filter((_, idx) => idx !== 23);
  const beforeTrackedMeanMs =
    beforeTrackedTimes.reduce((a, b) => a + b, 0) / Math.max(1, beforeTrackedTimes.length);

  // --- AFTER: Async OS Worker Thread + Latest-Frame-Only Scheduler ---
  const bridge = createWorkerBridge(4);
  const received = [];
  let lastRestoredPixels = null;

  const scheduler = VEngine.createVideoPreviewScheduler({
    customWorkerFactory: bridge.customWorkerFactory,
    captureBitmap: bridge.captureBitmap,
    onResult(res) {
      received.push(res);
      if (res.restored && res.bitmap && res.bitmap._data) {
        lastRestoredPixels = new Uint8ClampedArray(res.bitmap._data);
      }
    },
  });

  // Wait briefly for worker ready handshake
  await sleep(60);

  const mockVideo = {
    videoWidth: w,
    videoHeight: h,
    readyState: 4,
    currentTime: 0,
    _data: wmFrame,
  };

  const mainSubmitTimes = [];
  let maxObservedInFlight = 0;
  let maxObservedPending = 0;

  for (let i = 0; i < frameCount; i++) {
    mockVideo.currentTime = i / fps;
    const t0 = performance.now();
    scheduler.submitFrame(mockVideo, { preset: "auto" }, null, i === 0, mockVideo.currentTime);
    const dt = performance.now() - t0;
    mainSubmitTimes.push(dt);

    const st = scheduler.getStats();
    maxObservedInFlight = Math.max(maxObservedInFlight, st.inFlight ? 1 : 0);
    maxObservedPending = Math.max(maxObservedPending, st.hasPending ? 1 : 0);

    // Simulate real playback frame cadence
    await sleep(Math.max(4, Math.round(frameBudgetMs)));
  }

  // Wait for final in-flight/pending worker frame to finish
  await waitForCondition(() => !scheduler.getStats().inFlight && !scheduler.getStats().hasPending, 8000);
  const stats = scheduler.getStats();
  scheduler.dispose();
  await sleep(40);
  await bridge.terminateAll();

  const audit = bridge.getBitmapAudit();
  const afterMainMeanMs = mainSubmitTimes.reduce((a, b) => a + b, 0) / mainSubmitTimes.length;
  const afterMainMaxMs = Math.max(...mainSubmitTimes);
  const afterMainOverBudget = mainSubmitTimes.filter((t) => t > frameBudgetMs).length;

  const workerFullScanRes = received.find((r) => r.fullFrameScan);
  const workerTrackedList = received.filter((r) => !r.fullFrameScan);
  const workerTrackedMeanMs = workerTrackedList.length
    ? workerTrackedList.reduce((a, b) => a + b.workerMs, 0) / workerTrackedList.length
    : 0;

  const quality = lastRestoredPixels
    ? measureRegionPSNR(lastRestoredPixels, cleanBg, w, h, target)
    : { mae: 999, psnr: 0 };
  const outsidePx = lastRestoredPixels
    ? countOutsideChanged(lastRestoredPixels, wmFrame, w, h, [target])
    : -1;

  return {
    label,
    resolution: `${w}x${h}`,
    fps,
    frameBudgetMs: Number(frameBudgetMs.toFixed(1)),
    before: {
      initialScanMs: Number(beforeInitialMs.toFixed(1)),
      trackedMeanMs: Number(beforeTrackedMeanMs.toFixed(2)),
      maxMainBlockMs: Number(beforeMaxMainMs.toFixed(1)),
      framesOverBudget: `${syncBlockedOverBudget}/${frameCount}`,
    },
    after: {
      mode: stats.mode,
      mainSubmitMeanMs: Number(afterMainMeanMs.toFixed(3)),
      mainSubmitMaxMs: Number(afterMainMaxMs.toFixed(3)),
      mainFramesOverBudget: `${afterMainOverBudget}/${frameCount}`,
      workerInitialScanMs: workerFullScanRes ? Number(workerFullScanRes.workerMs.toFixed(1)) : 0,
      workerTrackedMeanMs: Number(workerTrackedMeanMs.toFixed(2)),
      submitted: stats.submittedFrames,
      completed: stats.completedFrames,
      droppedPending: stats.droppedPending,
      discardedStale: stats.discardedStale,
      adaptiveIntervalMs: stats.adaptiveIntervalMs,
      periodicFullScanInterval: stats.periodicFullScanInterval,
      maxInFlight: maxObservedInFlight,
      maxPending: maxObservedPending,
      psnr: Number(quality.psnr.toFixed(1)),
      mae: Number(quality.mae.toFixed(2)),
      outsidePx,
      leakedBitmaps: audit.leakedInputBitmaps + audit.leakedOutputBitmaps,
    },
  };
}

// ---------------------------------------------------------------------------
// 2. Functional & Stress Scenarios (Sections 12 & 13)
// ---------------------------------------------------------------------------
async function runInteractiveAndStressTests() {
  const results = {};
  const w = 960;
  const h = 540;
  const bgA = makeTexturedBg(w, h, 1);
  const bgB = makeBrightSceneBg(w, h);

  // --- Test A: Burst Backlog Prevention (30 rapid frames during initial full-frame scan) ---
  {
    const bridge = createWorkerBridge(4);
    const appliedSeqs = [];
    const scheduler = VEngine.createVideoPreviewScheduler({
      customWorkerFactory: bridge.customWorkerFactory,
      captureBitmap: bridge.captureBitmap,
      onResult: (r) => appliedSeqs.push(r.seq),
    });
    await sleep(50);

    const frame = compositeWatermark(bgA, w, h, [{ x: 40, y: 36, size: 48, alpha: 0.45 }]);
    const video = { videoWidth: w, videoHeight: h, readyState: 4, currentTime: 0, _data: frame };

    // Fire 30 frames back-to-back with 0ms gap (simulating severe worker backlog)
    for (let i = 0; i < 30; i++) {
      video.currentTime = i / 60;
      scheduler.submitFrame(video, { preset: "auto" }, null, i === 0, video.currentTime);
    }

    await waitForCondition(() => !scheduler.getStats().inFlight && !scheduler.getStats().hasPending, 8000);
    const st = scheduler.getStats();
    scheduler.dispose();
    await sleep(30);
    await bridge.terminateAll();
    const audit = bridge.getBitmapAudit();

    const monotonic = appliedSeqs.every((seq, idx) => idx === 0 || seq > appliedSeqs[idx - 1]);
    results.burstBacklog = {
      pass:
        st.droppedPending >= 25 &&
        st.completedFrames <= 3 &&
        monotonic &&
        audit.leakedInputBitmaps === 0 &&
        audit.leakedOutputBitmaps === 0,
      submitted: st.submittedFrames,
      completed: st.completedFrames,
      droppedPending: st.droppedPending,
      appliedSeqs,
      leakedBitmaps: audit.leakedInputBitmaps + audit.leakedOutputBitmaps,
    };
  }

  // --- Test B: Forward/Backward Seeking & Pause Stale Rejection ---
  {
    const bridge = createWorkerBridge(4);
    const appliedTimestamps = [];
    const scheduler = VEngine.createVideoPreviewScheduler({
      customWorkerFactory: bridge.customWorkerFactory,
      captureBitmap: bridge.captureBitmap,
      onResult: (r) => appliedTimestamps.push(Number(r.timestamp.toFixed(2))),
    });
    await sleep(50);

    const wm1 = compositeWatermark(bgA, w, h, [{ x: 40, y: 40, size: 48, alpha: 0.4 }]);
    const wm2 = compositeWatermark(bgB, w, h, [{ x: 860, y: 440, size: 48, alpha: 0.4 }]);
    const video = { videoWidth: w, videoHeight: h, readyState: 4, currentTime: 0.0, _data: wm1 };

    // Wait until worker is ready and t=0.0s is genuinely in-flight on the worker thread
    scheduler.submitFrame(video, { preset: "auto" }, null, true, 0.0);
    await waitForCondition(() => scheduler.getStats().inFlight, 2000, 2);
    await sleep(10);
    // Now seek forward to t=12.5s while t=0.0s is actively executing in the worker
    scheduler.invalidate(true);
    video.currentTime = 12.5;
    video._data = wm2;
    scheduler.submitFrame(video, { preset: "auto" }, null, true, 12.5);
    await sleep(5);
    // And immediately seek backward to t=3.2s (replaces pending t=12.5s)
    scheduler.invalidate(true);
    video.currentTime = 3.2;
    video._data = wm1;
    scheduler.submitFrame(video, { preset: "auto" }, null, true, 3.2);

    await waitForCondition(() => !scheduler.getStats().inFlight && !scheduler.getStats().hasPending, 8000);
    const st = scheduler.getStats();
    scheduler.dispose();
    await sleep(30);
    await bridge.terminateAll();
    const audit = bridge.getBitmapAudit();

    results.seekAndPauseStaleRejection = {
      pass:
        appliedTimestamps.length === 1 &&
        appliedTimestamps[0] === 3.2 &&
        st.discardedStale >= 1 &&
        audit.leakedInputBitmaps === 0 &&
        audit.leakedOutputBitmaps === 0,
      appliedTimestamps,
      discardedStale: st.discardedStale,
      droppedPending: st.droppedPending,
      leakedBitmaps: audit.leakedInputBitmaps + audit.leakedOutputBitmaps,
    };
  }

  // --- Test C: Moving Watermark (TL -> Center -> BR) + Multiple Watermarks + Scene Cut to Clean ---
  {
    const bridge = createWorkerBridge(4);
    const log = [];
    let lastRes = null;
    const scheduler = VEngine.createVideoPreviewScheduler({
      customWorkerFactory: bridge.customWorkerFactory,
      captureBitmap: bridge.captureBitmap,
      onResult: (r) => {
        lastRes = r;
        log.push({
          t: Number(r.timestamp.toFixed(2)),
          restored: r.restored,
          regions: (r.regions || []).map((g) => `${g.x},${g.y}`),
          hasBitmap: Boolean(r.bitmap),
          sceneCut: r.sceneCut,
        });
      },
    });
    await sleep(50);

    const video = { videoWidth: w, videoHeight: h, readyState: 4, currentTime: 0, _data: bgA };
    const runStep = async (pixels, t, force = false) => {
      video._data = pixels;
      video.currentTime = t;
      lastRes = null;
      scheduler.submitFrame(video, { preset: "auto" }, null, force, t);
      await waitForCondition(() => lastRes !== null && !scheduler.getStats().inFlight, 8000);
      return lastRes;
    };

    // 1. Top-Left watermark
    const f1 = compositeWatermark(bgA, w, h, [{ x: 36, y: 34, size: 48, alpha: 0.42 }]);
    const r1 = await runStep(f1, 0.1, true);
    // 2. Smooth 3px drift (local tracking)
    const f2 = compositeWatermark(bgA, w, h, [{ x: 39, y: 36, size: 48, alpha: 0.42 }]);
    const r2 = await runStep(f2, 0.3, false);
    // 3. Large jump to Center (no scene cut — disappearance triggers full-frame reacquisition!)
    const f3 = compositeWatermark(bgA, w, h, [{ x: 456, y: 246, size: 48, alpha: 0.42 }]);
    const r3 = await runStep(f3, 0.6, false);
    // 4. Multiple watermarks simultaneously (TL + BR)
    const f4 = compositeWatermark(bgA, w, h, [
      { x: 36, y: 34, size: 44, alpha: 0.38 },
      { x: 870, y: 450, size: 52, alpha: 0.46 },
    ]);
    const r4 = await runStep(f4, 0.9, true);
    // 5. Scene cut to clean watermark-free bright frame (zero false positive, zero bitmap transfer!)
    const r5 = await runStep(bgB, 1.2, false);

    scheduler.dispose();
    await sleep(30);
    await bridge.terminateAll();
    const audit = bridge.getBitmapAudit();

    const posNear = (reg, tx, ty) => Math.abs(reg.x - tx) <= 3 && Math.abs(reg.y - ty) <= 3;
    results.fullFrameDynamicVideo = {
      pass:
        r1.restored &&
        posNear(r1.regions[0], 36, 34) &&
        r2.restored &&
        !r2.fullFrameScan &&
        posNear(r2.regions[0], 39, 36) &&
        r3.restored &&
        posNear(r3.regions[0], 456, 246) &&
        r4.restored &&
        r4.regions.length === 2 &&
        !r5.restored &&
        r5.sceneCut &&
        !r5.bitmap &&
        audit.leakedInputBitmaps === 0 &&
        audit.leakedOutputBitmaps === 0,
      steps: log,
      leakedBitmaps: audit.leakedInputBitmaps + audit.leakedOutputBitmaps,
    };
  }

  // --- Test D: 5 Consecutive Uploads + 120-Frame Long-Video Memory Stability ---
  {
    const heapBefore = process.memoryUsage().heapUsed / 1048576;
    let totalLeaked = 0;

    // 5 consecutive upload -> process -> dispose cycles
    for (let u = 0; u < 5; u++) {
      const bridge = createWorkerBridge(4);
      let got = 0;
      const sched = VEngine.createVideoPreviewScheduler({
        customWorkerFactory: bridge.customWorkerFactory,
        captureBitmap: bridge.captureBitmap,
        onResult: () => {
          got++;
        },
      });
      await sleep(35);
      const frame = compositeWatermark(bgA, w, h, [{ x: 860, y: 450, size: 48, alpha: 0.4 }]);
      const video = { videoWidth: w, videoHeight: h, readyState: 4, currentTime: 0, _data: frame };
      sched.submitFrame(video, { preset: "auto" }, null, true, 0);
      await waitForCondition(() => got >= 1, 5000);
      sched.dispose();
      await sleep(20);
      await bridge.terminateAll();
      const audit = bridge.getBitmapAudit();
      totalLeaked += audit.leakedInputBitmaps + audit.leakedOutputBitmaps;
    }

    // 120-frame continuous stream
    const bridgeLong = createWorkerBridge(4);
    let longCompleted = 0;
    const longSched = VEngine.createVideoPreviewScheduler({
      customWorkerFactory: bridgeLong.customWorkerFactory,
      captureBitmap: bridgeLong.captureBitmap,
      onResult: () => {
        longCompleted++;
      },
    });
    await sleep(45);
    const frameLong = compositeWatermark(bgA, w, h, [{ x: 860, y: 450, size: 48, alpha: 0.4 }]);
    const videoLong = { videoWidth: w, videoHeight: h, readyState: 4, currentTime: 0, _data: frameLong };
    for (let f = 0; f < 120; f++) {
      videoLong.currentTime = f / 30;
      longSched.submitFrame(videoLong, { preset: "auto" }, null, f === 0, videoLong.currentTime);
      await sleep(8);
    }
    await waitForCondition(() => !longSched.getStats().inFlight && !longSched.getStats().hasPending, 8000);
    const longStats = longSched.getStats();
    longSched.dispose();
    await sleep(30);
    await bridgeLong.terminateAll();
    const auditLong = bridgeLong.getBitmapAudit();
    totalLeaked += auditLong.leakedInputBitmaps + auditLong.leakedOutputBitmaps;

    const heapAfter = process.memoryUsage().heapUsed / 1048576;
    results.memoryAndMultiUploadStability = {
      pass: totalLeaked === 0 && longCompleted >= 20,
      consecutiveUploads: 5,
      longStreamFramesSubmitted: 120,
      longStreamCompleted: longCompleted,
      longStreamDroppedPending: longStats.droppedPending,
      heapBeforeMB: Number(heapBefore.toFixed(1)),
      heapAfterMB: Number(heapAfter.toFixed(1)),
      heapDeltaMB: Number((heapAfter - heapBefore).toFixed(1)),
      leakedBitmaps: totalLeaked,
    };
  }

  // --- Test E: Unsupported Browser Fallback + Non-Blocking Playback + Crash Respawn Recovery ---
  {
    const target = { x: 48, y: 42, size: 48, alpha: 0.42 };
    const wm = compositeWatermark(bgA, w, h, [target]);
    const pausedVideo = { videoWidth: w, videoHeight: h, readyState: 4, paused: true, ended: false, currentTime: 0, _data: wm };
    const playingVideo = { videoWidth: w, videoHeight: h, readyState: 4, paused: false, ended: false, currentTime: 0.1, _data: wm };

    // E1: Explicit fallback (paused frame restores; active playback never blocks main thread)
    let fallbackRes = null;
    let fallbackPixels = null;
    let degradedPlayingRes = null;
    const schedFallback = VEngine.createVideoPreviewScheduler({
      forceFallback: true,
      onResult: (r) => {
        if (r.status === "preview_degraded") {
          degradedPlayingRes = r;
        } else {
          fallbackRes = r;
          if (r.fallbackCanvas) fallbackPixels = new Uint8ClampedArray(r.fallbackCanvas._data);
        }
      },
    });
    schedFallback.submitFrame(pausedVideo, { preset: "auto" }, null, true, 0);
    await waitForCondition(() => fallbackRes !== null, 5000);
    const tPlay0 = performance.now();
    schedFallback.submitFrame(playingVideo, { preset: "auto" }, null, false, 0.1);
    const playSubmitMs = performance.now() - tPlay0;
    await waitForCondition(() => degradedPlayingRes !== null, 2000);
    const fbQuality = fallbackPixels
      ? measureRegionPSNR(fallbackPixels, bgA, w, h, target)
      : { mae: 999, psnr: 0 };
    const fbMode = schedFallback.getStats().mode;
    schedFallback.dispose();

    // E2: Runtime worker crashes mid-frame -> automatic respawn recovery, then safe fallback after maxWorkerRestarts
    let spawnCount = 0;
    let crashRecoveredRes = null;
    const schedCrash = VEngine.createVideoPreviewScheduler({
      maxWorkerRestarts: 2,
      customWorkerFactory: () => {
        spawnCount++;
        const fakeWorker = {
          onmessage: null,
          onerror: null,
          postMessage(msg) {
            if (msg.type === "init") {
              setTimeout(() => fakeWorker.onmessage && fakeWorker.onmessage({ data: { type: "ready" } }), 5);
            } else if (msg.type === "processFrame") {
              if (msg.bitmap && msg.bitmap.close) msg.bitmap.close();
              // Simulate repeated worker crashes until fallback kicks in
              setTimeout(() => fakeWorker.onerror && fakeWorker.onerror(new Error("Simulated crash")), 10);
            }
          },
          terminate() {},
        };
        return fakeWorker;
      },
      captureBitmap: (src) =>
        Promise.resolve({ width: src.videoWidth, height: src.videoHeight, _data: src._data, close() {} }),
      onResult: (r) => {
        crashRecoveredRes = r;
      },
    });
    await sleep(20);
    schedCrash.submitFrame(pausedVideo, { preset: "auto" }, null, true, 0);
    await waitForCondition(() => crashRecoveredRes !== null, 5000);
    const crashStats = schedCrash.getStats();
    schedCrash.dispose();

    results.fallbackAndCrashRecovery = {
      pass:
        fbMode === "fallback" &&
        Boolean(fallbackRes && fallbackRes.restored) &&
        fbQuality.psnr >= 35 &&
        Boolean(degradedPlayingRes && degradedPlayingRes.status === "preview_degraded") &&
        playSubmitMs < 10 &&
        crashStats.workerRestarts === 2 &&
        spawnCount === 3 &&
        crashStats.mode === "fallback" &&
        Boolean(crashRecoveredRes && crashRecoveredRes.restored),
      fallbackMode: fbMode,
      fallbackPsnr: Number(fbQuality.psnr.toFixed(1)),
      activePlaybackDegradedNonBlocking: Boolean(degradedPlayingRes && playSubmitMs < 10),
      workerRestartsBeforeFallback: crashStats.workerRestarts,
      crashRecoveredMode: crashStats.mode,
      crashRecoveredRestored: Boolean(crashRecoveredRes && crashRecoveredRes.restored),
    };
  }

  return results;
}

// ---------------------------------------------------------------------------
// Main Runner
// ---------------------------------------------------------------------------
async function main() {
  await WEngine.preloadMasks();

  console.log("=== ClearWatermark Video Playback Benchmark (BEFORE Sync vs AFTER Real Worker Thread) ===");

  const matrix = [
    ["720p @ 30fps", 1280, 720, 48, 30, 26],
    ["720p @ 60fps", 1280, 720, 48, 60, 26],
    ["1080p @ 30fps", 1920, 1080, 64, 30, 26],
    ["1080p @ 60fps", 1920, 1080, 64, 60, 26],
    ["1440p @ 30fps", 2560, 1440, 80, 30, 26],
    ["4K UHD @ 30fps", 3840, 2160, 96, 30, 26],
    ["4K UHD @ 60fps", 3840, 2160, 96, 60, 26],
  ];

  const matrixResults = [];
  for (const [label, w, h, size, fps, frames] of matrix) {
    const r = await runResolutionBenchmark(label, w, h, size, fps, frames);
    matrixResults.push(r);
    console.log(JSON.stringify(r));
  }

  console.log("\n=== Interactive, Dynamic, Memory & Fallback Stress Tests ===");
  const stress = await runInteractiveAndStressTests();
  for (const [key, val] of Object.entries(stress)) {
    console.log(JSON.stringify({ test: key, ...val }));
  }

  const allMatrixPass = matrixResults.every(
    (r) =>
      r.after.mainSubmitMaxMs < r.frameBudgetMs &&
      r.after.psnr >= 35 &&
      r.after.outsidePx === 0 &&
      r.after.leakedBitmaps === 0 &&
      r.after.maxInFlight <= 1 &&
      r.after.maxPending <= 1
  );
  const allStressPass = Object.values(stress).every((s) => s.pass);

  console.log(
    `\nSUMMARY: Matrix=${allMatrixPass ? "PASS" : "FAIL"} (${matrixResults.length}/${matrixResults.length}) | Stress=${allStressPass ? "PASS" : "FAIL"} (${Object.values(stress).filter((s) => s.pass).length}/${Object.keys(stress).length})`
  );
  if (!allMatrixPass || !allStressPass) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
