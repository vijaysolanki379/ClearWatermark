/**
 * watermark-engine.js
 * Pure client-side reverse-alpha unblending engine for visible corner overlays.
 * Zero external dependencies, zero API calls, 100% static browser execution.
 *
 * Pipeline:
 *   1. Canonical check (standard 96x96 @ 64px & 48x48 @ 32px Gemini placements)
 *   2. Wide bottom-right multi-scale ZNCC template scan (finds sparkles at ANY
 *      corner margin up to 30% of image size, any scale, and any opacity)
 *   3. Full-resolution 1px position + size refinement
 *   4. Per-channel adaptive opacity calibration bounded by physical C >= alpha * W
 *      (eliminates dark shadow artifacts on low-opacity / fade-in video frames)
 *   5. Exact reverse-alpha unblending: I = (C - alpha * W) / (1 - alpha)
 *   6. 1-2px anti-aliased boundary fringe cleanup for JPEG / H.264 / VP9 ringing
 */
(function () {
  "use strict";

  const MASK_PATHS = {
    48: "./assets/masks/bg_48.png?v=2",
    96: "./assets/masks/bg_96.png?v=2",
  };

  const ALPHA_THRESHOLD = 0.002;
  const MAX_ALPHA = 0.96;
  const BASE_MASK_PEAK = 127 / 255; // 0.49804 peak stored inside pre-extracted bg_48/bg_96 PNGs

  const maskCache = {
    48: null,
    96: null,
    custom: null,
  };

  const scaledMaskMemo = new Map();
  const templateMemo = new Map();

  /**
   * Procedural fallback matching the exact measured Gemini 4-pointed sparkle curve
   * (cubic Bezier P0=(0,1), P1=(0.290,0.385), P2=(0.385,0.290), P3=(1,0), uniform 127/255 alpha).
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

    return { width: size, height: size, alphaMap: data, peak: BASE_MASK_PEAK, source: "procedural" };
  }

  function extractAlphaMapFromImage(img) {
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);
    const pixels = ctx.getImageData(0, 0, w, h).data;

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
    };
  }

  function loadMaskAsset(size) {
    if (maskCache[size]) return Promise.resolve(maskCache[size]);
    return new Promise((resolve) => {
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => {
        try {
          const parsed = extractAlphaMapFromImage(img);
          maskCache[size] = parsed;
          scaledMaskMemo.clear();
          templateMemo.clear();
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
          const parsed = extractAlphaMapFromImage(img);
          parsed.name = file.name;
          maskCache.custom = parsed;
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
    const sz = Math.max(12, Math.round(targetSize));
    if (sz === 96 && maskCache[96]) return maskCache[96];
    if (sz === 48 && maskCache[48]) return maskCache[48];

    if (scaledMaskMemo.has(sz)) return scaledMaskMemo.get(sz);

    const srcMask = getBase96Mask();
    const out = getScaledMask(srcMask, sz / srcMask.width);
    if (scaledMaskMemo.size > 160) scaledMaskMemo.clear();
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

    return { width: outW, height: outH, alphaMap: out, peak: mask.peak, source: mask.source };
  }

  /**
   * Build a zero-mean, unit-norm sparse template for fast ZNCC matching.
   */
  function getZNCCTemplate(size, stride) {
    const key = `${size}_${stride}`;
    if (templateMemo.has(key)) return templateMemo.get(key);

    const mask = getResizedSquareMask(size);
    const pts = [];
    let mean = 0;

    for (let y = 0; y < size; y += stride) {
      for (let x = 0; x < size; x += stride) {
        const v = mask.alphaMap[y * size + x];
        pts.push(x, y, v);
        mean += v;
      }
    }

    const n = pts.length / 3;
    mean /= n;
    let norm2 = 0;
    for (let i = 2; i < pts.length; i += 3) {
      pts[i] -= mean;
      norm2 += pts[i] * pts[i];
    }
    const norm = Math.sqrt(norm2) || 1;
    for (let i = 2; i < pts.length; i += 3) {
      pts[i] /= norm;
    }

    const tmpl = { size, n, pts: new Float32Array(pts) };
    if (templateMemo.size > 200) templateMemo.clear();
    templateMemo.set(key, tmpl);
    return tmpl;
  }

  /**
   * Evaluate Zero-Mean Normalized Cross-Correlation (ZNCC) in [-1, 1].
   * Invariant to background brightness AND watermark opacity!
   */
  function evalZNCC(gray, gw, gh, x, y, tmpl) {
    const s = tmpl.size;
    if (x < 0 || y < 0 || x + s > gw || y + s > gh) return -1;

    const pts = tmpl.pts;
    const len = pts.length;
    const n = tmpl.n;
    let sum = 0;
    let sum2 = 0;
    let dot = 0;

    for (let i = 0; i < len; i += 3) {
      const g = gray[(y + pts[i + 1]) * gw + (x + pts[i])];
      sum += g;
      sum2 += g * g;
      dot += g * pts[i + 2];
    }

    const variance = sum2 - (sum * sum) / n;
    if (variance < 12 * n) return -1; // completely flat region
    return dot / Math.sqrt(variance);
  }

  function quantile(arr, q) {
    if (!arr.length) return 0;
    arr.sort((a, b) => a - b);
    const idx = Math.max(0, Math.min(arr.length - 1, Math.floor((arr.length - 1) * q)));
    return arr[idx];
  }

  /**
   * Per-channel adaptive opacity estimation bounded by physical C >= alpha * W.
   * Prevents dark shadows on low-opacity / fade-in video frames AND removes subtle color cast.
   */
  function estimateEffectiveAlpha(data, rw, rh, rx0, ry0, geo) {
    const alphaMap = geo.mask.alphaMap;
    const mw = geo.width;
    const mh = geo.height;
    const peak = geo.mask.peak || BASE_MASK_PEAK;
    const W = geo.watermarkValue;
    const insideThresh = peak * 0.85;

    const inR = [];
    const inG = [];
    const inB = [];
    const outR = [];
    const outG = [];
    const outB = [];

    const step = mw >= 80 ? 2 : 1;

    for (let row = 0; row < rh; row += step) {
      const my = ry0 + row - geo.y;
      for (let col = 0; col < rw; col += step) {
        const mx = rx0 + col - geo.x;
        const p = (row * rw + col) * 4;

        if (my >= 0 && my < mh && mx >= 0 && mx < mw) {
          const a = alphaMap[my * mw + mx];
          if (a >= insideThresh) {
            inR.push(data[p]);
            inG.push(data[p + 1]);
            inB.push(data[p + 2]);
          } else if (a < 0.005) {
            outR.push(data[p]);
            outG.push(data[p + 1]);
            outB.push(data[p + 2]);
          }
        } else {
          outR.push(data[p]);
          outG.push(data[p + 1]);
          outB.push(data[p + 2]);
        }
      }
    }

    if (inR.length < 12 || outR.length < 12) {
      return { detectedAlpha: 0, multipliers: [0, 0, 0], detected: false };
    }

    const medIn = [quantile(inR, 0.5), quantile(inG, 0.5), quantile(inB, 0.5)];
    const medOut = [quantile(outR, 0.5), quantile(outG, 0.5), quantile(outB, 0.5)];

    // Physical non-negativity upper bound per channel: C >= alpha * W => alpha <= (p05 + 3) / W
    const p05In = [quantile(inR, 0.05), quantile(inG, 0.05), quantile(inB, 0.05)];
    const capByChannel = [
      Math.max(0, Math.min(MAX_ALPHA, (p05In[0] + 3) / Math.max(1, W))),
      Math.max(0, Math.min(MAX_ALPHA, (p05In[1] + 3) / Math.max(1, W))),
      Math.max(0, Math.min(MAX_ALPHA, (p05In[2] + 3) / Math.max(1, W))),
    ];
    const minPhysicalCap = Math.min(capByChannel[0], capByChannel[1], capByChannel[2]);

    const rawEst = [null, null, null];
    const validEsts = [];
    for (let c = 0; c < 3; c++) {
      const denom = W - medOut[c];
      if (denom >= 18) {
        const e = (medIn[c] - medOut[c]) / denom;
        rawEst[c] = e;
        validEsts.push(e);
      }
    }

    if (!validEsts.length) {
      const safeAlpha = Math.min(peak, minPhysicalCap);
      const m = safeAlpha / peak;
      return { detectedAlpha: safeAlpha, multipliers: [m, m, m], detected: safeAlpha > 0.03 };
    }

    const sorted = [...validEsts].sort((a, b) => a - b);
    let medEst = sorted[Math.floor(sorted.length / 2)];

    // A white/neutral watermark must lift all measurable channels positively
    if (sorted[0] < 0.02) {
      medEst = Math.max(0, sorted[0]);
    }

    medEst = Math.max(0, Math.min(medEst, minPhysicalCap, 0.85));

    if (medEst < 0.03) {
      return { detectedAlpha: 0, multipliers: [0, 0, 0], detected: false };
    }

    // Allow tight per-channel refinement (±0.04 around medEst) to neutralize slight color tint
    const multipliers = [0, 1, 2].map((c) => {
      let chAlpha = rawEst[c] !== null ? rawEst[c] : medEst;
      chAlpha = Math.max(medEst - 0.04, Math.min(medEst + 0.04, chAlpha));
      chAlpha = Math.max(0, Math.min(chAlpha, capByChannel[c], 0.85));
      return chAlpha / peak;
    });

    return {
      detectedAlpha: medEst,
      multipliers,
      detected: true,
    };
  }

  /**
   * Build grayscale Float32Array from RGBA buffer for fast ZNCC matching.
   */
  function rgbaToGray(data, w, h) {
    const gray = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) {
      const p = i * 4;
      gray[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
    }
    return gray;
  }

  /**
   * Wide bottom-right multi-scale ZNCC sparkle detector.
   * Scans up to 30% x 30% of the bottom-right corner at ANY margin and ANY sparkle size.
   * Runs coarse search on a <=240px grid, then refines at native 1px resolution (~15-35ms total).
   */
  function detectSparkleInCorner(ctx, imgWidth, imgHeight, options = {}) {
    if (imgWidth < 120 || imgHeight < 120) return null;

    // 1. First check canonical Gemini placements (96x96 @ 64px & 48x48 @ 32px) with ±3px refinement
    const canonicalCandidates = [];
    if (imgWidth > 1024 && imgHeight > 1024) {
      canonicalCandidates.push(
        resolveGeometry(imgWidth, imgHeight, { ...options, preset: "96", offsetX: 0, offsetY: 0 }),
        resolveGeometry(imgWidth, imgHeight, { ...options, preset: "48", offsetX: 0, offsetY: 0 })
      );
    } else {
      canonicalCandidates.push(
        resolveGeometry(imgWidth, imgHeight, { ...options, preset: "48", offsetX: 0, offsetY: 0 }),
        resolveGeometry(imgWidth, imgHeight, { ...options, preset: "96", offsetX: 0, offsetY: 0 })
      );
    }

    const canRoiSize = Math.min(200, imgWidth, imgHeight);
    const canRoiX = imgWidth - canRoiSize;
    const canRoiY = imgHeight - canRoiSize;
    const canData = ctx.getImageData(canRoiX, canRoiY, canRoiSize, canRoiSize).data;
    const canGray = rgbaToGray(canData, canRoiSize, canRoiSize);

    let bestCanonical = { score: -1, geo: null };
    for (const cand of canonicalCandidates) {
      const tmpl = getZNCCTemplate(cand.width, cand.width >= 72 ? 3 : 2);
      for (let dy = -3; dy <= 3; dy++) {
        for (let dx = -3; dx <= 3; dx++) {
          const lx = cand.x + dx - canRoiX;
          const ly = cand.y + dy - canRoiY;
          const sc = evalZNCC(canGray, canRoiSize, canRoiSize, lx, ly, tmpl);
          if (sc > bestCanonical.score) {
            bestCanonical = {
              score: sc,
              geo: { ...cand, x: cand.x + dx, y: cand.y + dy },
            };
          }
        }
      }
    }

    // Only short-circuit before wide scan if canonical match is overwhelmingly strong (>= 0.84)
    if (bestCanonical.score >= 0.84 && bestCanonical.geo) {
      return { geo: bestCanonical.geo, zncc: bestCanonical.score, mode: "canonical" };
    }

    // 2. Wide bottom-right quadrant scan (up to 34% x 34% of image) on a downsampled coarse grid
    const roiW = Math.min(imgWidth, Math.max(220, Math.round(imgWidth * 0.34)));
    const roiH = Math.min(imgHeight, Math.max(220, Math.round(imgHeight * 0.34)));
    const roiX = imgWidth - roiW;
    const roiY = imgHeight - roiH;

    const maxGrid = 220;
    const ds = Math.max(1, Math.max(roiW, roiH) / maxGrid);
    const gw = Math.max(32, Math.round(roiW / ds));
    const gh = Math.max(32, Math.round(roiH / ds));

    // Downsample ROI via an offscreen canvas (hardware-accelerated bilinear)
    const tmp = document.createElement("canvas");
    tmp.width = gw;
    tmp.height = gh;
    const tctx = tmp.getContext("2d", { willReadFrequently: true });
    tctx.drawImage(ctx.canvas, roiX, roiY, roiW, roiH, 0, 0, gw, gh);
    const coarseData = tctx.getImageData(0, 0, gw, gh).data;
    const coarseGray = rgbaToGray(coarseData, gw, gh);

    const minDim = Math.min(imgWidth, imgHeight);
    const minSzFull = Math.max(24, Math.round(minDim * 0.025));
    const maxSzFull = Math.min(Math.round(Math.min(roiW, roiH) * 0.65), Math.round(minDim * 0.14));

    const minSzC = Math.max(14, Math.round(minSzFull / ds));
    const maxSzC = Math.min(Math.min(gw, gh) - 4, Math.max(minSzC + 4, Math.round(maxSzFull / ds)));
    const sizeStep = Math.max(3, Math.round((maxSzC - minSzC) / 10));

    let bestCoarse = { score: -1, x: 0, y: 0, size: minSzC };
    for (let sz = minSzC; sz <= maxSzC; sz += sizeStep) {
      const tmpl = getZNCCTemplate(sz, sz >= 36 ? 3 : 2);
      const posStep = Math.max(2, Math.floor(sz / 8));
      for (let y = 0; y <= gh - sz; y += posStep) {
        for (let x = 0; x <= gw - sz; x += posStep) {
          const sc = evalZNCC(coarseGray, gw, gh, x, y, tmpl);
          if (sc > bestCoarse.score) {
            bestCoarse = { score: sc, x, y, size: sz };
          }
        }
      }
    }

    // Compare best coarse match vs. best canonical fallback
    if (bestCoarse.score < 0.56) {
      if (bestCanonical.score >= 0.42 && bestCanonical.geo) {
        return { geo: bestCanonical.geo, zncc: bestCanonical.score, mode: "canonical" };
      }
      return null;
    }

    // 3. Full-resolution 1px refinement around the coarse winner!
    const estX = roiX + Math.round(bestCoarse.x * ds);
    const estY = roiY + Math.round(bestCoarse.y * ds);
    const estSz = Math.round(bestCoarse.size * ds);

    const searchPad = Math.max(8, Math.round(ds * 4) + 6);
    const fX0 = Math.max(0, estX - searchPad);
    const fY0 = Math.max(0, estY - searchPad);
    const fX1 = Math.min(imgWidth, estX + estSz + searchPad + Math.round(ds * 4));
    const fY1 = Math.min(imgHeight, estY + estSz + searchPad + Math.round(ds * 4));
    const fW = fX1 - fX0;
    const fH = fY1 - fY0;

    if (fW < 16 || fH < 16) return null;

    const fineData = ctx.getImageData(fX0, fY0, fW, fH).data;
    const fineGray = rgbaToGray(fineData, fW, fH);

    const szSpan = Math.max(4, Math.round(ds * 3));
    const szStepFine = szSpan > 8 ? 2 : 1;
    let fineBest = { score: -1, x: estX - fX0, y: estY - fY0, size: estSz };

    for (let sz = Math.max(16, estSz - szSpan); sz <= estSz + szSpan; sz += szStepFine) {
      if (sz >= fW || sz >= fH) continue;
      const tmpl = getZNCCTemplate(sz, sz >= 64 ? 3 : 2);
      const lxBase = estX - fX0;
      const lyBase = estY - fY0;
      const posSpan = Math.max(5, Math.round(ds * 2.5));
      for (let dy = -posSpan; dy <= posSpan; dy += 2) {
        for (let dx = -posSpan; dx <= posSpan; dx += 2) {
          const sc = evalZNCC(fineGray, fW, fH, lxBase + dx, lyBase + dy, tmpl);
          if (sc > fineBest.score) {
            fineBest = { score: sc, x: lxBase + dx, y: lyBase + dy, size: sz };
          }
        }
      }
    }

    // Final 1px polish around fineBest (exact stride=1 for crisp sub-pixel lock)
    let finalBest = { ...fineBest };
    for (let sz = Math.max(16, fineBest.size - 4); sz <= fineBest.size + 4; sz++) {
      if (sz >= fW || sz >= fH) continue;
      const tmpl = getZNCCTemplate(sz, sz >= 72 ? 2 : 1);
      for (let dy = -3; dy <= 3; dy++) {
        for (let dx = -3; dx <= 3; dx++) {
          const sc = evalZNCC(fineGray, fW, fH, fineBest.x + dx, fineBest.y + dy, tmpl);
          if (sc > finalBest.score) {
            finalBest = { score: sc, x: fineBest.x + dx, y: fineBest.y + dy, size: sz };
          }
        }
      }
    }

    // Pick whichever beat the other between wide-scan and canonical
    if (bestCanonical.geo && bestCanonical.score > finalBest.score) {
      if (bestCanonical.score >= 0.45) {
        return { geo: bestCanonical.geo, zncc: bestCanonical.score, mode: "canonical" };
      }
      return null;
    }

    if (finalBest.score < 0.56) {
      if (bestCanonical.score >= 0.45 && bestCanonical.geo) {
        return { geo: bestCanonical.geo, zncc: bestCanonical.score, mode: "canonical" };
      }
      return null;
    }

    const mask = getResizedSquareMask(finalBest.size);
    return {
      zncc: finalBest.score,
      mode: "auto-scan",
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
   * Fast localized ZNCC verification at a known geometry (<0.15ms).
   * Used during video playback/export to confirm the locked watermark is still present
   * on the current frame and automatically trigger re-detection on scene/clip changes.
   */
  function verifyGeometryZNCC(ctx, imgWidth, imgHeight, geo) {
    if (!geo || geo.width < 12 || geo.height < 12) return -1;
    const x0 = Math.max(0, geo.x);
    const y0 = Math.max(0, geo.y);
    const x1 = Math.min(imgWidth, geo.x + geo.width);
    const y1 = Math.min(imgHeight, geo.y + geo.height);
    const rw = x1 - x0;
    const rh = y1 - y0;
    if (rw < geo.width || rh < geo.height) return -1;

    const data = ctx.getImageData(x0, y0, rw, rh).data;
    const gray = rgbaToGray(data, rw, rh);
    const tmpl = getZNCCTemplate(geo.width, geo.width >= 64 ? 3 : 2);
    return evalZNCC(gray, rw, rh, 0, 0, tmpl);
  }

  /**
   * Localized multi-scale ZNCC snap around a user-clicked point (cx, cy).
   * Allows removing sparkles located anywhere on the canvas with one tap/click.
   */
  function detectSparkleNearPoint(ctx, imgWidth, imgHeight, cx, cy, options = {}) {
    const minDim = Math.min(imgWidth, imgHeight);
    const minSz = Math.max(20, Math.round(minDim * 0.025));
    const maxSz = Math.min(220, Math.round(minDim * 0.16));
    const halfWin = Math.round(maxSz * 1.05);

    const fX0 = Math.max(0, Math.round(cx - halfWin));
    const fY0 = Math.max(0, Math.round(cy - halfWin));
    const fX1 = Math.min(imgWidth, Math.round(cx + halfWin));
    const fY1 = Math.min(imgHeight, Math.round(cy + halfWin));
    const fW = fX1 - fX0;
    const fH = fY1 - fY0;
    if (fW < 24 || fH < 24) return null;

    const data = ctx.getImageData(fX0, fY0, fW, fH).data;
    const gray = rgbaToGray(data, fW, fH);
    const lcx = cx - fX0;
    const lcy = cy - fY0;

    let best = { score: -1, x: 0, y: 0, size: Math.round((minSz + maxSz) / 2) };
    const szStep = Math.max(4, Math.round((maxSz - minSz) / 14));
    for (let sz = minSz; sz <= maxSz; sz += szStep) {
      if (sz >= fW || sz >= fH) continue;
      const tmpl = getZNCCTemplate(sz, sz >= 64 ? 3 : 2);
      const bx = Math.round(lcx - sz / 2);
      const by = Math.round(lcy - sz / 2);
      const span = Math.round(sz * 0.45);
      const step = Math.max(2, Math.floor(sz / 10));
      for (let dy = -span; dy <= span; dy += step) {
        for (let dx = -span; dx <= span; dx += step) {
          const sc = evalZNCC(gray, fW, fH, bx + dx, by + dy, tmpl);
          if (sc > best.score) best = { score: sc, x: bx + dx, y: by + dy, size: sz };
        }
      }
    }

    // 1px polish around best
    let fine = { ...best };
    for (let sz = Math.max(16, best.size - 4); sz <= best.size + 4; sz++) {
      if (sz >= fW || sz >= fH) continue;
      const tmpl = getZNCCTemplate(sz, sz >= 72 ? 2 : 1);
      for (let dy = -4; dy <= 4; dy++) {
        for (let dx = -4; dx <= 4; dx++) {
          const sc = evalZNCC(gray, fW, fH, best.x + dx, best.y + dy, tmpl);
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

    const centerX = imgWidth - defaultMargin - baseSize / 2 + offsetX;
    const centerY = imgHeight - defaultMargin - baseSize / 2 + offsetY;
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
   * Smooth the 2px silhouette transition band (1px inside + 1px outside the mask outline)
   * where sub-pixel resizing, JPEG, or H.264/VP9 compression leaves faint hairline ringing.
   * Leaves 100% of interior texture untouched.
   */
  function cleanBoundaryFringe(data, rw, rh, rx0, ry0, geo, avgGain) {
    const alphaMap = geo.mask.alphaMap;
    const mw = geo.width;
    const mh = geo.height;
    const peak = (geo.mask.peak || BASE_MASK_PEAK) * avgGain;
    if (peak < 0.03) return;

    const lowEdge = peak * 0.04;
    const highEdge = peak * 0.9;

    const getAlphaAt = (row, col) => {
      const my = ry0 + row - geo.y;
      const mx = rx0 + col - geo.x;
      if (my < 0 || my >= mh || mx < 0 || mx >= mw) return 0;
      return Math.min(MAX_ALPHA, alphaMap[my * mw + mx] * avgGain);
    };

    // Mark every pixel within 1px of the mask edge transition (both just inside and just outside)
    const isBand = new Uint8Array(rw * rh);
    for (let row = 1; row < rh - 1; row++) {
      for (let col = 1; col < rw - 1; col++) {
        const a = getAlphaAt(row, col);
        if (a > lowEdge && a < highEdge) {
          isBand[row * rw + col] = 1;
          continue;
        }
        // Check 4-connected neighbors: if this pixel borders the transition edge, include it in the 2px band
        const hasInsideNeighbor =
          getAlphaAt(row - 1, col) > lowEdge ||
          getAlphaAt(row + 1, col) > lowEdge ||
          getAlphaAt(row, col - 1) > lowEdge ||
          getAlphaAt(row, col + 1) > lowEdge;
        const hasOutsideNeighbor =
          getAlphaAt(row - 1, col) < highEdge ||
          getAlphaAt(row + 1, col) < highEdge ||
          getAlphaAt(row, col - 1) < highEdge ||
          getAlphaAt(row, col + 1) < highEdge;

        if ((a <= lowEdge && hasInsideNeighbor) || (a >= highEdge && hasOutsideNeighbor)) {
          isBand[row * rw + col] = 1;
        }
      }
    }

    const copy = new Uint8ClampedArray(data);

    for (let row = 1; row < rh - 1; row++) {
      for (let col = 1; col < rw - 1; col++) {
        if (!isBand[row * rw + col]) continue;

        let rSum = 0;
        let gSum = 0;
        let bSum = 0;
        let wSum = 0;

        for (let dy = -3; dy <= 3; dy++) {
          const nr = row + dy;
          if (nr < 0 || nr >= rh) continue;
          for (let dx = -3; dx <= 3; dx++) {
            const nc = col + dx;
            if (nc < 0 || nc >= rw) continue;
            // Sample strictly from clean non-band pixels (pure inside or pure outside)
            if (isBand[nr * rw + nc]) continue;
            const dist2 = dx * dx + dy * dy;
            if (dist2 === 0 || dist2 > 10) continue;
            const np = (nr * rw + nc) * 4;
            const weight = 1 / dist2;
            rSum += copy[np] * weight;
            gSum += copy[np + 1] * weight;
            bSum += copy[np + 2] * weight;
            wSum += weight;
          }
        }

        if (wSum > 0) {
          const p = (row * rw + col) * 4;
          const nrVal = rSum / wSum;
          const ngVal = gSum / wSum;
          const nbVal = bSum / wSum;
          const diff =
            (Math.abs(copy[p] - nrVal) + Math.abs(copy[p + 1] - ngVal) + Math.abs(copy[p + 2] - nbVal)) /
            3;
          const blend = diff > 4 ? 0.92 : 0.55;

          data[p] = Math.round(copy[p] * (1 - blend) + nrVal * blend);
          data[p + 1] = Math.round(copy[p + 1] * (1 - blend) + ngVal * blend);
          data[p + 2] = Math.round(copy[p + 2] * (1 - blend) + nbVal * blend);
        }
      }
    }
  }

  /**
   * Unblend a single resolved geometry in-place on ctx.
   */
  function unblendGeometry(ctx, imgWidth, imgHeight, geo, options = {}) {
    const pad = 5;
    const rx0 = Math.max(0, geo.x - pad);
    const ry0 = Math.max(0, geo.y - pad);
    const rx1 = Math.min(imgWidth, geo.x + geo.width + pad);
    const ry1 = Math.min(imgHeight, geo.y + geo.height + pad);
    const rw = rx1 - rx0;
    const rh = ry1 - ry0;

    if (rw <= 0 || rh <= 0) return { ...geo, detectedAlpha: 0, detected: false };

    const imageData = ctx.getImageData(rx0, ry0, rw, rh);
    const data = imageData.data;

    let multipliers = [geo.alphaGain, geo.alphaGain, geo.alphaGain];
    let detectedAlpha = (geo.mask.peak || BASE_MASK_PEAK) * geo.alphaGain;
    let detected = true;

    if (options.autoAlpha !== false) {
      const est = estimateEffectiveAlpha(data, rw, rh, rx0, ry0, geo);
      detected = est.detected;
      detectedAlpha = est.detectedAlpha * geo.alphaGain;
      multipliers = est.multipliers.map((m) => m * geo.alphaGain);
    }

    const avgGain = (multipliers[0] + multipliers[1] + multipliers[2]) / 3;
    if (avgGain <= 0.005) {
      return { ...geo, detectedAlpha: 0, detected: false };
    }

    const alphaMap = geo.mask.alphaMap;
    const mw = geo.width;
    const mh = geo.height;
    const W = geo.watermarkValue;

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
      cleanBoundaryFringe(data, rw, rh, rx0, ry0, geo, avgGain);
    }

    ctx.putImageData(imageData, rx0, ry0);
    return { ...geo, detectedAlpha, detected };
  }

  /**
   * Core reverse-alpha unblending pass on a CanvasRenderingContext2D.
   * Supports:
   *  - Auto mode: multi-scale wide-corner ZNCC detection + up to 2 passes (handles double watermarks!)
   *  - Locked geometry (for 60fps video playback/export after initial detection)
   *  - Manual preset / offset / scale overrides from the Adjust Alignment drawer
   */
  function removeWatermarkFromContext(ctx, imgWidth, imgHeight, options = {}) {
    const userOffsetX = Number.isFinite(options.offsetX) ? options.offsetX : 0;
    const userOffsetY = Number.isFinite(options.offsetY) ? options.offsetY : 0;
    const userScale = Number.isFinite(options.scale) ? options.scale : 1.0;

    // Fast path for locked geometry (user-picked location OR cached video lock)
    if (options.lockedGeometry) {
      const base = options.lockedGeometry;
      const scaledMask = getScaledMask(base.mask, userScale);
      const cx = base.x + base.width / 2 + userOffsetX;
      const cy = base.y + base.height / 2 + userOffsetY;
      const lockedGeo = {
        ...base,
        x: Math.round(cx - scaledMask.width / 2),
        y: Math.round(cy - scaledMask.height / 2),
        width: scaledMask.width,
        height: scaledMask.height,
        mask: scaledMask,
        alphaGain: Number.isFinite(options.alphaGain) ? options.alphaGain : 1.0,
        watermarkValue: Number.isFinite(options.watermarkValue) ? options.watermarkValue : 255,
      };

      // If this lock came from auto-detection on a video, verify it still matches this frame!
      if (options.verifyLocked && !options.isManualLock) {
        const currentZncc = verifyGeometryZNCC(ctx, imgWidth, imgHeight, lockedGeo);
        if (currentZncc >= 0.48) {
          const res = unblendGeometry(ctx, imgWidth, imgHeight, lockedGeo, options);
          if (res.detected) {
            return { ...res, zncc: currentZncc, lockValid: true };
          }
        }
        // Lock lost on this clip/frame: fall through to re-detect if allowed!
        if (!options.allowRedetect) {
          return { ...lockedGeo, detectedAlpha: 0, detected: false, zncc: currentZncc, lockValid: false };
        }
      } else {
        const res = unblendGeometry(ctx, imgWidth, imgHeight, lockedGeo, options);
        return { ...res, lockValid: true };
      }
    }

    const isAutoPreset = (options.preset || "auto") === "auto";
    const hasManualNudge =
      userOffsetX !== 0 || userOffsetY !== 0 || Math.abs(userScale - 1) >= 0.005;

    if (isAutoPreset && !options.skipAutoDetect) {
      const firstHit = detectSparkleInCorner(ctx, imgWidth, imgHeight, options);
      if (!firstHit) {
        return {
          ...resolveGeometry(imgWidth, imgHeight, options),
          detectedAlpha: 0,
          detected: false,
        };
      }

      // Apply any manual nudges relative to the auto-detected sparkle!
      let targetGeo = firstHit.geo;
      if (hasManualNudge) {
        const scaledMask = getScaledMask(targetGeo.mask, userScale);
        const cx = targetGeo.x + targetGeo.width / 2 + userOffsetX;
        const cy = targetGeo.y + targetGeo.height / 2 + userOffsetY;
        targetGeo = {
          ...targetGeo,
          x: Math.round(cx - scaledMask.width / 2),
          y: Math.round(cy - scaledMask.height / 2),
          width: scaledMask.width,
          height: scaledMask.height,
          mask: scaledMask,
        };
      }

      const firstRes = unblendGeometry(ctx, imgWidth, imgHeight, targetGeo, options);

      // Second pass strictly if no manual nudge and a strong secondary sparkle exists
      // (handles re-generated/padded images that carry both an outer and inner sparkle)
      if (!hasManualNudge && firstRes.detected && !options.singlePass) {
        const secondHit = detectSparkleInCorner(ctx, imgWidth, imgHeight, options);
        if (secondHit && secondHit.zncc >= 0.72) {
          const dist = Math.hypot(
            secondHit.geo.x - targetGeo.x,
            secondHit.geo.y - targetGeo.y
          );
          if (dist > Math.min(targetGeo.width, secondHit.geo.width) * 0.5) {
            unblendGeometry(ctx, imgWidth, imgHeight, secondHit.geo, options);
          }
        }
      }

      return { ...firstRes, zncc: firstHit.zncc };
    }

    // Explicit manual preset (48x48, 96x96, or Custom PNG)
    const manualGeo = resolveGeometry(imgWidth, imgHeight, options);
    return unblendGeometry(ctx, imgWidth, imgHeight, manualGeo, options);
  }

  /**
   * Forward alpha-blend helper strictly used to synthesize a realistic watermarked
   * sample image when the user clicks "Try Demo Image".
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

    for (let row = 0; row < rh; row++) {
      const my = ry0 + row - geo.y;
      const maskRowOffset = my * mw;
      const imgRowOffset = row * rw;

      for (let col = 0; col < rw; col++) {
        const mx = rx0 + col - geo.x;
        const alpha = alphaMap[maskRowOffset + mx];
        if (alpha < ALPHA_THRESHOLD) continue;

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

  window.WatermarkEngine = {
    preloadMasks,
    loadCustomMaskFile,
    hasCustomMask,
    resolveGeometry,
    detectSparkleInCorner,
    detectSparkleNearPoint,
    verifyGeometryZNCC,
    removeWatermarkFromContext,
    applyDemoWatermarkToContext,
  };
})();
