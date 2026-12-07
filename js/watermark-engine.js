/**
 * watermark-engine.js
 * Pure client-side full-frame, position-independent reverse-alpha unblending engine.
 * Zero external dependencies, zero API calls, 100% static browser execution.
 *
 * Pipeline:
 *   1. Full-frame multi-scale 2-level image pyramid with O(1) gradient-energy SAT pruning
 *      (scans 100% of the image area with zero corner or edge bias)
 *   2. Spatial non-maximum suppression (NMS) across the entire frame to collect
 *      multiple spatially distinct candidates at any position and scale
 *   3. Native 1px resolution refinement on top candidates
 *   4. Multi-signal validation per candidate:
 *        - 2D Gradient-Normal NCC
 *        - 4-quadrant symmetric arc agreement
 *        - Same-radius 4-arm concavity & flat-plateau invariant (rejects blobs, diamonds, lens flares)
 *        - Independent RGB matched cross-edge opacity estimation with background-gradient
 *          rejection, MAD outlier filtering, and physical C >= alpha * W bound
 *   5. Post-refinement IoU/distance NMS so overlapping hits never double-restore,
 *      while multiple genuine watermarks are independently calibrated and restored
 *   6. Confidence-gated reverse-alpha unblending: I = (C - alpha * W) / (1 - alpha)
 *   7. Evidence-gated 4-axis structure-preserving boundary ringing cleanup
 */
(function () {
  "use strict";

  const GLOBAL_SCOPE =
    typeof window !== "undefined"
      ? window
      : typeof self !== "undefined"
        ? self
        : globalThis;

  function createCanvasSurface(w, h) {
    if (typeof document !== "undefined" && typeof document.createElement === "function") {
      const c = document.createElement("canvas");
      c.width = w;
      c.height = h;
      return c;
    }
    if (typeof OffscreenCanvas !== "undefined") {
      return new OffscreenCanvas(w, h);
    }
    throw new Error("Canvas surface unavailable in this runtime.");
  }

  const MASK_PATHS = {
    48: "./assets/masks/bg_48.png?v=2",
    96: "./assets/masks/bg_96.png?v=2",
  };

  const ALPHA_THRESHOLD = 0.002;
  const MAX_ALPHA = 0.96;
  const BASE_MASK_PEAK = 127 / 255; // 0.49804 peak stored inside pre-extracted bg_48/bg_96 PNGs

  // Configurable detection & restoration confidence thresholds
  const DEFAULT_CONFIG = {
    coarseGradThreshold: 0.36,
    detectGradThreshold: 0.69,
    highConfGradThreshold: 0.75,
    lockedVerifyThreshold: 0.42,
    minQuadrantScore: 0.32,
    minQuadrantsPassing: 3,
    minQuadrantMedian: 0.60,
    minQuadrantMin: 0.22,
    minPositiveStepFraction: 0.68,
    minConcaveArmsPassing: 3,
    maxLensFlareCoreRatio: 0.68,
    maxChannelSpread: 0.13,
    maxBgGradientForPair: 30,
    maxPairMad: 0.13,
    minRestoreConfidence: 0.50,
    highConfidenceThreshold: 0.74,
    lowConfidenceDamping: 0.65,
    maxCoarseCandidates: 18,
    maxRefineCandidates: 14,
    maxWatermarksPerFrame: 6,
  };

  let activeConfig = { ...DEFAULT_CONFIG };

  const maskCache = {
    48: null,
    96: null,
    custom: null,
  };

  let customMaskVersion = 0;

  const scaledMaskMemo = new Map();
  const gradTemplateMemo = new Map();
  const edgePairsMemo = new Map();

  // Reusable typed-array scratch pool to minimize GC churn during video & 4K processing
  const scratchPool = {
    coarseCanvas: null,
    coarseCtx: null,
    gray: null,
    smoothGray: null,
    gx: null,
    gy: null,
    engSat: null,
    band: null,
    copy: null,
    sortBuf: null,
    absDevBuf: null,
    inR: null,
    inG: null,
    inB: null,
    outR: null,
    outG: null,
    outB: null,
    pairR: null,
    pairG: null,
    pairB: null,
  };

  function ensureFloat32(key, minLen) {
    let buf = scratchPool[key];
    if (!buf || buf.length < minLen || buf.length > Math.max(65536, minLen * 4)) {
      buf = new Float32Array(Math.max(256, minLen));
      scratchPool[key] = buf;
    }
    return buf;
  }

  function ensureFloat64(key, minLen) {
    let buf = scratchPool[key];
    if (!buf || buf.length < minLen || buf.length > Math.max(65536, minLen * 4)) {
      buf = new Float64Array(Math.max(256, minLen));
      scratchPool[key] = buf;
    }
    return buf;
  }

  function ensureUint8(key, minLen) {
    let buf = scratchPool[key];
    if (!buf || buf.length < minLen || buf.length > Math.max(65536, minLen * 4)) {
      buf = new Uint8Array(Math.max(256, minLen));
      scratchPool[key] = buf;
    }
    return buf;
  }

  function ensureUint8Clamped(key, minLen) {
    let buf = scratchPool[key];
    if (!buf || buf.length < minLen || buf.length > Math.max(131072, minLen * 4)) {
      buf = new Uint8ClampedArray(Math.max(256, minLen));
      scratchPool[key] = buf;
    }
    return buf;
  }

  function getCoarseCanvas(w, h) {
    if (!scratchPool.coarseCanvas) {
      scratchPool.coarseCanvas = createCanvasSurface(w, h);
      scratchPool.coarseCtx = scratchPool.coarseCanvas.getContext("2d", {
        willReadFrequently: true,
      });
    }
    if (scratchPool.coarseCanvas.width !== w || scratchPool.coarseCanvas.height !== h) {
      scratchPool.coarseCanvas.width = w;
      scratchPool.coarseCanvas.height = h;
    }
    return scratchPool.coarseCtx;
  }

  function releaseBuffers() {
    if (scratchPool.coarseCanvas) {
      scratchPool.coarseCanvas.width = 0;
      scratchPool.coarseCanvas.height = 0;
      scratchPool.coarseCanvas = null;
      scratchPool.coarseCtx = null;
    }
    scratchPool.gray = null;
    scratchPool.smoothGray = null;
    scratchPool.gx = null;
    scratchPool.gy = null;
    scratchPool.engSat = null;
    scratchPool.band = null;
    scratchPool.copy = null;
    scratchPool.sortBuf = null;
    scratchPool.absDevBuf = null;
    scratchPool.inR = null;
    scratchPool.inG = null;
    scratchPool.inB = null;
    scratchPool.outR = null;
    scratchPool.outG = null;
    scratchPool.outB = null;
    scratchPool.pairR = null;
    scratchPool.pairG = null;
    scratchPool.pairB = null;
  }

  function configure(overrides = {}) {
    activeConfig = { ...activeConfig, ...overrides };
    return { ...activeConfig };
  }

  function getConfig() {
    return { ...activeConfig };
  }

  function getCustomMaskVersion() {
    return customMaskVersion;
  }

  /**
   * Procedural fallback matching the exact measured Gemini 4-pointed sparkle curve.
   */
  function buildProceduralMask(size) {
    const data = new Float32Array(size * size);
    const half = size / 2;
    const u1 = 0.29;
    const v1 = 0.385;

    const SAMPLES = 256;
    const boundaryX = new Float32Array(SAMPLES + 1);
    const curvePts = [];
    for (let s = 0; s <= 400; s++) {
      const t = s / 400;
      const mt = 1 - t;
      const cx = 3 * mt * mt * t * u1 + 3 * mt * t * t * v1 + t * t * t;
      const cy = mt * mt * mt + 3 * mt * mt * t * v1 + 3 * mt * t * t * u1;
      curvePts.push([cx, cy]);
    }

    for (let i = 0; i <= SAMPLES; i++) {
      const targetY = i / SAMPLES;
      let bestX = 0;
      let bestDiff = 1e9;
      for (let k = 0; k < curvePts.length; k++) {
        const diff = Math.abs(curvePts[k][1] - targetY);
        if (diff < bestDiff) {
          bestDiff = diff;
          bestX = curvePts[k][0];
        }
      }
      boundaryX[i] = bestX;
    }

    const ss = 4;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        let hits = 0;
        for (let sy = 0; sy < ss; sy++) {
          for (let sx = 0; sx < ss; sx++) {
            const nx = Math.abs((x + (sx + 0.5) / ss - half) / half);
            const ny = Math.abs((y + (sy + 0.5) / ss - half) / half);
            if (nx <= 1 && ny <= 1) {
              const idx = Math.min(SAMPLES, Math.round(ny * SAMPLES));
              if (nx <= boundaryX[idx]) hits++;
            }
          }
        }
        data[y * size + x] = (hits / (ss * ss)) * BASE_MASK_PEAK;
      }
    }

    return {
      width: size,
      height: size,
      alphaMap: data,
      peak: BASE_MASK_PEAK,
      source: "procedural",
      cacheKey: `proc_${size}`,
    };
  }

  function extractAlphaMapFromImage(img, cacheKey) {
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    const canvas = createCanvasSurface(w, h);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);
    const pixels = ctx.getImageData(0, 0, w, h).data;
    canvas.width = 0;
    canvas.height = 0;

    let hasTransparency = false;
    for (let i = 3; i < pixels.length; i += 4) {
      if (pixels[i] < 250) {
        hasTransparency = true;
        break;
      }
    }

    const alphaMap = new Float32Array(w * h);
    let peak = 0;
    for (let i = 0; i < w * h; i++) {
      const idx = i * 4;
      let a;
      if (hasTransparency) {
        const luma = Math.max(pixels[idx], pixels[idx + 1], pixels[idx + 2]) / 255;
        a = (pixels[idx + 3] / 255) * (luma > 0.05 ? 1 : luma);
      } else {
        a = Math.max(pixels[idx], pixels[idx + 1], pixels[idx + 2]) / 255;
      }
      alphaMap[i] = a;
      if (a > peak) peak = a;
    }

    return {
      width: w,
      height: h,
      alphaMap,
      peak: peak > 0.05 ? peak : BASE_MASK_PEAK,
      source: "asset",
      cacheKey,
    };
  }

  function clearDerivedCaches() {
    scaledMaskMemo.clear();
    gradTemplateMemo.clear();
    edgePairsMemo.clear();
  }

  function loadMaskAsset(size) {
    if (maskCache[size]) return Promise.resolve(maskCache[size]);
    if (typeof Image === "undefined") {
      // Dedicated Web Worker path: fetch PNG + createImageBitmap, with procedural fallback
      if (typeof fetch === "function" && typeof createImageBitmap === "function") {
        const assetUrl = MASK_PATHS[size].replace(/^\.\//, "../");
        return fetch(assetUrl)
          .then((resp) => (resp.ok ? resp.blob() : Promise.reject(new Error("Mask fetch failed"))))
          .then((blob) => createImageBitmap(blob))
          .then((bmp) => {
            try {
              const parsed = extractAlphaMapFromImage(bmp, `asset_${size}`);
              maskCache[size] = parsed;
              clearDerivedCaches();
              return parsed;
            } finally {
              if (bmp && typeof bmp.close === "function") bmp.close();
            }
          })
          .catch(() => {
            const fallback = buildProceduralMask(size);
            maskCache[size] = fallback;
            return fallback;
          });
      }
      const fallback = buildProceduralMask(size);
      maskCache[size] = fallback;
      return Promise.resolve(fallback);
    }

    return new Promise((resolve) => {
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => {
        try {
          const parsed = extractAlphaMapFromImage(img, `asset_${size}`);
          maskCache[size] = parsed;
          clearDerivedCaches();
          resolve(parsed);
        } catch {
          const fallback = buildProceduralMask(size);
          maskCache[size] = fallback;
          resolve(fallback);
        }
      };
      img.onerror = () => {
        const fallback = buildProceduralMask(size);
        maskCache[size] = fallback;
        resolve(fallback);
      };
      img.src = MASK_PATHS[size];
    });
  }

  function exportMasksForWorker() {
    const serialize = (m) =>
      m
        ? {
            width: m.width,
            height: m.height,
            alphaMap: new Float32Array(m.alphaMap),
            peak: m.peak,
            source: m.source,
            cacheKey: m.cacheKey,
            version: m.version || 0,
            name: m.name || "",
          }
        : null;
    return {
      48: serialize(maskCache[48]),
      96: serialize(maskCache[96]),
      custom: serialize(maskCache.custom),
      customMaskVersion,
    };
  }

  function setPreloadedMasks(payload) {
    if (!payload) return;
    const hydrate = (raw) =>
      raw && raw.alphaMap
        ? {
            width: raw.width,
            height: raw.height,
            alphaMap:
              raw.alphaMap instanceof Float32Array
                ? raw.alphaMap
                : new Float32Array(raw.alphaMap),
            peak: raw.peak || BASE_MASK_PEAK,
            source: raw.source || "asset",
            cacheKey: raw.cacheKey || `hydrated_${raw.width}`,
            version: raw.version || 0,
            name: raw.name || "",
          }
        : null;

    if (payload[48]) maskCache[48] = hydrate(payload[48]);
    if (payload[96]) maskCache[96] = hydrate(payload[96]);
    if ("custom" in payload) {
      maskCache.custom = hydrate(payload.custom);
      if (Number.isFinite(payload.customMaskVersion)) {
        customMaskVersion = payload.customMaskVersion;
      }
    }
    clearDerivedCaches();
  }

  async function preloadMasks() {
    await Promise.all([loadMaskAsset(48), loadMaskAsset(96)]);
    return true;
  }

  function loadCustomMaskFile(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        try {
          customMaskVersion++;
          const parsed = extractAlphaMapFromImage(img, `custom_v${customMaskVersion}`);
          parsed.name = file.name;
          parsed.version = customMaskVersion;
          maskCache.custom = parsed;
          for (const key of edgePairsMemo.keys()) {
            if (key.startsWith("custom_")) edgePairsMemo.delete(key);
          }
          URL.revokeObjectURL(url);
          resolve(parsed);
        } catch (err) {
          URL.revokeObjectURL(url);
          reject(err);
        }
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error("Could not decode custom alpha mask image."));
      };
      img.src = url;
    });
  }

  function hasCustomMask() {
    return Boolean(maskCache.custom);
  }

  function getBase96Mask() {
    if (!maskCache[96]) maskCache[96] = buildProceduralMask(96);
    return maskCache[96];
  }

  function getResizedSquareMask(targetSize) {
    const sz = Math.max(10, Math.round(targetSize));
    if (sz === 96 && maskCache[96]) return maskCache[96];
    if (sz === 48 && maskCache[48]) return maskCache[48];

    if (scaledMaskMemo.has(sz)) return scaledMaskMemo.get(sz);

    const srcMask = getBase96Mask();
    const out = getScaledMask(srcMask, sz / srcMask.width);
    if (scaledMaskMemo.size > 180) scaledMaskMemo.clear();
    scaledMaskMemo.set(sz, out);
    return out;
  }

  function getScaledMask(mask, scale) {
    if (!mask) return null;
    if (Math.abs(scale - 1) < 0.005) return mask;

    const outW = Math.max(8, Math.round(mask.width * scale));
    const outH = Math.max(8, Math.round(mask.height * scale));
    const out = new Float32Array(outW * outH);
    const src = mask.alphaMap;
    const sw = mask.width;
    const sh = mask.height;

    for (let y = 0; y < outH; y++) {
      const sy = ((y + 0.5) / outH) * sh - 0.5;
      const y0 = Math.max(0, Math.min(sh - 1, Math.floor(sy)));
      const y1 = Math.max(0, Math.min(sh - 1, y0 + 1));
      const fy = Math.max(0, Math.min(1, sy - y0));

      for (let x = 0; x < outW; x++) {
        const sx = ((x + 0.5) / outW) * sw - 0.5;
        const x0 = Math.max(0, Math.min(sw - 1, Math.floor(sx)));
        const x1 = Math.max(0, Math.min(sw - 1, x0 + 1));
        const fx = Math.max(0, Math.min(1, sx - x0));

        const top = src[y0 * sw + x0] + (src[y0 * sw + x1] - src[y0 * sw + x0]) * fx;
        const bot = src[y1 * sw + x0] + (src[y1 * sw + x1] - src[y1 * sw + x0]) * fx;
        out[y * outW + x] = top + (bot - top) * fy;
      }
    }

    return {
      width: outW,
      height: outH,
      alphaMap: out,
      peak: mask.peak,
      source: mask.source,
      cacheKey: `${mask.cacheKey || "m"}_${outW}x${outH}`,
    };
  }

  function rgbaToGrayPooled(data, w, h) {
    const n = w * h;
    const gray = ensureFloat32("gray", n);
    for (let i = 0; i < n; i++) {
      const p = i * 4;
      gray[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
    }
    return gray;
  }

  /**
   * Compute central-difference 2D gradient fields into reusable scratch buffers.
   */
  function computeGradFieldsPooled(data, w, h) {
    const n = w * h;
    const gray = rgbaToGrayPooled(data, w, h);
    const gx = ensureFloat32("gx", n);
    const gy = ensureFloat32("gy", n);

    for (let x = 0; x < w; x++) {
      gx[x] = 0;
      gy[x] = 0;
      const b = (h - 1) * w + x;
      gx[b] = 0;
      gy[b] = 0;
    }

    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      gx[row] = 0;
      gy[row] = 0;
      gx[row + w - 1] = 0;
      gy[row + w - 1] = 0;
      for (let x = 1; x < w - 1; x++) {
        const idx = row + x;
        gx[idx] = (gray[idx + 1] - gray[idx - 1]) * 0.5;
        gy[idx] = (gray[idx + w] - gray[idx - w]) * 0.5;
      }
    }
    return { gx, gy, gray, w, h };
  }

  /**
   * Compute 3x3 binomial-smoothed coarse gradient fields PLUS a 2D Summed Area Table
   * (Integral Image) of gradient energy gx^2 + gy^2 for O(1) flat-region skipping.
   */
  function computeCoarseGradWithSAT(data, w, h) {
    const n = w * h;
    const rawGray = rgbaToGrayPooled(data, w, h);
    const smoothGray = ensureFloat32("smoothGray", n);

    for (let y = 0; y < h; y++) {
      const row = y * w;
      const yUp = y > 0 ? (y - 1) * w : row;
      const yDn = y < h - 1 ? (y + 1) * w : row;
      for (let x = 0; x < w; x++) {
        const xm = x > 0 ? x - 1 : x;
        const xp = x < w - 1 ? x + 1 : x;
        smoothGray[row + x] =
          (rawGray[yUp + xm] +
            2 * rawGray[yUp + x] +
            rawGray[yUp + xp] +
            2 * rawGray[row + xm] +
            4 * rawGray[row + x] +
            2 * rawGray[row + xp] +
            rawGray[yDn + xm] +
            2 * rawGray[yDn + x] +
            rawGray[yDn + xp]) *
          0.0625;
      }
    }

    const gx = ensureFloat32("gx", n);
    const gy = ensureFloat32("gy", n);
    gx.fill(0, 0, n);
    gy.fill(0, 0, n);

    const satW = w + 1;
    const sat = ensureFloat64("engSat", satW * (h + 1));
    sat.fill(0, 0, satW);

    for (let y = 0; y < h; y++) {
      const row = y * w;
      const satRow = (y + 1) * satW;
      const satPrev = y * satW;
      sat[satRow] = 0;
      let rowSum = 0;

      for (let x = 0; x < w; x++) {
        let e = 0;
        if (y >= 1 && y < h - 1 && x >= 1 && x < w - 1) {
          const idx = row + x;
          const vx = (smoothGray[idx + 1] - smoothGray[idx - 1]) * 0.5;
          const vy = (smoothGray[idx + w] - smoothGray[idx - w]) * 0.5;
          gx[idx] = vx;
          gy[idx] = vy;
          e = vx * vx + vy * vy;
        }
        rowSum += e;
        sat[satRow + x + 1] = sat[satPrev + x + 1] + rowSum;
      }
    }

    return { gx, gy, gray: smoothGray, w, h, sat, satW };
  }

  function boxEnergyFromSAT(grad, x, y, s) {
    const sat = grad.sat;
    const sw = grad.satW;
    const x2 = x + s;
    const y2 = y + s;
    return sat[y2 * sw + x2] - sat[y * sw + x2] - sat[y2 * sw + x] + sat[y * sw + x];
  }

  /**
   * Build a unit-norm 2D Gradient-Normal perimeter template with quadrant indices.
   */
  function getGradTemplate(size, stride = 1) {
    const key = stride === 1 ? size : `${size}_s${stride}`;
    if (gradTemplateMemo.has(key)) return gradTemplateMemo.get(key);

    const mask = getResizedSquareMask(size);
    const a = mask.alphaMap;
    const peak = mask.peak || BASE_MASK_PEAK;
    const magSqThresh = peak * peak * 0.006;
    const half = size * 0.5;

    const pts = [];
    const quadIdx = [];
    let norm2 = 0;
    const quadNorm2 = [0, 0, 0, 0];
    let seen = 0;

    for (let y = 1; y < size - 1; y++) {
      const row = y * size;
      const qy = y < half ? 0 : 2;
      for (let x = 1; x < size - 1; x++) {
        const idx = row + x;
        const mgx = (a[idx + 1] - a[idx - 1]) * 0.5;
        const mgy = (a[idx + size] - a[idx - size]) * 0.5;
        const m2 = mgx * mgx + mgy * mgy;
        if (m2 >= magSqThresh) {
          seen++;
          if (stride > 1 && seen % stride !== 0) continue;
          const q = qy + (x < half ? 0 : 1);
          pts.push(x, y, mgx, mgy);
          quadIdx.push(q);
          norm2 += m2;
          quadNorm2[q] += m2;
        }
      }
    }

    const norm = Math.sqrt(norm2) || 1;
    const quadNormScale = quadNorm2.map((q2) => (q2 > 0 ? norm / Math.sqrt(q2) : 0));

    for (let i = 0; i < pts.length; i += 4) {
      pts[i + 2] /= norm;
      pts[i + 3] /= norm;
    }

    const tmpl = {
      size,
      n: pts.length / 4,
      pts: new Float32Array(pts),
      quads: new Uint8Array(quadIdx),
      quadNormScale: new Float32Array(quadNormScale),
    };

    if (gradTemplateMemo.size > 280) gradTemplateMemo.clear();
    gradTemplateMemo.set(key, tmpl);
    return tmpl;
  }

  function evalGradNCC(grad, x, y, tmpl) {
    const s = tmpl.size;
    const w = grad.w;
    const h = grad.h;
    if (x < 0 || y < 0 || x + s > w || y + s > h) return -1;

    const gx = grad.gx;
    const gy = grad.gy;
    const pts = tmpl.pts;
    const len = pts.length;
    let dot = 0;
    let eng = 0;

    for (let i = 0; i < len; i += 4) {
      const idx = (y + pts[i + 1]) * w + (x + pts[i]);
      const igx = gx[idx];
      const igy = gy[idx];
      dot += igx * pts[i + 2] + igy * pts[i + 3];
      eng += igx * igx + igy * igy;
    }

    if (eng < 3.5 * tmpl.n) return -1;
    return dot / Math.sqrt(eng);
  }

  function evalQuadrantGradNCC(grad, x, y, tmpl) {
    const s = tmpl.size;
    const w = grad.w;
    const h = grad.h;
    if (x < 0 || y < 0 || x + s > w || y + s > h) {
      return { scores: [-1, -1, -1, -1], passing: 0, minScore: -1, medianScore: -1 };
    }

    const gx = grad.gx;
    const gy = grad.gy;
    const pts = tmpl.pts;
    const quads = tmpl.quads;
    const qScale = tmpl.quadNormScale;

    const qDot = [0, 0, 0, 0];
    const qEng = [0, 0, 0, 0];
    const qCnt = [0, 0, 0, 0];

    const n = tmpl.n;
    for (let k = 0; k < n; k++) {
      const i = k * 4;
      const q = quads[k];
      const idx = (y + pts[i + 1]) * w + (x + pts[i]);
      const igx = gx[idx];
      const igy = gy[idx];
      qDot[q] += igx * pts[i + 2] + igy * pts[i + 3];
      qEng[q] += igx * igx + igy * igy;
      qCnt[q]++;
    }

    const scores = [0, 0, 0, 0];
    let passing = 0;
    for (let q = 0; q < 4; q++) {
      if (qEng[q] < 3 * qCnt[q] || qScale[q] === 0) {
        scores[q] = 0;
      } else {
        scores[q] = (qDot[q] * qScale[q]) / Math.sqrt(qEng[q]);
      }
      if (scores[q] >= activeConfig.minQuadrantScore) passing++;
    }

    const sorted = [...scores].sort((a, b) => a - b);
    const medianScore = (sorted[1] + sorted[2]) * 0.5;
    return {
      scores,
      passing,
      minScore: sorted[0],
      medianScore,
    };
  }

  function getMatchedEdgePairs(mask) {
    const key = mask.cacheKey || `m_${mask.width}x${mask.height}`;
    if (edgePairsMemo.has(key)) return edgePairsMemo.get(key);

    const mw = mask.width;
    const mh = mask.height;
    const a = mask.alphaMap;
    const peak = mask.peak || BASE_MASK_PEAK;
    const insideThresh = peak * 0.88;
    const outsideThresh = peak * 0.015;
    const gradThresh = peak * 0.12;

    const baseStep = Math.max(2.0, Math.min(4.0, Math.min(mw, mh) * 0.075));
    const stepCandidates = [baseStep, baseStep * 1.35, Math.max(1.8, baseStep * 0.75)];
    const stride = mw >= 80 ? 2 : 1;

    const pairs = [];

    for (let y = 1; y < mh - 1; y += stride) {
      const row = y * mw;
      for (let x = 1; x < mw - 1; x += stride) {
        const idx = row + x;
        const mgx = (a[idx + 1] - a[idx - 1]) * 0.5;
        const mgy = (a[idx + mw] - a[idx - mw]) * 0.5;
        const mag = Math.hypot(mgx, mgy);
        if (mag < gradThresh) continue;

        const ux = mgx / mag;
        const uy = mgy / mag;

        for (let k = 0; k < stepCandidates.length; k++) {
          const d = stepCandidates[k];
          const inX = Math.round(x + ux * d);
          const inY = Math.round(y + uy * d);
          const outX = Math.round(x - ux * d);
          const outY = Math.round(y - uy * d);
          const out2X = Math.round(x - ux * (d + 2.0));
          const out2Y = Math.round(y - uy * (d + 2.0));

          if (inX < 0 || inX >= mw || inY < 0 || inY >= mh) continue;
          if (a[inY * mw + inX] < insideThresh) continue;

          const outA =
            outX >= 0 && outX < mw && outY >= 0 && outY < mh ? a[outY * mw + outX] : 0;
          if (outA > outsideThresh) continue;

          pairs.push(inX, inY, outX, outY, out2X, out2Y);
          break;
        }
      }
    }

    const result = new Int16Array(pairs);
    if (edgePairsMemo.size > 160) edgePairsMemo.clear();
    edgePairsMemo.set(key, result);
    return result;
  }

  function quantileTyped(src, count, q) {
    if (count <= 0) return 0;
    const tmp = ensureFloat32("sortBuf", count);
    for (let i = 0; i < count; i++) tmp[i] = src[i];
    const view = tmp.subarray(0, count);
    view.sort();
    const idx = Math.max(0, Math.min(count - 1, Math.floor((count - 1) * q)));
    return view[idx];
  }

  function robustChannelEstimate(samples, count) {
    if (count < 6) {
      return { valid: false, value: 0, mad: 1, inlierCount: 0, inlierRatio: 0 };
    }

    const med0 = quantileTyped(samples, count, 0.5);
    const absDev = ensureFloat32("absDevBuf", count);
    for (let i = 0; i < count; i++) {
      absDev[i] = Math.abs(samples[i] - med0);
    }
    const mad = quantileTyped(absDev, count, 0.5);
    const sigma = Math.max(0.018, 1.4826 * mad);
    const cutoff = 2.5 * sigma;

    const tmp = ensureFloat32("sortBuf", count);
    let inlierCount = 0;
    for (let i = 0; i < count; i++) {
      if (Math.abs(samples[i] - med0) <= cutoff) {
        tmp[inlierCount++] = samples[i];
      }
    }

    if (inlierCount < 5) {
      return { valid: false, value: med0, mad, inlierCount, inlierRatio: inlierCount / count };
    }

    const view = tmp.subarray(0, inlierCount);
    view.sort();

    const trim = Math.floor(inlierCount * 0.15);
    const lo = trim;
    const hi = Math.max(lo + 1, inlierCount - trim);
    let sum = 0;
    for (let i = lo; i < hi; i++) sum += view[i];
    const value = sum / (hi - lo);

    return {
      valid: true,
      value,
      mad,
      inlierCount,
      inlierRatio: inlierCount / count,
    };
  }

  /**
   * Per-channel adaptive opacity estimation using background-gradient-filtered
   * Matched Cross-Edge Pairs + MAD outlier rejection, bounded by physical C >= alpha * W.
   */
  function estimateEffectiveAlpha(data, rw, rh, rx0, ry0, geo) {
    const alphaMap = geo.mask.alphaMap;
    const mw = geo.width;
    const mh = geo.height;
    const peak = geo.mask.peak || BASE_MASK_PEAK;
    const W = geo.watermarkValue;
    const insideThresh = peak * 0.85;

    const maxPixels = rw * rh;
    const inR = ensureFloat32("inR", maxPixels);
    const inG = ensureFloat32("inG", maxPixels);
    const inB = ensureFloat32("inB", maxPixels);
    const outR = ensureFloat32("outR", maxPixels);
    const outG = ensureFloat32("outG", maxPixels);
    const outB = ensureFloat32("outB", maxPixels);

    let inCnt = 0;
    let outCnt = 0;

    const step = mw >= 80 ? 2 : 1;
    for (let row = 0; row < rh; row += step) {
      const my = ry0 + row - geo.y;
      for (let col = 0; col < rw; col += step) {
        const mx = rx0 + col - geo.x;
        const p = (row * rw + col) * 4;
        const r = data[p];
        const g = data[p + 1];
        const b = data[p + 2];

        if (my >= 0 && my < mh && mx >= 0 && mx < mw) {
          const a = alphaMap[my * mw + mx];
          if (a >= insideThresh) {
            inR[inCnt] = r;
            inG[inCnt] = g;
            inB[inCnt] = b;
            inCnt++;
          } else if (a < 0.005) {
            outR[outCnt] = r;
            outG[outCnt] = g;
            outB[outCnt] = b;
            outCnt++;
          }
        } else {
          outR[outCnt] = r;
          outG[outCnt] = g;
          outB[outCnt] = b;
          outCnt++;
        }
      }
    }

    if (inCnt < 10) {
      return {
        detectedAlpha: 0,
        multipliers: [0, 0, 0],
        detected: false,
        alphaSource: "unreliable",
        alphaConfidence: 0,
        positiveStepFrac: 0,
        inlierCount: 0,
        mad: 1,
        channelAlpha: [0, 0, 0],
      };
    }

    // Physical compositing constraint C >= alpha * W => alpha <= (p05 + 4) / W
    const p05In = [
      quantileTyped(inR, inCnt, 0.05),
      quantileTyped(inG, inCnt, 0.05),
      quantileTyped(inB, inCnt, 0.05),
    ];
    const capByChannel = [
      Math.max(0, Math.min(MAX_ALPHA, (p05In[0] + 4) / Math.max(1, W))),
      Math.max(0, Math.min(MAX_ALPHA, (p05In[1] + 4) / Math.max(1, W))),
      Math.max(0, Math.min(MAX_ALPHA, (p05In[2] + 4) / Math.max(1, W))),
    ];
    const minPhysicalCap = Math.min(capByChannel[0], capByChannel[1], capByChannel[2]);

    const pairs = getMatchedEdgePairs(geo.mask);
    const numPairs = pairs.length / 6;
    const pairBufs = [
      ensureFloat32("pairR", Math.max(32, numPairs)),
      ensureFloat32("pairG", Math.max(32, numPairs)),
      ensureFloat32("pairB", Math.max(32, numPairs)),
    ];
    const pairCounts = [0, 0, 0];
    const maxBgGrad = activeConfig.maxBgGradientForPair;

    let totalValidLumaPairs = 0;
    let positiveLumaPairs = 0;
    let rejectedGradientPairs = 0;

    for (let i = 0; i < pairs.length; i += 6) {
      const inCol = geo.x + pairs[i] - rx0;
      const inRow = geo.y + pairs[i + 1] - ry0;
      const outCol = geo.x + pairs[i + 2] - rx0;
      const outRow = geo.y + pairs[i + 3] - ry0;
      const out2Col = geo.x + pairs[i + 4] - rx0;
      const out2Row = geo.y + pairs[i + 5] - ry0;

      if (
        inCol < 1 ||
        inCol >= rw - 1 ||
        inRow < 1 ||
        inRow >= rh - 1 ||
        outCol < 1 ||
        outCol >= rw - 1 ||
        outRow < 1 ||
        outRow >= rh - 1
      ) {
        continue;
      }

      const pIn = (inRow * rw + inCol) * 4;
      const pOut = (outRow * rw + outCol) * 4;

      const pL = pOut - 4;
      const pR = pOut + 4;
      const pU = pOut - rw * 4;
      const pD = pOut + rw * 4;

      const lumaOut = 0.299 * data[pOut] + 0.587 * data[pOut + 1] + 0.114 * data[pOut + 2];
      const lumaL = 0.299 * data[pL] + 0.587 * data[pL + 1] + 0.114 * data[pL + 2];
      const lumaR = 0.299 * data[pR] + 0.587 * data[pR + 1] + 0.114 * data[pR + 2];
      const lumaU = 0.299 * data[pU] + 0.587 * data[pU + 1] + 0.114 * data[pU + 2];
      const lumaD = 0.299 * data[pD] + 0.587 * data[pD + 1] + 0.114 * data[pD + 2];
      const localBgGrad = Math.hypot((lumaR - lumaL) * 0.5, (lumaD - lumaU) * 0.5);

      let radialBgJump = 0;
      if (out2Col >= 0 && out2Col < rw && out2Row >= 0 && out2Row < rh) {
        const pOut2 = (out2Row * rw + out2Col) * 4;
        const lumaOut2 = 0.299 * data[pOut2] + 0.587 * data[pOut2 + 1] + 0.114 * data[pOut2 + 2];
        radialBgJump = Math.abs(lumaOut - lumaOut2);
      }

      if (localBgGrad > maxBgGrad || radialBgJump > maxBgGrad * 1.1) {
        rejectedGradientPairs++;
        continue;
      }

      const lumaIn = 0.299 * data[pIn] + 0.587 * data[pIn + 1] + 0.114 * data[pIn + 2];
      if (W - lumaOut >= 18) {
        totalValidLumaPairs++;
        if (lumaIn > lumaOut + 1.5) positiveLumaPairs++;
      }

      for (let c = 0; c < 3; c++) {
        const cOut = data[pOut + c];
        const denom = W - cOut;
        if (denom < 18) continue;
        const est = (data[pIn + c] - cOut) / denom;
        if (est < -0.25 || est > 1.05) continue;
        pairBufs[c][pairCounts[c]++] = est;
      }
    }

    const positiveStepFrac =
      totalValidLumaPairs > 0 ? positiveLumaPairs / totalValidLumaPairs : 0;

    const chStats = [
      robustChannelEstimate(pairBufs[0], pairCounts[0]),
      robustChannelEstimate(pairBufs[1], pairCounts[1]),
      robustChannelEstimate(pairBufs[2], pairCounts[2]),
    ];

    const measuredValues = [];
    let madSum = 0;
    let inlierSum = 0;
    let validChCount = 0;

    for (let c = 0; c < 3; c++) {
      if (chStats[c].valid) {
        measuredValues.push(chStats[c].value);
        madSum += chStats[c].mad;
        inlierSum += chStats[c].inlierCount;
        validChCount++;
      }
    }

    let alphaSource = "unreliable";
    const rawEst = [null, null, null];
    let avgMad = validChCount > 0 ? madSum / validChCount : 1;
    let avgInliers = validChCount > 0 ? inlierSum / validChCount : 0;

    if (validChCount >= 2 || (validChCount === 1 && avgInliers >= 12 && avgMad <= 0.08)) {
      alphaSource = "measured";
      for (let c = 0; c < 3; c++) {
        if (chStats[c].valid) rawEst[c] = chStats[c].value;
      }
    } else if (outCnt >= 14) {
      const medIn = [
        quantileTyped(inR, inCnt, 0.5),
        quantileTyped(inG, inCnt, 0.5),
        quantileTyped(inB, inCnt, 0.5),
      ];
      const medOut = [
        quantileTyped(outR, outCnt, 0.5),
        quantileTyped(outG, outCnt, 0.5),
        quantileTyped(outB, outCnt, 0.5),
      ];
      for (let c = 0; c < 3; c++) {
        const denom = W - medOut[c];
        if (denom >= 20) {
          const e = (medIn[c] - medOut[c]) / denom;
          rawEst[c] = e;
          measuredValues.push(e);
        }
      }
      if (measuredValues.length >= 1) {
        alphaSource = "fallback";
        avgMad = 0.09;
        avgInliers = Math.min(inCnt, outCnt);
      }
    }

    if (!measuredValues.length) {
      return {
        detectedAlpha: 0,
        multipliers: [0, 0, 0],
        detected: false,
        alphaSource: "unreliable",
        alphaConfidence: 0,
        positiveStepFrac,
        inlierCount: Math.round(avgInliers),
        mad: avgMad,
        channelAlpha: [0, 0, 0],
      };
    }

    const sorted = [...measuredValues].sort((a, b) => a - b);
    const medEst = sorted[Math.floor(sorted.length / 2)];
    const minCh = sorted[0];
    const maxCh = sorted[sorted.length - 1];
    const channelSpread = maxCh - minCh;

    if (minCh < 0.015) {
      return {
        detectedAlpha: 0,
        multipliers: [0, 0, 0],
        detected: false,
        alphaSource: "unreliable",
        alphaConfidence: 0.05,
        positiveStepFrac,
        inlierCount: Math.round(avgInliers),
        mad: avgMad,
        channelAlpha: [0, 0, 0],
      };
    }

    const clampedMedEst = Math.max(0, Math.min(medEst, minPhysicalCap, 0.85));
    const physicalGap = medEst - minPhysicalCap;

    if (clampedMedEst < 0.03) {
      return {
        detectedAlpha: 0,
        multipliers: [0, 0, 0],
        detected: false,
        alphaSource: "unreliable",
        alphaConfidence: 0,
        positiveStepFrac,
        inlierCount: Math.round(avgInliers),
        mad: avgMad,
        channelAlpha: [0, 0, 0],
      };
    }

    const sampleFactor = Math.min(1, avgInliers / 32);
    const stabilityFactor = Math.exp(-avgMad / 0.085);
    const channelAgreeFactor = Math.exp(-Math.max(0, channelSpread - 0.03) / 0.14);
    const physicalConsistencyFactor = physicalGap > 0.08 ? Math.max(0.35, 1 - physicalGap * 2.2) : 1.0;
    const stepFactor =
      alphaSource === "measured"
        ? Math.max(0, Math.min(1, (positiveStepFrac - 0.45) / 0.45))
        : 0.55;

    let alphaConfidence =
      sampleFactor *
      (0.38 * stabilityFactor + 0.32 * channelAgreeFactor + 0.30 * stepFactor) *
      physicalConsistencyFactor;

    if (alphaSource === "fallback") {
      alphaConfidence = Math.min(0.45, alphaConfidence * 0.65);
    }

    if (avgMad > activeConfig.maxPairMad && alphaSource === "measured") {
      alphaSource = "unreliable";
      alphaConfidence = Math.min(alphaConfidence, 0.25);
    }

    const channelAlpha = [0, 1, 2].map((c) => {
      let chAlpha = rawEst[c] !== null ? rawEst[c] : clampedMedEst;
      chAlpha = Math.max(clampedMedEst - 0.045, Math.min(clampedMedEst + 0.045, chAlpha));
      chAlpha = Math.max(0, Math.min(chAlpha, capByChannel[c], 0.85));
      return chAlpha;
    });

    const multipliers = channelAlpha.map((a) => a / peak);

    return {
      detectedAlpha: clampedMedEst,
      multipliers,
      detected: alphaSource !== "unreliable",
      alphaSource,
      alphaConfidence: Math.max(0, Math.min(1, alphaConfidence)),
      positiveStepFrac,
      inlierCount: Math.round(avgInliers),
      rejectedGradientPairs,
      mad: avgMad,
      channelSpread,
      channelAlpha,
    };
  }

  /**
   * Same-radius 4-arm concavity & flat-plateau invariant.
   */
  function evalConcavityAndPlateau(data, rw, rh, rx0, ry0, geo) {
    const cx = geo.x + geo.width * 0.5 - rx0;
    const cy = geo.y + geo.height * 0.5 - ry0;
    const half = Math.min(geo.width, geo.height) * 0.5;

    const sampleLuma3x3 = (fx, fy) => {
      const ix = Math.round(fx);
      const iy = Math.round(fy);
      let sum = 0;
      let cnt = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const y = iy + dy;
        if (y < 0 || y >= rh) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const x = ix + dx;
          if (x < 0 || x >= rw) continue;
          const p = (y * rw + x) * 4;
          sum += 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
          cnt++;
        }
      }
      return cnt ? sum / cnt : 0;
    };

    const rArm = half * 0.56;
    const dNotch = half * 0.46;

    const core = sampleLuma3x3(cx, cy);
    const arms = [
      sampleLuma3x3(cx, cy - rArm),
      sampleLuma3x3(cx + rArm, cy),
      sampleLuma3x3(cx, cy + rArm),
      sampleLuma3x3(cx - rArm, cy),
    ];
    const notches = [
      sampleLuma3x3(cx + dNotch, cy - dNotch),
      sampleLuma3x3(cx + dNotch, cy + dNotch),
      sampleLuma3x3(cx - dNotch, cy + dNotch),
      sampleLuma3x3(cx - dNotch, cy - dNotch),
    ];

    const armNotchPairs = [
      [3, 0],
      [0, 1],
      [1, 2],
      [2, 3],
    ];

    let concaveArmsPassing = 0;
    for (let i = 0; i < 4; i++) {
      const adjAvg = (notches[armNotchPairs[i][0]] + notches[armNotchPairs[i][1]]) * 0.5;
      if (arms[i] - adjAvg >= 2.5) concaveArmsPassing++;
    }

    const sortedArms = [...arms].sort((a, b) => a - b);
    const sortedNotches = [...notches].sort((a, b) => a - b);
    const armMed = (sortedArms[1] + sortedArms[2]) * 0.5;
    const notchMed = (sortedNotches[1] + sortedNotches[2]) * 0.5;
    const concavityStep = armMed - notchMed;

    const coreExcess = core - armMed;
    const flareRatio = coreExcess / Math.max(8, concavityStep);

    return {
      concaveArmsPassing,
      concavityStep,
      coreExcess,
      flareRatio,
    };
  }

  /**
   * Secondary multi-signal validation of a candidate peak.
   */
  function validateCandidate(ctx, imgWidth, imgHeight, geo, gradScore, mode) {
    const pad = 7;
    const rx0 = Math.max(0, geo.x - pad);
    const ry0 = Math.max(0, geo.y - pad);
    const rx1 = Math.min(imgWidth, geo.x + geo.width + pad);
    const ry1 = Math.min(imgHeight, geo.y + geo.height + pad);
    const rw = rx1 - rx0;
    const rh = ry1 - ry0;
    if (rw < 14 || rh < 14) {
      return { accepted: false, confidence: 0, alphaEst: null, quad: null };
    }

    const data = ctx.getImageData(rx0, ry0, rw, rh).data;
    const grad = computeGradFieldsPooled(data, rw, rh);
    const tmpl = getGradTemplate(geo.width);
    const lx = geo.x - rx0;
    const ly = geo.y - ry0;

    // 1. 4-quadrant symmetric arc validation
    const quad = evalQuadrantGradNCC(grad, lx, ly, tmpl);
    const minQuads = mode === "locked" ? 2 : activeConfig.minQuadrantsPassing;
    const minQuadMed = mode === "locked" ? 0.36 : activeConfig.minQuadrantMedian;
    const minQuadWorst = mode === "locked" ? -0.10 : activeConfig.minQuadrantMin;

    if (quad.passing < minQuads || quad.medianScore < minQuadMed || quad.minScore < minQuadWorst) {
      return { accepted: false, confidence: 0, alphaEst: null, quad };
    }

    // 2. Robust independent-RGB cross-edge alpha estimation
    const alphaEst = estimateEffectiveAlpha(data, rw, rh, rx0, ry0, geo);
    if (!alphaEst.detected || alphaEst.alphaSource === "unreliable") {
      return { accepted: false, confidence: alphaEst.alphaConfidence || 0, alphaEst, quad };
    }

    // 2b. Achromatic white watermark invariant: genuine white overlays apply uniform alpha across R/G/B.
    // Colored icons, feathers, neon edges, and natural highlights produce large cross-channel spread.
    const maxSpread =
      mode === "locked"
        ? activeConfig.maxChannelSpread + 0.05
        : gradScore >= 0.86
          ? activeConfig.maxChannelSpread + 0.02
          : activeConfig.maxChannelSpread;
    if (alphaEst.alphaSource === "measured" && alphaEst.channelSpread > maxSpread) {
      return { accepted: false, confidence: 0.2, alphaEst, quad };
    }

    // 2c. Marginal-shape candidates on full-frame scans must have clean, uniform opacity
    // (rejects natural water spray, bright foliage glints, and tiny low-alpha noise bumps)
    if (mode !== "locked" && gradScore < 0.78) {
      if (alphaEst.mad > 0.075 || alphaEst.channelSpread > 0.10) {
        return { accepted: false, confidence: 0.22, alphaEst, quad };
      }
      if (geo.width < 28 && alphaEst.detectedAlpha < 0.07) {
        return { accepted: false, confidence: 0.2, alphaEst, quad };
      }
    }

    // 3. Positive boundary step continuity
    if (
      alphaEst.alphaSource === "measured" &&
      alphaEst.positiveStepFrac < activeConfig.minPositiveStepFraction
    ) {
      return { accepted: false, confidence: alphaEst.alphaConfidence * 0.4, alphaEst, quad };
    }

    // 4. Same-radius 4-arm concavity & flat-plateau check
    const shape = evalConcavityAndPlateau(data, rw, rh, rx0, ry0, geo);
    const minConcaveArms = mode === "locked" ? 2 : activeConfig.minConcaveArmsPassing;
    if (shape.concaveArmsPassing < minConcaveArms || shape.concavityStep < 3.5) {
      return { accepted: false, confidence: 0.18, alphaEst, quad, shape };
    }
    if (shape.flareRatio > activeConfig.maxLensFlareCoreRatio) {
      return { accepted: false, confidence: 0.15, alphaEst, quad, shape };
    }

    // 5. Composite detection + opacity confidence in [0, 1]
    const gradNorm = Math.max(0, Math.min(1, (gradScore - 0.38) / 0.46));
    const quadNorm = Math.max(0, Math.min(1, (quad.medianScore - 0.28) / 0.52));
    const stepNorm = Math.max(0, Math.min(1, (alphaEst.positiveStepFrac - 0.5) / 0.45));
    const concaveNorm = Math.max(0, Math.min(1, shape.concaveArmsPassing / 4));
    const shapeConf = 0.40 * gradNorm + 0.30 * quadNorm + 0.15 * stepNorm + 0.15 * concaveNorm;
    let confidence = 0.55 * shapeConf + 0.45 * alphaEst.alphaConfidence;

    if (alphaEst.alphaSource === "fallback") {
      confidence = Math.min(0.48, confidence);
    }

    return {
      accepted: true,
      confidence: Math.max(0, Math.min(1, confidence)),
      alphaEst,
      quad,
      shape,
    };
  }

  /**
   * Refine a single coarse candidate at full native 1px resolution using Gradient-Normal NCC.
   */
  function refineCandidateAtFullRes(ctx, imgWidth, imgHeight, estX, estY, estSz, ds, minSzFull, maxSzFull, options) {
    const searchPad = Math.max(10, Math.round(ds * 3.5) + 6);
    const szSpan = Math.max(4, Math.min(26, Math.round(ds * 2.5)));
    const fX0 = Math.max(0, estX - searchPad);
    const fY0 = Math.max(0, estY - searchPad);
    const fX1 = Math.min(imgWidth, estX + estSz + searchPad + szSpan);
    const fY1 = Math.min(imgHeight, estY + estSz + searchPad + szSpan);
    const fW = fX1 - fX0;
    const fH = fY1 - fY0;

    if (fW < minSzFull + 2 || fH < minSzFull + 2) return null;

    const fineData = ctx.getImageData(fX0, fY0, fW, fH).data;
    const fineGrad = computeGradFieldsPooled(fineData, fW, fH);

    const szLo = Math.max(minSzFull, estSz - szSpan);
    const szHi = Math.min(maxSzFull, estSz + szSpan, Math.min(fW, fH) - 2);
    const szStepFine = szHi - szLo > 14 ? 3 : szHi - szLo > 8 ? 2 : 1;
    const lxBase = estX - fX0;
    const lyBase = estY - fY0;
    const posSpan = Math.max(5, Math.min(18, Math.round(ds * 2.2)));
    const posStepFine = posSpan > 10 ? 3 : 2;

    let fineBest = { score: -1, x: lxBase, y: lyBase, size: Math.max(minSzFull, estSz) };

    for (let sz = szLo; sz <= szHi; sz += szStepFine) {
      const tmpl = getGradTemplate(sz, sz >= 60 ? 2 : 1);
      for (let dy = -posSpan; dy <= posSpan; dy += posStepFine) {
        for (let dx = -posSpan; dx <= posSpan; dx += posStepFine) {
          const sc = evalGradNCC(fineGrad, lxBase + dx, lyBase + dy, tmpl);
          if (sc > fineBest.score) {
            fineBest = { score: sc, x: lxBase + dx, y: lyBase + dy, size: sz };
          }
        }
      }
    }

    // Final 1px x 1px x 1px sub-pixel polish with full stride=1 template
    let finalBest = { ...fineBest };
    const pSzLo = Math.max(minSzFull, fineBest.size - 4);
    const pSzHi = Math.min(maxSzFull, fineBest.size + 4, Math.min(fW, fH) - 2);
    for (let sz = pSzLo; sz <= pSzHi; sz++) {
      const tmpl = getGradTemplate(sz, 1);
      for (let dy = -3; dy <= 3; dy++) {
        for (let dx = -3; dx <= 3; dx++) {
          const sc = evalGradNCC(fineGrad, fineBest.x + dx, fineBest.y + dy, tmpl);
          if (sc > finalBest.score) {
            finalBest = { score: sc, x: fineBest.x + dx, y: fineBest.y + dy, size: sz };
          }
        }
      }
    }

    const mask = getResizedSquareMask(finalBest.size);
    return {
      score: finalBest.score,
      geo: {
        x: fX0 + finalBest.x,
        y: fY0 + finalBest.y,
        width: mask.width,
        height: mask.height,
        baseSize: mask.width,
        defaultMargin: 0,
        alphaGain: Number.isFinite(options.alphaGain) ? options.alphaGain : 1.0,
        watermarkValue: Number.isFinite(options.watermarkValue) ? options.watermarkValue : 255,
        mask,
      },
    };
  }

  /**
   * Insert a full-frame coarse peak into a scale-banded NMS candidate list.
   * Ranking uses a degrees-of-freedom adjusted score so tiny noisy templates
   * cannot crowd out genuine medium/large watermarks.
   */
  function insertCoarsePeakNMS(peaks, maxPeaks, score, rankScore, fullX, fullY, fullSize, coarseSz, ds) {
    const cx = fullX + fullSize * 0.5;
    const cy = fullY + fullSize * 0.5;

    for (let k = 0; k < peaks.length; k++) {
      const p = peaks[k];
      const minSep = Math.max(fullSize, p.fullSize) * 0.55;
      if (Math.hypot(cx - p.cx, cy - p.cy) < minSep) {
        if (rankScore > p.rankScore) {
          peaks[k] = { score, rankScore, fullX, fullY, fullSize, coarseSz, cx, cy, ds };
        }
        return;
      }
    }

    if (peaks.length < maxPeaks) {
      peaks.push({ score, rankScore, fullX, fullY, fullSize, coarseSz, cx, cy, ds });
      return;
    }

    let worstIdx = 0;
    for (let k = 1; k < peaks.length; k++) {
      if (peaks[k].rankScore < peaks[worstIdx].rankScore) worstIdx = k;
    }
    if (rankScore > peaks[worstIdx].rankScore) {
      peaks[worstIdx] = { score, rankScore, fullX, fullY, fullSize, coarseSz, cx, cy, ds };
    }
  }

  /**
   * Scan a single full-frame pyramid level over its assigned scale range [minSzFull, maxSzFull].
   * Uses O(1) gradient-energy SAT pruning to skip flat regions instantly and separates
   * coarse peaks into scale bands to eliminate small-template starvation.
   */
  function scanFullFramePyramidLevel(
    sourceCanvas,
    imgWidth,
    imgHeight,
    maxGridDim,
    minSzFull,
    maxSzFull,
    peaks,
    maxPeaks
  ) {
    const ds = Math.max(1, Math.max(imgWidth, imgHeight) / maxGridDim);
    const gw = Math.max(32, Math.round(imgWidth / ds));
    const gh = Math.max(32, Math.round(imgHeight / ds));

    const minSzC = Math.max(10, Math.floor(minSzFull / ds));
    const maxSzC = Math.min(Math.min(gw, gh) - 4, Math.ceil(maxSzFull / ds));
    if (minSzC > maxSzC) return;

    const tctx = getCoarseCanvas(gw, gh);
    tctx.drawImage(sourceCanvas, 0, 0, imgWidth, imgHeight, 0, 0, gw, gh);
    const coarseData = tctx.getImageData(0, 0, gw, gh).data;
    const coarseGrad = computeCoarseGradWithSAT(coarseData, gw, gh);

    const numScalesTarget = Math.min(12, Math.max(4, Math.round((maxSzC - minSzC) / 2) + 1));
    const sizeStep = Math.max(2, Math.min(4, Math.round((maxSzC - minSzC) / numScalesTarget) || 2));
    const coarseThresh = activeConfig.coarseGradThreshold;

    const bandCap = Math.max(4, Math.ceil(maxPeaks / 3));
    const bandSmall = [];
    const bandMed = [];
    const bandLarge = [];

    for (let sz = minSzC; sz <= maxSzC; sz += sizeStep) {
      const tmpl = getGradTemplate(sz, sz >= 24 ? 2 : 1);
      const posStep = Math.max(2, Math.min(3, Math.floor(sz / 10)));
      const minBoxEng = 3.5 * tmpl.n;
      // Degrees-of-freedom adjustment: tiny coarse templates (<16px) have higher random NCC variance
      const dofPenalty = 0.14 * Math.max(0, 1 - sz / 19);
      const localThresh = coarseThresh + dofPenalty * 0.5;
      const targetBand = sz < 16 ? bandSmall : sz < 28 ? bandMed : bandLarge;

      for (let y = 0; y <= gh - sz; y += posStep) {
        for (let x = 0; x <= gw - sz; x += posStep) {
          // O(1) flat-region skip via gradient-energy integral image
          if (boxEnergyFromSAT(coarseGrad, x, y, sz) < minBoxEng) continue;
          const sc = evalGradNCC(coarseGrad, x, y, tmpl);
          if (sc < localThresh) continue;

          insertCoarsePeakNMS(
            targetBand,
            bandCap,
            sc,
            sc - dofPenalty,
            Math.round(x * ds),
            Math.round(y * ds),
            Math.round(sz * ds),
            sz,
            ds
          );
        }
      }
    }

    // Merge scale-banded peaks into global candidate pool with spatial NMS
    for (const band of [bandLarge, bandMed, bandSmall]) {
      for (const p of band) {
        insertCoarsePeakNMS(
          peaks,
          maxPeaks,
          p.score,
          p.rankScore,
          p.fullX,
          p.fullY,
          p.fullSize,
          p.coarseSz,
          p.ds
        );
      }
    }
  }

  /**
   * Compute bounding-box Intersection-over-Union for post-refinement spatial NMS.
   */
  function computeIoU(a, b) {
    const ix0 = Math.max(a.x, b.x);
    const iy0 = Math.max(a.y, b.y);
    const ix1 = Math.min(a.x + a.width, b.x + b.width);
    const iy1 = Math.min(a.y + a.height, b.y + b.height);
    const iw = Math.max(0, ix1 - ix0);
    const ih = Math.max(0, iy1 - iy0);
    const inter = iw * ih;
    if (inter <= 0) return 0;
    const union = a.width * a.height + b.width * b.height - inter;
    return union > 0 ? inter / union : 0;
  }

  /**
   * Full-frame, position-independent multi-scale sparkle detector.
   * Scans 100% of the image or video frame with zero corner or edge assumptions
   * and returns an array of spatially distinct, independently validated detections
   * sorted by composite confidence descending.
   */
  function detectSparklesFullFrame(ctx, imgWidth, imgHeight, options = {}) {
    if (imgWidth < 96 || imgHeight < 96) return [];

    const maxDim = Math.max(imgWidth, imgHeight);
    const minDim = Math.min(imgWidth, imgHeight);
    const minSzFull = Math.max(22, Math.round(minDim * 0.022));
    const maxSzFull = Math.min(Math.round(minDim * 0.22), 260);
    const maxPeaks = activeConfig.maxCoarseCandidates;

    const peaks = [];

    // Build a 2-level full-frame image pyramid so BOTH small sparkles on 1080p/4K
    // AND large sparkles anywhere in the frame are scanned cleanly and fast.
    if (maxDim <= 1050) {
      // Single full-frame pyramid level (max 360px) covers all scales [22px..220px]
      scanFullFramePyramidLevel(ctx.canvas, imgWidth, imgHeight, 360, minSzFull, maxSzFull, peaks, maxPeaks);
    } else if (maxDim <= 2200) {
      // 1080p / 2K:
      //  - Level 1 (max 320px, ds~6): large scales [78px..maxSzFull]
      //  - Level 2 (max 560px, ds~3.4): small-to-medium scales [minSzFull..86px]
      const splitSz = Math.max(minSzFull + 10, Math.round(maxDim / 24));
      scanFullFramePyramidLevel(ctx.canvas, imgWidth, imgHeight, 320, splitSz, maxSzFull, peaks, maxPeaks);
      scanFullFramePyramidLevel(
        ctx.canvas,
        imgWidth,
        imgHeight,
        560,
        minSzFull,
        Math.min(maxSzFull, splitSz + 16),
        peaks,
        maxPeaks
      );
    } else {
      // 4K UHD (e.g. 3840x2160):
      //  - Level 1 (max 320px, ds~12): large scales [140px..maxSzFull]
      //  - Level 2 (max 680px, ds~5.6): standard & medium scales [minSzFull..152px]
      const splitSz = Math.max(minSzFull + 12, Math.round(maxDim / 26));
      scanFullFramePyramidLevel(ctx.canvas, imgWidth, imgHeight, 320, splitSz, maxSzFull, peaks, maxPeaks);
      scanFullFramePyramidLevel(
        ctx.canvas,
        imgWidth,
        imgHeight,
        680,
        minSzFull,
        Math.min(maxSzFull, splitSz + 20),
        peaks,
        maxPeaks
      );
    }

    peaks.sort((a, b) => b.rankScore - a.rankScore);

    // Refine top spatially distinct full-frame peaks at native 1px resolution
    const refinedValidated = [];
    const maxToRefine = Math.min(activeConfig.maxRefineCandidates, peaks.length);
    for (let i = 0; i < maxToRefine; i++) {
      const p = peaks[i];
      const estSz = Math.max(minSzFull, Math.min(maxSzFull, p.fullSize));
      const refined = refineCandidateAtFullRes(
        ctx,
        imgWidth,
        imgHeight,
        p.fullX,
        p.fullY,
        estSz,
        p.ds,
        minSzFull,
        maxSzFull,
        options
      );
      if (!refined || refined.score < activeConfig.detectGradThreshold) continue;

      const val = validateCandidate(ctx, imgWidth, imgHeight, refined.geo, refined.score, "full-frame");
      if (!val.accepted) continue;

      refinedValidated.push({
        rankScore: val.confidence * 0.6 + refined.score * 0.4,
        zncc: refined.score,
        confidence: val.confidence,
        validation: val,
        mode: "full-frame",
        geo: refined.geo,
      });
    }

    refinedValidated.sort((a, b) => b.rankScore - a.rankScore);

    // Final spatial NMS: guarantee overlapping detections never get restored twice,
    // while keeping all spatially distinct genuine watermarks.
    const accepted = [];
    const maxOut = options.singleWatermark ? 1 : activeConfig.maxWatermarksPerFrame;
    for (const cand of refinedValidated) {
      let overlaps = false;
      for (const kept of accepted) {
        const cDist = Math.hypot(
          cand.geo.x + cand.geo.width * 0.5 - (kept.geo.x + kept.geo.width * 0.5),
          cand.geo.y + cand.geo.height * 0.5 - (kept.geo.y + kept.geo.height * 0.5)
        );
        const minCenterDist = Math.max(cand.geo.width, kept.geo.width) * 0.65;
        if (cDist < minCenterDist || computeIoU(cand.geo, kept.geo) > 0.15) {
          overlaps = true;
          break;
        }
      }
      if (!overlaps) {
        accepted.push(cand);
        if (accepted.length >= maxOut) break;
      }
    }

    return accepted;
  }

  /**
   * Backward-compatible single-hit wrapper around full-frame detection.
   */
  function detectSparkleInCorner(ctx, imgWidth, imgHeight, options = {}) {
    const hits = detectSparklesFullFrame(ctx, imgWidth, imgHeight, options);
    return hits.length > 0 ? hits[0] : null;
  }

  /**
   * Fast localized tracking verification + small motion search window around a previously
   * validated watermark position. Allows tracking slowly moving watermarks smoothly
   * between periodic full-frame verification scans.
   */
  function trackGeometryLocal(ctx, imgWidth, imgHeight, geo, searchRadius = 8) {
    if (!geo || geo.width < 12 || geo.height < 12) return null;
    const pad = Math.max(4, searchRadius + 3);
    const x0 = Math.max(0, geo.x - pad);
    const y0 = Math.max(0, geo.y - pad);
    const x1 = Math.min(imgWidth, geo.x + geo.width + pad);
    const y1 = Math.min(imgHeight, geo.y + geo.height + pad);
    const rw = x1 - x0;
    const rh = y1 - y0;
    if (rw < geo.width + 2 || rh < geo.height + 2) return null;

    const data = ctx.getImageData(x0, y0, rw, rh).data;
    const grad = computeGradFieldsPooled(data, rw, rh);
    const lx = geo.x - x0;
    const ly = geo.y - y0;
    const baseTmpl = getGradTemplate(geo.width, 1);

    // 1. Check immediate ±1px neighborhood first (<0.15ms fast path for stationary watermarks)
    let best = { score: -1, x: lx, y: ly, size: geo.width };
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const sc = evalGradNCC(grad, lx + dx, ly + dy, baseTmpl);
        if (sc > best.score) best = { score: sc, x: lx + dx, y: ly + dy, size: geo.width };
      }
    }

    // 2. If watermark shifted slightly or changed scale, search local motion window (±searchRadius, ±2px scale)
    if (best.score < activeConfig.highConfGradThreshold && searchRadius > 1) {
      const szLo = Math.max(16, geo.width - 2);
      const szHi = Math.min(Math.min(rw, rh) - 2, geo.width + 2);
      for (let sz = szLo; sz <= szHi; sz += 2) {
        const tmpl = getGradTemplate(sz, sz >= 60 ? 2 : 1);
        for (let dy = -searchRadius; dy <= searchRadius; dy += 2) {
          for (let dx = -searchRadius; dx <= searchRadius; dx += 2) {
            const sc = evalGradNCC(grad, lx + dx, ly + dy, tmpl);
            if (sc > best.score) best = { score: sc, x: lx + dx, y: ly + dy, size: sz };
          }
        }
      }
      // 1px polish around local motion match
      const polishBase = { ...best };
      for (let sz = Math.max(16, polishBase.size - 1); sz <= Math.min(Math.min(rw, rh) - 2, polishBase.size + 1); sz++) {
        const tmpl = getGradTemplate(sz, 1);
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const sc = evalGradNCC(grad, polishBase.x + dx, polishBase.y + dy, tmpl);
            if (sc > best.score) best = { score: sc, x: polishBase.x + dx, y: polishBase.y + dy, size: sz };
          }
        }
      }
    }

    if (best.score < activeConfig.lockedVerifyThreshold) return null;

    const mask = best.size === geo.width && geo.mask ? geo.mask : getResizedSquareMask(best.size);
    return {
      score: best.score,
      geo: {
        ...geo,
        x: x0 + best.x,
        y: y0 + best.y,
        width: mask.width,
        height: mask.height,
        baseSize: mask.width,
        mask,
      },
    };
  }

  function verifyGeometryZNCC(ctx, imgWidth, imgHeight, geo) {
    const tracked = trackGeometryLocal(ctx, imgWidth, imgHeight, geo, 1);
    return tracked ? tracked.score : -1;
  }

  /**
   * Localized multi-scale Gradient-Normal NCC snap around a user-clicked point (cx, cy).
   */
  function detectSparkleNearPoint(ctx, imgWidth, imgHeight, cx, cy, options = {}) {
    const minDim = Math.min(imgWidth, imgHeight);
    const minSz = Math.max(20, Math.round(minDim * 0.025));
    const maxSz = Math.min(220, Math.round(minDim * 0.18));
    const halfWin = Math.round(maxSz * 1.05);

    const fX0 = Math.max(0, Math.round(cx - halfWin));
    const fY0 = Math.max(0, Math.round(cy - halfWin));
    const fX1 = Math.min(imgWidth, Math.round(cx + halfWin));
    const fY1 = Math.min(imgHeight, Math.round(cy + halfWin));
    const fW = fX1 - fX0;
    const fH = fY1 - fY0;
    if (fW < 24 || fH < 24) return null;

    const data = ctx.getImageData(fX0, fY0, fW, fH).data;
    const grad = computeGradFieldsPooled(data, fW, fH);
    const lcx = cx - fX0;
    const lcy = cy - fY0;

    let best = { score: -1, x: 0, y: 0, size: Math.round((minSz + maxSz) / 2) };
    const szStep = Math.max(3, Math.round((maxSz - minSz) / 16));
    for (let sz = minSz; sz <= maxSz; sz += szStep) {
      if (sz >= fW || sz >= fH) continue;
      const tmpl = getGradTemplate(sz);
      const bx = Math.round(lcx - sz / 2);
      const by = Math.round(lcy - sz / 2);
      const span = Math.round(sz * 0.45);
      const step = Math.max(2, Math.floor(sz / 10));
      for (let dy = -span; dy <= span; dy += step) {
        for (let dx = -span; dx <= span; dx += step) {
          const sc = evalGradNCC(grad, bx + dx, by + dy, tmpl);
          if (sc > best.score) best = { score: sc, x: bx + dx, y: by + dy, size: sz };
        }
      }
    }

    let fine = { ...best };
    for (let sz = Math.max(minSz, best.size - 4); sz <= best.size + 4; sz++) {
      if (sz >= fW || sz >= fH) continue;
      const tmpl = getGradTemplate(sz);
      for (let dy = -4; dy <= 4; dy++) {
        for (let dx = -4; dx <= 4; dx++) {
          const sc = evalGradNCC(grad, best.x + dx, best.y + dy, tmpl);
          if (sc > fine.score) fine = { score: sc, x: best.x + dx, y: best.y + dy, size: sz };
        }
      }
    }

    const mask = getResizedSquareMask(fine.size);
    return {
      zncc: fine.score,
      mode: "manual-pick",
      geo: {
        x: fX0 + fine.x,
        y: fY0 + fine.y,
        width: mask.width,
        height: mask.height,
        baseSize: mask.width,
        defaultMargin: 0,
        alphaGain: Number.isFinite(options.alphaGain) ? options.alphaGain : 1.0,
        watermarkValue: Number.isFinite(options.watermarkValue) ? options.watermarkValue : 255,
        mask,
      },
    };
  }

  /**
   * Resolve explicit manual preset geometry (48x48, 96x96, or Custom PNG) or demo placement.
   * Never used to restrict automatic full-frame detection.
   */
  function resolveGeometry(imgWidth, imgHeight, options = {}) {
    const preset = options.preset || "auto";
    let baseSize = 48;
    let defaultMargin = 32;

    if (preset === "custom" && maskCache.custom) {
      baseSize = maskCache.custom.width;
      defaultMargin = imgWidth > 1024 && imgHeight > 1024 ? 64 : 32;
    } else if (preset === "96" || (preset === "auto" && imgWidth > 1024 && imgHeight > 1024)) {
      baseSize = 96;
      defaultMargin = 64;
    } else {
      baseSize = 48;
      defaultMargin = 32;
    }

    const baseMask =
      preset === "custom" && maskCache.custom
        ? maskCache.custom
        : maskCache[baseSize] || buildProceduralMask(baseSize);

    const scale = Number.isFinite(options.scale) ? options.scale : 1.0;
    const mask = getScaledMask(baseMask, scale);

    const offsetX = Number.isFinite(options.offsetX) ? options.offsetX : 0;
    const offsetY = Number.isFinite(options.offsetY) ? options.offsetY : 0;
    const alphaGain = Number.isFinite(options.alphaGain) ? options.alphaGain : 1.0;
    const watermarkValue = Number.isFinite(options.watermarkValue) ? options.watermarkValue : 255;

    const centerX = Number.isFinite(options.centerX)
      ? options.centerX
      : imgWidth - defaultMargin - baseSize / 2 + offsetX;
    const centerY = Number.isFinite(options.centerY)
      ? options.centerY
      : imgHeight - defaultMargin - baseSize / 2 + offsetY;
    const x = Math.round(centerX - mask.width / 2);
    const y = Math.round(centerY - mask.height / 2);

    return {
      x,
      y,
      width: mask.width,
      height: mask.height,
      baseSize,
      defaultMargin,
      alphaGain,
      watermarkValue,
      mask,
    };
  }

  /**
   * Evidence-gated, 4-axis structure-preserving boundary ringing cleanup.
   */
  function cleanBoundaryFringe(data, rw, rh, rx0, ry0, geo, avgGain, strengthScale = 1.0) {
    const alphaMap = geo.mask.alphaMap;
    const mw = geo.width;
    const mh = geo.height;
    const peak = (geo.mask.peak || BASE_MASK_PEAK) * avgGain;
    if (peak < 0.03 || strengthScale <= 0.05) return;

    const lowEdge = peak * 0.04;
    const highEdge = peak * 0.92;

    const getAlphaAt = (row, col) => {
      const my = ry0 + row - geo.y;
      const mx = rx0 + col - geo.x;
      if (my < 0 || my >= mh || mx < 0 || mx >= mw) return 0;
      return Math.min(MAX_ALPHA, alphaMap[my * mw + mx] * avgGain);
    };

    const totalPx = rw * rh;
    const isBand = ensureUint8("band", totalPx);
    isBand.fill(0, 0, totalPx);

    for (let row = 1; row < rh - 1; row++) {
      for (let col = 1; col < rw - 1; col++) {
        const a = getAlphaAt(row, col);
        if (a > lowEdge && a < highEdge) {
          isBand[row * rw + col] = 1;
          continue;
        }
        let hasInsideNeighbor = false;
        let hasOutsideNeighbor = false;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const na = getAlphaAt(row + dy, col + dx);
            if (na > lowEdge) hasInsideNeighbor = true;
            if (na < highEdge) hasOutsideNeighbor = true;
          }
        }
        if ((a <= lowEdge && hasInsideNeighbor) || (a >= highEdge && hasOutsideNeighbor)) {
          isBand[row * rw + col] = 1;
        }
      }
    }

    const byteLen = totalPx * 4;
    const copy = ensureUint8Clamped("copy", byteLen);
    copy.set(data);

    const axes = [
      [1, 0],
      [0, 1],
      [1, 1],
      [1, -1],
    ];

    for (let row = 1; row < rh - 1; row++) {
      for (let col = 1; col < rw - 1; col++) {
        if (!isBand[row * rw + col]) continue;

        let rSum = 0;
        let gSum = 0;
        let bSum = 0;
        let wSum = 0;

        let bestAxisDiff = 9999;
        let bestAxisP1 = -1;
        let bestAxisP2 = -1;

        for (let aIdx = 0; aIdx < 4; aIdx++) {
          const ax = axes[aIdx][0];
          const ay = axes[aIdx][1];
          const maxStep = ax !== 0 && ay !== 0 ? 4 : 5;

          let p1 = -1;
          let d1 = 0;
          for (let s = 1; s <= maxStep; s++) {
            const nr = row + ay * s;
            const nc = col + ax * s;
            if (nr < 0 || nr >= rh || nc < 0 || nc >= rw) break;
            if (!isBand[nr * rw + nc]) {
              p1 = (nr * rw + nc) * 4;
              d1 = s;
              break;
            }
          }

          let p2 = -1;
          let d2 = 0;
          for (let s = 1; s <= maxStep; s++) {
            const nr = row - ay * s;
            const nc = col - ax * s;
            if (nr < 0 || nr >= rh || nc < 0 || nc >= rw) break;
            if (!isBand[nr * rw + nc]) {
              p2 = (nr * rw + nc) * 4;
              d2 = s;
              break;
            }
          }

          if (p1 >= 0 && p2 >= 0) {
            const totalD = d1 + d2;
            const t1 = d2 / totalD;
            const t2 = d1 / totalD;
            const ir = copy[p1] * t1 + copy[p2] * t2;
            const ig = copy[p1 + 1] * t1 + copy[p2 + 1] * t2;
            const ib = copy[p1 + 2] * t1 + copy[p2 + 2] * t2;

            const pairDiff =
              Math.abs(copy[p1] - copy[p2]) +
              Math.abs(copy[p1 + 1] - copy[p2 + 1]) +
              Math.abs(copy[p1 + 2] - copy[p2 + 2]);

            if (pairDiff < bestAxisDiff) {
              bestAxisDiff = pairDiff;
              bestAxisP1 = p1;
              bestAxisP2 = p2;
            }

            const distScale = ax !== 0 && ay !== 0 ? 0.75 : 1.0;
            const weight = distScale / (1 + pairDiff * pairDiff * 0.025 + totalD * 0.2);

            rSum += ir * weight;
            gSum += ig * weight;
            bSum += ib * weight;
            wSum += weight;
          }
        }

        if (wSum <= 0) continue;

        const p = (row * rw + col) * 4;
        const nrVal = rSum / wSum;
        const ngVal = gSum / wSum;
        const nbVal = bSum / wSum;
        const diff =
          (Math.abs(copy[p] - nrVal) + Math.abs(copy[p + 1] - ngVal) + Math.abs(copy[p + 2] - nbVal)) /
          3;

        let overshoot = 0;
        if (bestAxisP1 >= 0 && bestAxisP2 >= 0) {
          for (let c = 0; c < 3; c++) {
            const c1 = copy[bestAxisP1 + c];
            const c2 = copy[bestAxisP2 + c];
            const lo = c1 < c2 ? c1 : c2;
            const hi = c1 > c2 ? c1 : c2;
            const cur = copy[p + c];
            const ov = cur < lo ? lo - cur : cur > hi ? cur - hi : 0;
            if (ov > overshoot) overshoot = ov;
          }
        }

        if (overshoot < 2.0 && diff < 4.0) continue;
        if (bestAxisDiff > 90 && overshoot < 6.0) continue;

        const baseBlend =
          overshoot >= 4.0 || diff >= 7.0
            ? 0.92
            : Math.min(0.75, 0.25 + Math.max(overshoot, diff) * 0.09);
        const blend = Math.min(0.95, baseBlend * strengthScale);

        data[p] = Math.round(copy[p] * (1 - blend) + nrVal * blend);
        data[p + 1] = Math.round(copy[p + 1] * (1 - blend) + ngVal * blend);
        data[p + 2] = Math.round(copy[p + 2] * (1 - blend) + nbVal * blend);
      }
    }
  }

  function classifyConfidenceLevel(confidence, alphaSource) {
    if (alphaSource === "unreliable" || confidence < 0.28) return "insufficient";
    if (alphaSource === "fallback" || confidence < activeConfig.minRestoreConfidence) return "low";
    if (confidence >= activeConfig.highConfidenceThreshold) return "high";
    return "medium";
  }

  /**
   * Unblend a single resolved geometry in-place on ctx.
   */
  function unblendGeometry(ctx, imgWidth, imgHeight, geo, options = {}, precomputed = null) {
    const pad = 7;
    const rx0 = Math.max(0, geo.x - pad);
    const ry0 = Math.max(0, geo.y - pad);
    const rx1 = Math.min(imgWidth, geo.x + geo.width + pad);
    const ry1 = Math.min(imgHeight, geo.y + geo.height + pad);
    const rw = rx1 - rx0;
    const rh = ry1 - ry0;

    if (rw <= 0 || rh <= 0) {
      return {
        ...geo,
        detectedAlpha: 0,
        detected: false,
        restored: false,
        confidence: 0,
        confidenceLevel: "insufficient",
        alphaSource: "unreliable",
        status: "no_watermark",
      };
    }

    const imageData = ctx.getImageData(rx0, ry0, rw, rh);
    const data = imageData.data;

    const isManualOverride = Boolean(
      options.isManualLock || (options.preset && options.preset !== "auto")
    );

    let est = null;
    let multipliers = [geo.alphaGain, geo.alphaGain, geo.alphaGain];
    let detectedAlpha = (geo.mask.peak || BASE_MASK_PEAK) * geo.alphaGain;
    let detected = true;
    let alphaSource = "measured";
    let alphaConfidence = 1.0;

    if (options.autoAlpha !== false) {
      est =
        precomputed && precomputed.alphaEst
          ? precomputed.alphaEst
          : estimateEffectiveAlpha(data, rw, rh, rx0, ry0, geo);
      detected = est.detected;
      detectedAlpha = est.detectedAlpha * geo.alphaGain;
      multipliers = est.multipliers.map((m) => m * geo.alphaGain);
      alphaSource = est.alphaSource;
      alphaConfidence = est.alphaConfidence;
    }

    const combinedConfidence =
      precomputed && Number.isFinite(precomputed.confidence)
        ? precomputed.confidence
        : alphaConfidence;
    const confidenceLevel = classifyConfidenceLevel(combinedConfidence, alphaSource);

    const avgGainRaw = (multipliers[0] + multipliers[1] + multipliers[2]) / 3;
    if (!detected || avgGainRaw <= 0.005) {
      return {
        ...geo,
        detectedAlpha: 0,
        detected: false,
        restored: false,
        confidence: combinedConfidence,
        confidenceLevel: "insufficient",
        alphaSource,
        alphaConfidence,
        status: "no_watermark",
      };
    }

    if (!isManualOverride && confidenceLevel === "insufficient") {
      return {
        ...geo,
        detectedAlpha,
        detected: true,
        restored: false,
        confidence: combinedConfidence,
        confidenceLevel,
        alphaSource,
        alphaConfidence,
        status: "skipped_low_confidence",
      };
    }

    let damping = 1.0;
    let fringeStrength = 1.0;
    if (!isManualOverride && (confidenceLevel === "low" || alphaSource === "fallback")) {
      damping = activeConfig.lowConfidenceDamping;
      fringeStrength = 0.45;
      multipliers = multipliers.map((m) => m * damping);
      detectedAlpha *= damping;
    }

    const avgGain = (multipliers[0] + multipliers[1] + multipliers[2]) / 3;
    const alphaMap = geo.mask.alphaMap;
    const mw = geo.width;
    const mh = geo.height;
    const W = geo.watermarkValue;

    // Exact reverse-alpha restoration: I = (C - alpha * W) / (1 - alpha)
    for (let row = 0; row < rh; row++) {
      const my = ry0 + row - geo.y;
      if (my < 0 || my >= mh) continue;
      const maskRowOffset = my * mw;
      const imgRowOffset = row * rw;

      for (let col = 0; col < rw; col++) {
        const mx = rx0 + col - geo.x;
        if (mx < 0 || mx >= mw) continue;

        const baseA = alphaMap[maskRowOffset + mx];
        if (baseA < ALPHA_THRESHOLD) continue;

        const p = (imgRowOffset + col) * 4;
        for (let c = 0; c < 3; c++) {
          let a = baseA * multipliers[c];
          if (a < ALPHA_THRESHOLD) continue;
          if (a > MAX_ALPHA) a = MAX_ALPHA;
          const v = (data[p + c] - a * W) / (1.0 - a);
          data[p + c] = v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
        }
      }
    }

    if (options.smoothEdgeFringe !== false) {
      cleanBoundaryFringe(data, rw, rh, rx0, ry0, geo, avgGain, fringeStrength);
    }

    ctx.putImageData(imageData, rx0, ry0);

    const status =
      confidenceLevel === "high"
        ? "high_confidence_restored"
        : confidenceLevel === "low" || alphaSource === "fallback"
          ? "low_confidence_restored"
          : "restored";

    return {
      ...geo,
      detectedAlpha,
      detected: true,
      restored: true,
      confidence: combinedConfidence,
      confidenceLevel,
      alphaSource,
      alphaConfidence,
      status,
      diagnostics: est
        ? {
            inlierCount: est.inlierCount,
            mad: est.mad,
            positiveStepFrac: est.positiveStepFrac,
            channelAlpha: est.channelAlpha,
          }
        : null,
    };
  }

  function applyUserNudgeToGeo(base, userOffsetX, userOffsetY, userScale, options) {
    const scaledMask = getScaledMask(base.mask, userScale);
    const cx = base.x + base.width / 2 + userOffsetX;
    const cy = base.y + base.height / 2 + userOffsetY;
    return {
      ...base,
      x: Math.round(cx - scaledMask.width / 2),
      y: Math.round(cy - scaledMask.height / 2),
      width: scaledMask.width,
      height: scaledMask.height,
      mask: scaledMask,
      alphaGain: Number.isFinite(options.alphaGain) ? options.alphaGain : 1.0,
      watermarkValue: Number.isFinite(options.watermarkValue) ? options.watermarkValue : 255,
    };
  }

  function emptyResult(imgWidth, imgHeight, options) {
    return {
      ...resolveGeometry(imgWidth, imgHeight, options),
      detectedAlpha: 0,
      detected: false,
      restored: false,
      confidence: 0,
      confidenceLevel: "insufficient",
      alphaSource: "unreliable",
      status: "no_watermark",
      lockValid: false,
      regions: [],
    };
  }

  /**
   * Core full-frame, multi-watermark reverse-alpha unblending pass.
   * Supports:
   *  - Auto full-frame mode: detects & independently restores 1..N validated watermarks anywhere
   *  - Multi-region or single-region locked tracking (with local motion search + re-validation)
   *  - Explicit manual presets & user-picked locations
   */
  function removeWatermarkFromContext(ctx, imgWidth, imgHeight, options = {}) {
    const userOffsetX = Number.isFinite(options.offsetX) ? options.offsetX : 0;
    const userOffsetY = Number.isFinite(options.offsetY) ? options.offsetY : 0;
    const userScale = Number.isFinite(options.scale) ? options.scale : 1.0;
    const hasManualNudge =
      userOffsetX !== 0 || userOffsetY !== 0 || Math.abs(userScale - 1) >= 0.005;

    // 1. Fast path for locked regions (array of regions or single lockedGeometry)
    const lockedList = Array.isArray(options.lockedRegions) && options.lockedRegions.length > 0
      ? options.lockedRegions
      : options.lockedGeometry
        ? [options.lockedGeometry]
        : null;

    if (lockedList) {
      if (options.verifyLocked && !options.isManualLock) {
        const searchRadius = Number.isFinite(options.trackSearchRadius) ? options.trackSearchRadius : 10;
        const verifiedHits = [];
        let allValid = true;

        for (const base of lockedList) {
          const nudged = applyUserNudgeToGeo(base, userOffsetX, userOffsetY, userScale, options);
          const tracked = trackGeometryLocal(ctx, imgWidth, imgHeight, nudged, searchRadius);
          if (!tracked) {
            allValid = false;
            continue;
          }
          const val = validateCandidate(ctx, imgWidth, imgHeight, tracked.geo, tracked.score, "locked");
          if (!val.accepted) {
            allValid = false;
            continue;
          }
          verifiedHits.push({ tracked, val });
        }

        if (allValid && verifiedHits.length > 0) {
          const verifiedRestored = [];
          for (const item of verifiedHits) {
            const res = unblendGeometry(ctx, imgWidth, imgHeight, item.tracked.geo, options, item.val);
            if (res.restored) {
              verifiedRestored.push({ ...res, zncc: item.tracked.score, lockValid: true });
            }
          }
          if (verifiedRestored.length === verifiedHits.length) {
            return {
              ...verifiedRestored[0],
              regions: verifiedRestored,
              lockValid: true,
              fullFrameScanned: false,
            };
          }
          if (options.allowRedetect === false && verifiedRestored.length > 0) {
            return { ...verifiedRestored[0], regions: verifiedRestored, lockValid: false, fullFrameScanned: false };
          }
        }

        // At least one tracked watermark disappeared, dropped confidence, or shifted out of window:
        // fall through cleanly to full-frame re-detection (without having mutated ctx) unless disabled.
        if (options.allowRedetect === false) {
          const partialRestored = [];
          for (const item of verifiedHits) {
            const res = unblendGeometry(ctx, imgWidth, imgHeight, item.tracked.geo, options, item.val);
            if (res.restored) {
              partialRestored.push({ ...res, zncc: item.tracked.score, lockValid: false });
            }
          }
          if (partialRestored.length > 0) {
            return { ...partialRestored[0], regions: partialRestored, lockValid: false, fullFrameScanned: false };
          }
          return { ...emptyResult(imgWidth, imgHeight, options), fullFrameScanned: false };
        }
      } else {
        const restoredList = [];
        for (const base of lockedList) {
          const nudged = applyUserNudgeToGeo(base, userOffsetX, userOffsetY, userScale, options);
          const res = unblendGeometry(ctx, imgWidth, imgHeight, nudged, options);
          if (res.detected || options.isManualLock) {
            restoredList.push({ ...res, lockValid: true });
          }
        }
        if (restoredList.length > 0) {
          return { ...restoredList[0], regions: restoredList, lockValid: true, fullFrameScanned: false };
        }
        return { ...emptyResult(imgWidth, imgHeight, options), fullFrameScanned: false };
      }
    }

    // 2. Position-independent full-frame auto detection (supports multiple watermarks)
    const isAutoPreset = (options.preset || "auto") === "auto";
    if (isAutoPreset && !options.skipAutoDetect) {
      const hits = detectSparklesFullFrame(ctx, imgWidth, imgHeight, options);
      if (!hits.length) {
        return { ...emptyResult(imgWidth, imgHeight, options), fullFrameScanned: true };
      }

      const restoredRegions = [];
      for (const hit of hits) {
        const targetGeo = hasManualNudge
          ? applyUserNudgeToGeo(hit.geo, userOffsetX, userOffsetY, userScale, options)
          : hit.geo;
        const precomputed = hasManualNudge ? null : hit.validation;
        const res = unblendGeometry(ctx, imgWidth, imgHeight, targetGeo, options, precomputed);
        restoredRegions.push({ ...res, zncc: hit.zncc, lockValid: res.restored });
      }

      const primary = restoredRegions.find((r) => r.restored) || restoredRegions[0];
      return {
        ...primary,
        regions: restoredRegions.filter((r) => r.restored),
        allCandidates: restoredRegions,
        lockValid: restoredRegions.some((r) => r.restored),
        fullFrameScanned: true,
      };
    }

    // 3. Explicit manual preset (48x48, 96x96, or Custom PNG)
    const manualGeo = resolveGeometry(imgWidth, imgHeight, options);
    const manualRes = unblendGeometry(ctx, imgWidth, imgHeight, manualGeo, options);
    return {
      ...manualRes,
      regions: manualRes.restored ? [manualRes] : [],
      lockValid: manualRes.restored,
    };
  }

  /**
   * Forward alpha-blend helper for demo watermark synthesis and synthetic benchmarking.
   */
  function applyDemoWatermarkToContext(ctx, imgWidth, imgHeight, options = {}) {
    const geo = resolveGeometry(imgWidth, imgHeight, options);
    const rx0 = Math.max(0, geo.x);
    const ry0 = Math.max(0, geo.y);
    const rx1 = Math.min(imgWidth, geo.x + geo.width);
    const ry1 = Math.min(imgHeight, geo.y + geo.height);
    const rw = rx1 - rx0;
    const rh = ry1 - ry0;

    if (rw <= 0 || rh <= 0) return geo;

    const imageData = ctx.getImageData(rx0, ry0, rw, rh);
    const data = imageData.data;
    const alphaMap = geo.mask.alphaMap;
    const mw = geo.width;
    const W = geo.watermarkValue;
    const gain = geo.alphaGain;

    for (let row = 0; row < rh; row++) {
      const my = ry0 + row - geo.y;
      const maskRowOffset = my * mw;
      const imgRowOffset = row * rw;

      for (let col = 0; col < rw; col++) {
        const mx = rx0 + col - geo.x;
        let alpha = alphaMap[maskRowOffset + mx] * gain;
        if (alpha < ALPHA_THRESHOLD) continue;
        if (alpha > MAX_ALPHA) alpha = MAX_ALPHA;

        const oneMinusAlpha = 1.0 - alpha;
        const alphaW = alpha * W;
        const p = (imgRowOffset + col) * 4;

        data[p] = Math.min(255, Math.round(alphaW + oneMinusAlpha * data[p]));
        data[p + 1] = Math.min(255, Math.round(alphaW + oneMinusAlpha * data[p + 1]));
        data[p + 2] = Math.min(255, Math.round(alphaW + oneMinusAlpha * data[p + 2]));
      }
    }

    ctx.putImageData(imageData, rx0, ry0);
    return geo;
  }

  GLOBAL_SCOPE.WatermarkEngine = {
    preloadMasks,
    exportMasksForWorker,
    setPreloadedMasks,
    loadCustomMaskFile,
    hasCustomMask,
    getCustomMaskVersion,
    getResizedSquareMask,
    configure,
    getConfig,
    releaseBuffers,
    resolveGeometry,
    detectSparklesFullFrame,
    detectSparkleInCorner,
    detectSparkleNearPoint,
    trackGeometryLocal,
    verifyGeometryZNCC,
    estimateEffectiveAlpha,
    removeWatermarkFromContext,
    applyDemoWatermarkToContext,
  };
})();
