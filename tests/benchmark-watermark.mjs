/**
 * tests/benchmark-watermark.mjs
 * Zero-dependency synthetic + real regression & performance benchmark suite
 * for ClearWatermark (js/watermark-engine.js & js/video-engine.js).
 *
 * Run with: node tests/benchmark-watermark.mjs
 */
import fs from "fs";
import zlib from "zlib";
import { createRequire } from "module";
import { performance } from "perf_hooks";

const require = createRequire(import.meta.url);

// ---------------------------------------------------------------------------
// Minimal pure-JS PNG reader for loading real masks & test screenshots
// ---------------------------------------------------------------------------
function readPNG(filePath) {
  const buf = fs.readFileSync(filePath);
  let pos = 8;
  let w = 0;
  let h = 0;
  let colorType = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      colorType = data[9];
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
    pos += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const bpp = colorType === 6 ? 4 : 3;
  const stride = w * bpp;
  const recon = Buffer.alloc(h * stride);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const rowOff = y * stride;
    const srcOff = y * (stride + 1) + 1;
    for (let x = 0; x < stride; x++) {
      const val = raw[srcOff + x];
      const a = x >= bpp ? recon[rowOff + x - bpp] : 0;
      const b = y > 0 ? recon[rowOff - stride + x] : 0;
      const c = x >= bpp && y > 0 ? recon[rowOff - stride + x - bpp] : 0;
      let out = val;
      if (f === 1) out = (val + a) & 255;
      else if (f === 2) out = (val + b) & 255;
      else if (f === 3) out = (val + ((a + b) >> 1)) & 255;
      else if (f === 4) out = (val + paeth(a, b, c)) & 255;
      recon[rowOff + x] = out;
    }
  }
  const rgba = new Uint8ClampedArray(w * h * 4);
  if (bpp === 4) {
    rgba.set(recon);
  } else {
    for (let i = 0; i < w * h; i++) {
      rgba[i * 4] = recon[i * 3];
      rgba[i * 4 + 1] = recon[i * 3 + 1];
      rgba[i * 4 + 2] = recon[i * 3 + 2];
      rgba[i * 4 + 3] = 255;
    }
  }
  return { width: w, height: h, data: rgba };
}

function cropPNG(png, x0, y0, w, h) {
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    const off = ((y0 + y) * png.width + x0) * 4;
    out.set(png.data.subarray(off, off + w * 4), y * w * 4);
  }
  return { width: w, height: h, data: out };
}

// ---------------------------------------------------------------------------
// Headless Canvas 2D Shim
// ---------------------------------------------------------------------------
function makeCanvas(w = 1, h = 1, initData = null) {
  const c = {
    _w: w,
    _h: h,
    _data: initData ? new Uint8ClampedArray(initData) : new Uint8ClampedArray(w * h * 4),
    get width() {
      return this._w;
    },
    set width(v) {
      this._w = v;
      this._data = new Uint8ClampedArray(Math.max(0, this._w * this._h * 4));
    },
    get height() {
      return this._h;
    },
    set height(v) {
      this._h = v;
      this._data = new Uint8ClampedArray(Math.max(0, this._w * this._h * 4));
    },
  };
  const ctx = {
    canvas: c,
    drawImage(src, sx, sy, sw, sh, dx, dy, dw, dh) {
      if (arguments.length === 3) {
        dx = sx;
        dy = sy;
        sx = 0;
        sy = 0;
        sw = src.width;
        sh = src.height;
        dw = src.width;
        dh = src.height;
      } else if (arguments.length === 5) {
        dx = sx;
        dy = sy;
        dw = sw;
        dh = sh;
        sx = 0;
        sy = 0;
        sw = src.width;
        sh = src.height;
      }
      const sdata = src._data || src.data;
      const srcW = src.width;
      const srcH = src.height;
      for (let y = 0; y < dh; y++) {
        const fy = sy + ((y + 0.5) / dh) * sh - 0.5;
        const y0 = Math.max(0, Math.min(srcH - 1, Math.floor(fy)));
        const y1 = Math.max(0, Math.min(srcH - 1, y0 + 1));
        const wy = Math.max(0, Math.min(1, fy - y0));
        for (let x = 0; x < dw; x++) {
          const fx = sx + ((x + 0.5) / dw) * sw - 0.5;
          const x0 = Math.max(0, Math.min(srcW - 1, Math.floor(fx)));
          const x1 = Math.max(0, Math.min(srcW - 1, x0 + 1));
          const wx = Math.max(0, Math.min(1, fx - x0));
          const dp = ((dy + y) * c._w + (dx + x)) * 4;
          for (let ch = 0; ch < 4; ch++) {
            const p00 = sdata[(y0 * srcW + x0) * 4 + ch];
            const p10 = sdata[(y0 * srcW + x1) * 4 + ch];
            const p01 = sdata[(y1 * srcW + x0) * 4 + ch];
            const p11 = sdata[(y1 * srcW + x1) * 4 + ch];
            const top = p00 + (p10 - p00) * wx;
            const bot = p01 + (p11 - p01) * wx;
            c._data[dp + ch] = Math.round(top + (bot - top) * wy);
          }
        }
      }
    },
    getImageData(x, y, rw, rh) {
      const out = new Uint8ClampedArray(rw * rh * 4);
      for (let row = 0; row < rh; row++) {
        const srcOff = ((y + row) * c._w + x) * 4;
        out.set(c._data.subarray(srcOff, srcOff + rw * 4), row * rw * 4);
      }
      return { width: rw, height: rh, data: out };
    },
    putImageData(imgData, x, y) {
      const rw = imgData.width;
      const rh = imgData.height;
      for (let row = 0; row < rh; row++) {
        const dstOff = ((y + row) * c._w + x) * 4;
        c._data.set(imgData.data.subarray(row * rw * 4, (row + 1) * rw * 4), dstOff);
      }
    },
  };
  c.getContext = () => ctx;
  return c;
}

// Install browser globals for static scripts
global.window = {};
global.document = { createElement: () => makeCanvas(1, 1) };
const customMaskBlobs = new Map();
global.URL = {
  createObjectURL(file) {
    const key = `blob://custom_${Math.random()}`;
    customMaskBlobs.set(key, file);
    return key;
  },
  revokeObjectURL(key) {
    customMaskBlobs.delete(key);
  },
};
global.Image = class {
  set src(val) {
    if (customMaskBlobs.has(val)) {
      const f = customMaskBlobs.get(val);
      this.width = this.naturalWidth = f.width;
      this.height = this.naturalHeight = f.height;
      this.data = f.data;
      setTimeout(() => this.onload && this.onload(), 0);
      return;
    }
    const cleanPath = val.replace(/\?.*$/, "").replace(/^\.\//, "");
    const png = readPNG(cleanPath);
    this.width = this.naturalWidth = png.width;
    this.height = this.naturalHeight = png.height;
    this.data = png.data;
    setTimeout(() => this.onload && this.onload(), 0);
  }
};

require("../js/watermark-engine.js");
require("../js/video-engine.js");

const E = global.window.WatermarkEngine;
const V = global.window.VideoEngine;

// ---------------------------------------------------------------------------
// Deterministic PRNG & Synthetic Background Generators
// ---------------------------------------------------------------------------
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clamp255(v) {
  return v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
}

function generateBackground(type, w, h, seed = 42) {
  const data = new Uint8ClampedArray(w * h * 4);
  const rand = mulberry32(seed);

  for (let y = 0; y < h; y++) {
    const ny = y / h;
    for (let x = 0; x < w; x++) {
      const nx = x / w;
      const p = (y * w + x) * 4;
      let r = 40;
      let g = 45;
      let b = 55;

      if (type === "dark") {
        r = 18 + nx * 16;
        g = 20 + ny * 18;
        b = 26 + (nx + ny) * 12;
      } else if (type === "light") {
        r = 195 + nx * 30;
        g = 202 + ny * 26;
        b = 212 + (1 - nx) * 20;
      } else if (type === "gradient") {
        r = 25 + nx * 140;
        g = 40 + ny * 125;
        b = 90 + (1 - nx) * 110;
      } else if (type === "textured") {
        const wave = Math.sin(x * 0.14) * Math.cos(y * 0.11) * 28 + Math.sin((x + y) * 0.06) * 18;
        const grain = (rand() - 0.5) * 18;
        r = 78 + wave + grain;
        g = 86 + wave * 0.8 + grain;
        b = 94 + wave * 0.6 + grain;
      } else if (type === "foliage") {
        // Organic high-frequency leaf clusters (green/gold/shadow)
        const c1 = Math.sin(x * 0.23 + Math.sin(y * 0.17) * 2.2) * 32;
        const c2 = Math.cos(y * 0.29 - Math.cos(x * 0.19) * 1.9) * 28;
        const speck = (rand() - 0.5) * 24;
        r = 42 + (c1 + c2) * 0.45 + speck * 0.6;
        g = 88 + (c1 + c2) * 0.85 + speck;
        b = 36 + (c1 - c2) * 0.35 + speck * 0.5;
      } else if (type === "buildings") {
        // Architectural facade with sharp window mullions & brick grid
        const winX = x % 44;
        const winY = y % 56;
        const isMullion = winX < 4 || winY < 5;
        const isGlass = winX >= 6 && winX <= 36 && winY >= 8 && winY <= 46;
        if (isMullion) {
          r = 42; g = 46; b = 54;
        } else if (isGlass) {
          r = 95 + (winY / 46) * 55;
          g = 122 + (winY / 46) * 50;
          b = 152 + (winY / 46) * 45;
        } else {
          r = 128 + ((x >> 2) % 3) * 6;
          g = 122 + ((y >> 2) % 3) * 5;
          b = 114;
        }
      } else if (type === "neon") {
        // Dark sci-fi floor with bright horizontal + curved cyan/magenta neon glow
        const ringY = h - 72 + Math.sin((x - w * 0.7) * 0.015) * 12;
        const glowCyan = Math.exp(-Math.pow((y - ringY) / 10, 2)) * 185;
        const glowMag = Math.exp(-Math.pow((x - (w - 135)) / 14, 2)) * 90;
        r = 16 + glowCyan * 0.25 + glowMag * 0.9;
        g = 26 + glowCyan * 0.88 + glowMag * 0.2;
        b = 42 + glowCyan * 0.98 + glowMag * 0.85;
      } else if (type === "highfreq") {
        // Fine diagonal lines & geometric stripes
        const d1 = ((x + y) % 10) < 3 ? 45 : 0;
        const d2 = ((x - y + 4000) % 14) < 2 ? 35 : 0;
        r = 65 + d1 + d2;
        g = 72 + d1 + d2;
        b = 84 + d1 + d2;
      }

      data[p] = clamp255(r);
      data[p + 1] = clamp255(g);
      data[p + 2] = clamp255(b);
      data[p + 3] = 255;
    }
  }
  return data;
}

/**
 * Add natural decoy sparkle-like features into the bottom-right corner for negative testing.
 */
function paintDecoyPattern(data, w, h, decoyType) {
  const cx = w - 82;
  const cy = h - 82;
  for (let y = Math.max(0, cy - 50); y < Math.min(h, cy + 50); y++) {
    for (let x = Math.max(0, cx - 50); x < Math.min(w, cx + 50); x++) {
      const dx = x - cx;
      const dy = y - cy;
      const p = (y * w + x) * 4;
      if (decoyType === "lens_flare") {
        // Point-source radial starburst with hot bright center + soft decaying rays
        const r = Math.hypot(dx, dy);
        const core = Math.exp(-(r * r) / 42) * 210;
        const rays = (Math.exp(-Math.abs(dx) / 2.2) * Math.exp(-Math.abs(dy) / 22) +
          Math.exp(-Math.abs(dy) / 2.2) * Math.exp(-Math.abs(dx) / 22)) * 130;
        const add = core + rays;
        data[p] = clamp255(data[p] + add);
        data[p + 1] = clamp255(data[p + 1] + add);
        data[p + 2] = clamp255(data[p + 2] + add * 0.95);
      } else if (decoyType === "colored_star") {
        // Bright cyan/blue 4-pointed UI star icon (high B/G, drops R)
        const ax = Math.abs(dx) / 24;
        const ay = Math.abs(dy) / 24;
        if (ax <= 1 && ay <= 1 && Math.sqrt(ax) + Math.sqrt(ay) <= 1.0) {
          data[p] = clamp255(data[p] * 0.45);
          data[p + 1] = clamp255(data[p + 1] * 0.5 + 110);
          data[p + 2] = clamp255(data[p + 2] * 0.4 + 150);
        }
      } else if (decoyType === "dark_star") {
        // Dark cutout star silhouette (inverted polarity)
        const ax = Math.abs(dx) / 24;
        const ay = Math.abs(dy) / 24;
        if (ax <= 1 && ay <= 1 && Math.sqrt(ax) + Math.sqrt(ay) <= 1.0) {
          data[p] = clamp255(data[p] * 0.4);
          data[p + 1] = clamp255(data[p + 1] * 0.4);
          data[p + 2] = clamp255(data[p + 2] * 0.4);
        }
      } else if (decoyType === "diamond_reflection") {
        // Asymmetric specular diamond/triangle reflection
        if (dx >= -20 && dx <= 28 && dy >= -18 && dy <= 12 && Math.abs(dx) * 0.7 + Math.abs(dy) < 20) {
          data[p] = clamp255(data[p] + 75);
          data[p + 1] = clamp255(data[p + 1] + 72);
          data[p + 2] = clamp255(data[p + 2] + 68);
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Realistic 8x8 2D DCT JPEG + 4:2:0 Video Compression Simulation (ROI-local)
// ---------------------------------------------------------------------------
const COS_TABLE = new Float32Array(64);
for (let u = 0; u < 8; u++) {
  for (let x = 0; x < 8; x++) {
    COS_TABLE[u * 8 + x] = Math.cos(((2 * x + 1) * u * Math.PI) / 16);
  }
}
const JPEG_Q_LUMA = [
  16, 11, 10, 16, 24, 40, 51, 61,
  12, 12, 14, 19, 26, 58, 60, 55,
  14, 13, 16, 24, 40, 57, 69, 56,
  14, 17, 22, 29, 51, 87, 80, 62,
  18, 22, 37, 56, 68, 109, 103, 77,
  24, 35, 55, 64, 81, 104, 113, 92,
  49, 64, 78, 87, 103, 121, 120, 101,
  72, 92, 95, 98, 112, 100, 103, 99,
];

function applyBlockDCTCompression(data, w, h, x0, y0, rw, rh, qScale = 0.55, chromaSubsample = false) {
  const bx0 = Math.max(0, (x0 >> 3) << 3);
  const by0 = Math.max(0, (y0 >> 3) << 3);
  const bx1 = Math.min(w - (w % 8), ((x0 + rw + 7) >> 3) << 3);
  const by1 = Math.min(h - (h % 8), ((y0 + rh + 7) >> 3) << 3);

  // Convert ROI to YCbCr
  const Y = new Float32Array(w * h);
  const Cb = new Float32Array(w * h);
  const Cr = new Float32Array(w * h);
  for (let y = by0; y < by1; y++) {
    for (let x = bx0; x < bx1; x++) {
      const i = y * w + x;
      const p = i * 4;
      const r = data[p];
      const g = data[p + 1];
      const b = data[p + 2];
      Y[i] = 0.299 * r + 0.587 * g + 0.114 * b - 128;
      Cb[i] = -0.168736 * r - 0.331264 * g + 0.5 * b;
      Cr[i] = 0.5 * r - 0.418688 * g - 0.081312 * b;
    }
  }

  // Optional 4:2:0 chroma subsampling for video simulation
  if (chromaSubsample) {
    for (let y = by0; y < by1; y += 2) {
      for (let x = bx0; x < bx1; x += 2) {
        const i00 = y * w + x;
        const i10 = i00 + 1;
        const i01 = i00 + w;
        const i11 = i01 + 1;
        const avgCb = (Cb[i00] + Cb[i10] + Cb[i01] + Cb[i11]) * 0.25;
        const avgCr = (Cr[i00] + Cr[i10] + Cr[i01] + Cr[i11]) * 0.25;
        Cb[i00] = Cb[i10] = Cb[i01] = Cb[i11] = avgCb;
        Cr[i00] = Cr[i10] = Cr[i01] = Cr[i11] = avgCr;
      }
    }
  }

  const block = new Float32Array(64);
  const coeff = new Float32Array(64);

  const quantChannel = (plane, scale) => {
    for (let by = by0; by < by1; by += 8) {
      for (let bx = bx0; bx < bx1; bx += 8) {
        for (let y = 0; y < 8; y++) {
          for (let x = 0; x < 8; x++) block[y * 8 + x] = plane[(by + y) * w + (bx + x)];
        }
        // Forward 2D DCT + Quantization
        for (let v = 0; v < 8; v++) {
          const cv = v === 0 ? 0.70710678 : 1;
          for (let u = 0; u < 8; u++) {
            const cu = u === 0 ? 0.70710678 : 1;
            let sum = 0;
            for (let y = 0; y < 8; y++) {
              const cy = COS_TABLE[v * 8 + y];
              for (let x = 0; x < 8; x++) {
                sum += block[y * 8 + x] * COS_TABLE[u * 8 + x] * cy;
              }
            }
            const q = Math.max(1, Math.round(JPEG_Q_LUMA[v * 8 + u] * scale));
            coeff[v * 8 + u] = Math.round((0.25 * cu * cv * sum) / q) * q;
          }
        }
        // Inverse 2D DCT
        for (let y = 0; y < 8; y++) {
          for (let x = 0; x < 8; x++) {
            let sum = 0;
            for (let v = 0; v < 8; v++) {
              const cv = v === 0 ? 0.70710678 : 1;
              const cy = COS_TABLE[v * 8 + y];
              for (let u = 0; u < 8; u++) {
                const cu = u === 0 ? 0.70710678 : 1;
                sum += cu * cv * coeff[v * 8 + u] * COS_TABLE[u * 8 + x] * cy;
              }
            }
            plane[(by + y) * w + (bx + x)] = 0.25 * sum;
          }
        }
      }
    }
  };

  quantChannel(Y, qScale);
  quantChannel(Cb, qScale * 1.35);
  quantChannel(Cr, qScale * 1.35);

  for (let y = by0; y < by1; y++) {
    for (let x = bx0; x < bx1; x++) {
      const i = y * w + x;
      const p = i * 4;
      const yv = Y[i] + 128;
      const cb = Cb[i];
      const cr = Cr[i];
      data[p] = clamp255(yv + 1.402 * cr);
      data[p + 1] = clamp255(yv - 0.344136 * cb - 0.714136 * cr);
      data[p + 2] = clamp255(yv + 1.772 * cb);
    }
  }
}

/**
 * Blend a known ground-truth sparkle watermark at exact (x, y, size, alpha, W).
 */
function blendKnownWatermark(data, w, h, x, y, size, trueAlpha, W = 255) {
  const geo = E.resolveGeometry(w, h, { preset: "96", scale: size / 96 });
  const mask = geo.mask;
  const peak = mask.peak || 127 / 255;
  const mult = trueAlpha / peak;
  const mw = mask.width;
  const mh = mask.height;

  for (let my = 0; my < mh; my++) {
    const iy = y + my;
    if (iy < 0 || iy >= h) continue;
    for (let mx = 0; mx < mw; mx++) {
      const ix = x + mx;
      if (ix < 0 || ix >= w) continue;
      const a = Math.min(0.96, mask.alphaMap[my * mw + mx] * mult);
      if (a < 0.002) continue;
      const p = (iy * w + ix) * 4;
      data[p] = clamp255(a * W + (1 - a) * data[p]);
      data[p + 1] = clamp255(a * W + (1 - a) * data[p + 1]);
      data[p + 2] = clamp255(a * W + (1 - a) * data[p + 2]);
    }
  }
  return { x, y, width: mw, height: mh, mask };
}

function measureROIError(restored, clean, w, h, x, y, size) {
  let sumAbs = 0;
  let sumSq = 0;
  let maxErr = 0;
  let cnt = 0;
  const x0 = Math.max(0, x);
  const y0 = Math.max(0, y);
  const x1 = Math.min(w, x + size);
  const y1 = Math.min(h, y + size);
  for (let row = y0; row < y1; row++) {
    for (let col = x0; col < x1; col++) {
      const p = (row * w + col) * 4;
      for (let c = 0; c < 3; c++) {
        const err = Math.abs(restored[p + c] - clean[p + c]);
        sumAbs += err;
        sumSq += err * err;
        if (err > maxErr) maxErr = err;
        cnt++;
      }
    }
  }
  const mae = cnt ? sumAbs / cnt : 0;
  const mse = cnt ? sumSq / cnt : 0;
  const psnr = mse > 0 ? 10 * Math.log10((255 * 255) / mse) : 99.9;
  return { mae, maxErr, psnr };
}

function countOutsideChangedBytes(restored, watermarked, w, h, regions) {
  const list = Array.isArray(regions) ? regions : [regions];
  const pad = 2;
  let changed = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let inside = false;
      for (let k = 0; k < list.length; k++) {
        const geo = list[k];
        if (
          x >= geo.x - pad &&
          x < geo.x + geo.width + pad &&
          y >= geo.y - pad &&
          y < geo.y + geo.height + pad
        ) {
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

// ---------------------------------------------------------------------------
// Main Benchmark Runner
// ---------------------------------------------------------------------------
async function run() {
  await E.preloadMasks();
  const baseMem = process.memoryUsage();
  let peakHeapMB = baseMem.heapUsed / 1048576;
  let peakRssMB = baseMem.rss / 1048576;

  const sampleMem = () => {
    const m = process.memoryUsage();
    const hMB = m.heapUsed / 1048576;
    const rMB = m.rss / 1048576;
    if (hMB > peakHeapMB) peakHeapMB = hMB;
    if (rMB > peakRssMB) peakRssMB = rMB;
  };

  // =========================================================================
  // 1. SYNTHETIC POSITIVE SUITE (Diverse Backgrounds, Opacities, Compression, 1080p/4K)
  // =========================================================================
  const positiveCases = [
    { name: "Dark canonical 48px @ 50%", w: 800, h: 600, bg: "dark", size: 48, mr: 32, mb: 32, alpha: 0.50 },
    { name: "Light sky canonical 48px @ 50%", w: 800, h: 600, bg: "light", size: 48, mr: 32, mb: 32, alpha: 0.50 },
    { name: "Low opacity 12% on dark", w: 800, h: 600, bg: "dark", size: 48, mr: 45, mb: 45, alpha: 0.12 },
    { name: "Medium opacity 25% wide margin", w: 800, h: 600, bg: "gradient", size: 40, mr: 120, mb: 95, alpha: 0.25 },
    { name: "High opacity 65% on gradient", w: 800, h: 600, bg: "gradient", size: 64, mr: 56, mb: 48, alpha: 0.65 },
    { name: "Small 28px sparkle on dark", w: 800, h: 600, bg: "dark", size: 28, mr: 40, mb: 36, alpha: 0.35 },
    { name: "Textured background 48px @ 35%", w: 800, h: 600, bg: "textured", size: 48, mr: 64, mb: 54, alpha: 0.35 },
    { name: "Natural foliage 48px @ 40%", w: 800, h: 600, bg: "foliage", size: 48, mr: 50, mb: 50, alpha: 0.40 },
    { name: "Buildings/mullions 48px @ 45%", w: 800, h: 600, bg: "buildings", size: 48, mr: 58, mb: 48, alpha: 0.45 },
    { name: "Neon glowing ring 44px @ 30%", w: 800, h: 600, bg: "neon", size: 44, mr: 75, mb: 46, alpha: 0.30 },
    { name: "High-freq diagonal stripes 48px @ 45%", w: 800, h: 600, bg: "highfreq", size: 48, mr: 48, mb: 48, alpha: 0.45 },
    { name: "JPEG Q75 compressed 48px @ 40%", w: 800, h: 600, bg: "gradient", size: 48, mr: 42, mb: 42, alpha: 0.40, compress: "jpeg" },
    { name: "Video H.264 4:2:0 sim 48px @ 30%", w: 800, h: 600, bg: "textured", size: 48, mr: 60, mb: 50, alpha: 0.30, compress: "video" },
    { name: "1080p canonical 96px @ 50%", w: 1920, h: 1080, bg: "gradient", size: 96, mr: 64, mb: 64, alpha: 0.50 },
    { name: "1080p wide margin 64px @ 28%", w: 1920, h: 1080, bg: "neon", size: 64, mr: 190, mb: 140, alpha: 0.28 },
    { name: "4K UHD canonical 96px @ 50%", w: 3840, h: 2160, bg: "textured", size: 96, mr: 64, mb: 64, alpha: 0.50 },
    { name: "4K UHD wide margin 96px @ 32%", w: 3840, h: 2160, bg: "gradient", size: 96, mr: 240, mb: 180, alpha: 0.32 },
  ];

  let tp = 0;
  let fn = 0;
  const alphaErrors = [];
  const pixelMaes = [];
  const pixelPsnrs = [];
  const times = [];
  const posDetails = [];

  for (let idx = 0; idx < positiveCases.length; idx++) {
    const tc = positiveCases[idx];
    const clean = generateBackground(tc.bg, tc.w, tc.h, 100 + idx);
    const wmBuf = new Uint8ClampedArray(clean);
    const trueX = tc.w - tc.mr - tc.size;
    const trueY = tc.h - tc.mb - tc.size;
    blendKnownWatermark(wmBuf, tc.w, tc.h, trueX, trueY, tc.size, tc.alpha, 255);

    if (tc.compress === "jpeg") {
      applyBlockDCTCompression(wmBuf, tc.w, tc.h, trueX - 24, trueY - 24, tc.size + 48, tc.size + 48, 0.55, false);
    } else if (tc.compress === "video") {
      applyBlockDCTCompression(wmBuf, tc.w, tc.h, trueX - 24, trueY - 24, tc.size + 48, tc.size + 48, 0.72, true);
    }

    const wmSnapshot = new Uint8ClampedArray(wmBuf);
    const canvas = makeCanvas(tc.w, tc.h, wmBuf);
    const t0 = performance.now();
    const res = E.removeWatermarkFromContext(canvas.getContext(), tc.w, tc.h, { preset: "auto" });
    const dt = performance.now() - t0;
    times.push(dt);
    sampleMem();

    const posErr = res.detected ? Math.hypot(res.x - trueX, res.y - trueY) : 999;
    const sizeErr = res.detected ? Math.abs(res.width - tc.size) : 999;
    const hitCorrect = Boolean(res.restored && posErr <= 5 && sizeErr <= 5);

    if (hitCorrect) {
      tp++;
      const aErr = Math.abs(res.detectedAlpha - tc.alpha);
      alphaErrors.push(aErr);
      const pxErr = measureROIError(canvas._data, clean, tc.w, tc.h, trueX, trueY, tc.size);
      const outsideDiff = countOutsideChangedBytes(canvas._data, wmSnapshot, tc.w, tc.h, res.regions || [res]);
      pixelMaes.push(pxErr.mae);
      pixelPsnrs.push(pxErr.psnr);
      posDetails.push({
        name: tc.name,
        ok: true,
        status: res.status,
        src: res.alphaSource,
        conf: +res.confidence.toFixed(2),
        alphaErr: +(aErr * 100).toFixed(2),
        mae: +pxErr.mae.toFixed(2),
        psnr: +pxErr.psnr.toFixed(1),
        outsidePx: outsideDiff,
        ms: +dt.toFixed(1),
      });
    } else {
      fn++;
      posDetails.push({
        name: tc.name,
        ok: false,
        status: res.status,
        src: res.alphaSource,
        conf: +(res.confidence || 0).toFixed(2),
        posErr: +posErr.toFixed(1),
        sizeErr,
        ms: +dt.toFixed(1),
      });
    }
  }

  // =========================================================================
  // 1B. SECTION 11: FULL-FRAME POSITION-INDEPENDENT MATRIX
  //     (All 4 corners, all 4 edge centers, exact center, random positions, scales)
  // =========================================================================
  const positionCases = [
    { name: "Pos: Top-Left corner", w: 800, h: 600, bg: "gradient", x: 24, y: 24, size: 48, alpha: 0.42 },
    { name: "Pos: Top-Center edge", w: 800, h: 600, bg: "textured", x: 376, y: 20, size: 48, alpha: 0.38 },
    { name: "Pos: Top-Right corner", w: 800, h: 600, bg: "dark", x: 724, y: 28, size: 48, alpha: 0.45 },
    { name: "Pos: Middle-Left edge", w: 800, h: 600, bg: "foliage", x: 22, y: 276, size: 48, alpha: 0.40 },
    { name: "Pos: Exact Center", w: 800, h: 600, bg: "buildings", x: 376, y: 276, size: 48, alpha: 0.44 },
    { name: "Pos: Middle-Right edge", w: 800, h: 600, bg: "neon", x: 726, y: 276, size: 48, alpha: 0.35 },
    { name: "Pos: Bottom-Left corner", w: 800, h: 600, bg: "light", x: 30, y: 522, size: 48, alpha: 0.48 },
    { name: "Pos: Bottom-Center edge", w: 800, h: 600, bg: "gradient", x: 376, y: 524, size: 48, alpha: 0.36 },
    { name: "Pos: Bottom-Right corner", w: 800, h: 600, bg: "dark", x: 720, y: 520, size: 48, alpha: 0.42 },
    { name: "Pos: Random interior #1 (213,147)", w: 800, h: 600, bg: "textured", x: 213, y: 147, size: 44, alpha: 0.34 },
    { name: "Pos: Random interior #2 (541,389)", w: 800, h: 600, bg: "gradient", x: 541, y: 389, size: 52, alpha: 0.40 },
    { name: "Pos: Random interior #3 (168,412)", w: 800, h: 600, bg: "foliage", x: 168, y: 412, size: 38, alpha: 0.42 },
    { name: "Scale: Small 28px at Top-Left", w: 800, h: 600, bg: "dark", x: 38, y: 42, size: 28, alpha: 0.38 },
    { name: "Scale: Large 80px at Exact Center", w: 800, h: 600, bg: "gradient", x: 360, y: 260, size: 80, alpha: 0.46 },
    { name: "Scale: 1080p Top-Left 48px @ 35%", w: 1920, h: 1080, bg: "dark", x: 48, y: 44, size: 48, alpha: 0.35 },
    { name: "Scale: 4K Exact Center 96px @ 42%", w: 3840, h: 2160, bg: "gradient", x: 1872, y: 1032, size: 96, alpha: 0.42 },
    { name: "Scale: 4K Top-Right 64px @ 36%", w: 3840, h: 2160, bg: "dark", x: 3680, y: 80, size: 64, alpha: 0.36 },
  ];

  let posTp = 0;
  let posFn = 0;
  const positionDetails = [];

  for (let idx = 0; idx < positionCases.length; idx++) {
    const tc = positionCases[idx];
    const clean = generateBackground(tc.bg, tc.w, tc.h, 900 + idx);
    const wmBuf = new Uint8ClampedArray(clean);
    blendKnownWatermark(wmBuf, tc.w, tc.h, tc.x, tc.y, tc.size, tc.alpha, 255);

    const wmSnapshot = new Uint8ClampedArray(wmBuf);
    const canvas = makeCanvas(tc.w, tc.h, wmBuf);
    const t0 = performance.now();
    const res = E.removeWatermarkFromContext(canvas.getContext(), tc.w, tc.h, { preset: "auto" });
    const dt = performance.now() - t0;
    times.push(dt);
    sampleMem();

    const posErr = res.detected ? Math.hypot(res.x - tc.x, res.y - tc.y) : 999;
    const sizeErr = res.detected ? Math.abs(res.width - tc.size) : 999;
    const hitCorrect = Boolean(res.restored && posErr <= 5 && sizeErr <= 5);

    if (hitCorrect) {
      tp++;
      posTp++;
      const aErr = Math.abs(res.detectedAlpha - tc.alpha);
      alphaErrors.push(aErr);
      const pxErr = measureROIError(canvas._data, clean, tc.w, tc.h, tc.x, tc.y, tc.size);
      const outsideDiff = countOutsideChangedBytes(canvas._data, wmSnapshot, tc.w, tc.h, res.regions || [res]);
      pixelMaes.push(pxErr.mae);
      pixelPsnrs.push(pxErr.psnr);
      positionDetails.push({
        name: tc.name,
        ok: true,
        detectedPos: `${res.x},${res.y}`,
        posErr: +posErr.toFixed(1),
        alphaErr: +(aErr * 100).toFixed(2),
        mae: +pxErr.mae.toFixed(2),
        psnr: +pxErr.psnr.toFixed(1),
        outsidePx: outsideDiff,
        ms: +dt.toFixed(1),
      });
    } else {
      fn++;
      posFn++;
      positionDetails.push({
        name: tc.name,
        ok: false,
        status: res.status,
        detectedPos: res.detected ? `${res.x},${res.y}` : "none",
        posErr: +posErr.toFixed(1),
        sizeErr,
        ms: +dt.toFixed(1),
      });
    }
  }

  // =========================================================================
  // 1C. SECTION 11: MULTI-WATERMARK IMAGES (Independent detection, alpha & restore)
  // =========================================================================
  const multiCases = [
    {
      name: "Multi: 2 watermarks (TL 36px@26% + BR 56px@52%)",
      w: 960,
      h: 640,
      bg: "gradient",
      targets: [
        { x: 42, y: 38, size: 36, alpha: 0.26 },
        { x: 848, y: 536, size: 56, alpha: 0.52 },
      ],
    },
    {
      name: "Multi: 3 watermarks (TL + Center + BR)",
      w: 960,
      h: 640,
      bg: "dark",
      targets: [
        { x: 36, y: 36, size: 44, alpha: 0.35 },
        { x: 456, y: 296, size: 48, alpha: 0.48 },
        { x: 876, y: 560, size: 40, alpha: 0.30 },
      ],
    },
  ];

  const multiDetails = [];
  for (let idx = 0; idx < multiCases.length; idx++) {
    const mc = multiCases[idx];
    const clean = generateBackground(mc.bg, mc.w, mc.h, 1200 + idx);
    const wmBuf = new Uint8ClampedArray(clean);
    for (const t of mc.targets) {
      blendKnownWatermark(wmBuf, mc.w, mc.h, t.x, t.y, t.size, t.alpha, 255);
    }
    const wmSnapshot = new Uint8ClampedArray(wmBuf);
    const canvas = makeCanvas(mc.w, mc.h, wmBuf);
    const t0 = performance.now();
    const res = E.removeWatermarkFromContext(canvas.getContext(), mc.w, mc.h, { preset: "auto" });
    const dt = performance.now() - t0;
    sampleMem();

    const regions = Array.isArray(res.regions) ? res.regions : [];
    let matchedCount = 0;
    const perTarget = [];
    for (const t of mc.targets) {
      const match = regions.find(
        (r) => Math.hypot(r.x - t.x, r.y - t.y) <= 5 && Math.abs(r.width - t.size) <= 5
      );
      if (match) {
        matchedCount++;
        const aErr = Math.abs(match.detectedAlpha - t.alpha);
        const pxErr = measureROIError(canvas._data, clean, mc.w, mc.h, t.x, t.y, t.size);
        perTarget.push({
          ok: true,
          alphaErr: +(aErr * 100).toFixed(2),
          mae: +pxErr.mae.toFixed(2),
          psnr: +pxErr.psnr.toFixed(1),
        });
      } else {
        perTarget.push({ ok: false, expected: `${t.x},${t.y} (${t.size}px)` });
      }
    }
    const outsideDiff = countOutsideChangedBytes(canvas._data, wmSnapshot, mc.w, mc.h, regions);
    const allMatched = matchedCount === mc.targets.length && regions.length === mc.targets.length && outsideDiff === 0;
    if (allMatched) tp++;
    else fn++;

    multiDetails.push({
      name: mc.name,
      ok: allMatched,
      found: `${matchedCount}/${mc.targets.length}`,
      returnedRegions: regions.length,
      outsidePx: outsideDiff,
      ms: +dt.toFixed(1),
      perTarget,
    });
  }

  // =========================================================================
  // 2. SYNTHETIC NEGATIVE / FALSE-POSITIVE SUITE (NO WATERMARK PRESENT, FULL-FRAME)
  // =========================================================================
  const negativeCases = [
    { name: "Clean dark background", bg: "dark" },
    { name: "Clean light sky background", bg: "light" },
    { name: "Clean smooth gradient", bg: "gradient" },
    { name: "Clean textured noise", bg: "textured" },
    { name: "Clean natural foliage", bg: "foliage" },
    { name: "Clean buildings & mullions", bg: "buildings" },
    { name: "Clean neon lighting", bg: "neon" },
    { name: "Clean high-freq geometric lines", bg: "highfreq" },
    { name: "Decoy: Natural white lens flare starburst", bg: "dark", decoy: "lens_flare" },
    { name: "Decoy: Colored cyan 4-point star icon", bg: "dark", decoy: "colored_star" },
    { name: "Decoy: Dark star silhouette cutout", bg: "light", decoy: "dark_star" },
    { name: "Decoy: Asymmetric diamond corner glint", bg: "textured", decoy: "diamond_reflection" },
  ];

  let fp = 0;
  let tn = 0;
  const negDetails = [];

  for (let idx = 0; idx < negativeCases.length; idx++) {
    const tc = negativeCases[idx];
    const clean = generateBackground(tc.bg, 800, 600, 500 + idx);
    if (tc.decoy) paintDecoyPattern(clean, 800, 600, tc.decoy);
    const snap = new Uint8ClampedArray(clean);
    const canvas = makeCanvas(800, 600, clean);
    const t0 = performance.now();
    const res = E.removeWatermarkFromContext(canvas.getContext(), 800, 600, { preset: "auto" });
    const dt = performance.now() - t0;
    sampleMem();

    let changedPx = 0;
    for (let i = 0; i < snap.length; i += 4) {
      if (snap[i] !== canvas._data[i] || snap[i + 1] !== canvas._data[i + 1] || snap[i + 2] !== canvas._data[i + 2]) {
        changedPx++;
      }
    }

    if (res.restored || changedPx > 0) {
      fp++;
      negDetails.push({
        name: tc.name,
        ok: false,
        status: res.status,
        pos: `${res.x},${res.y}`,
        conf: +(res.confidence || 0).toFixed(2),
        changedPx,
        ms: +dt.toFixed(1),
      });
    } else {
      tn++;
      negDetails.push({
        name: tc.name,
        ok: true,
        status: res.status,
        changedPx: 0,
        ms: +dt.toFixed(1),
      });
    }
  }

  // =========================================================================
  // 3. REAL USER SCREENSHOT REGRESSION SUITE
  // =========================================================================
  const realResults = [];
  const realTests = [
    { name: "Real: TechOwl (glowing cyan ring)", path: "public/assets/aistudio/image_a09ae98d.png" },
    { name: "Real: PuppetFables (wide margin)", path: "public/assets/aistudio/Screenshot_2026_1206_214154_fdabf5b3.png", crop: [28, 725, 980, 980] },
    { name: "Real: Stay Owlert (9:16 video)", path: "public/assets/aistudio/Screenshot_2026_1206_220230_66743cf5.png", crop: [210, 95, 651, 1227] },
  ];

  for (const rt of realTests) {
    if (!fs.existsSync(rt.path)) continue;
    let png = readPNG(rt.path);
    if (rt.crop) png = cropPNG(png, ...rt.crop);
    const canvas = makeCanvas(png.width, png.height, png.data);
    const t0 = performance.now();
    const res = E.removeWatermarkFromContext(canvas.getContext(), png.width, png.height, { preset: "auto" });
    const dt = performance.now() - t0;
    realResults.push({
      name: rt.name,
      restored: res.restored,
      regions: (res.regions || []).length,
      status: res.status,
      src: res.alphaSource,
      conf: +(res.confidence || 0).toFixed(2),
      pos: `${res.x},${res.y}`,
      size: res.width,
      alpha: `${(res.detectedAlpha * 100).toFixed(1)}%`,
      ms: +dt.toFixed(1),
    });
  }

  // =========================================================================
  // 4. SECTION 11 VIDEO SUITE: FULL-FRAME ACQUISITION, MOVING WATERMARK,
  //    TELEPORT WITHOUT SCENE CUT, PERIODIC VERIFICATION, DISAPPEAR/REAPPEAR
  // =========================================================================
  const vW = 1280;
  const vH = 720;
  const tracker = V.createVideoTracker({ periodicFullScanInterval: 8, trackSearchRadius: 10 });
  const baseDark = generateBackground("dark", vW, vH, 701);
  const baseLight = generateBackground("light", vW, vH, 702);
  const baseClean = generateBackground("buildings", vW, vH, 703);

  const lockedTimes = [];
  let movingTrackedOk = 0;
  const movingTotal = 8;

  // 4A. Initial acquisition at Top-Left + moving watermark drifting (+6px X, +4px Y per frame)
  for (let f = 0; f < movingTotal; f++) {
    const frameBuf = new Uint8ClampedArray(baseDark);
    const wx = 44 + f * 6;
    const wy = 40 + f * 4;
    blendKnownWatermark(frameBuf, vW, vH, wx, wy, 48, 0.38, 255);
    const c = makeCanvas(vW, vH, frameBuf);
    const t0 = performance.now();
    const res = tracker.processFrame(c.getContext(), vW, vH, { preset: "auto" }, false);
    const dt = performance.now() - t0;
    if (f > 0 && !res.fullFrameScan) lockedTimes.push(dt);
    if (res.restored && Math.hypot(res.x - wx, res.y - wy) <= 4) {
      movingTrackedOk++;
    }
  }

  // 4B. Sudden jump to Exact Center WITHOUT a scene cut (same background, watermark jumped 500px!)
  const jumpBuf = new Uint8ClampedArray(baseDark);
  const jumpX = 616;
  const jumpY = 336;
  blendKnownWatermark(jumpBuf, vW, vH, jumpX, jumpY, 48, 0.38, 255);
  const resJump = tracker.processFrame(makeCanvas(vW, vH, jumpBuf).getContext(), vW, vH, { preset: "auto" }, false);
  const teleportRecovered = Boolean(
    !resJump.sceneCut && resJump.fullFrameScan && resJump.restored && Math.hypot(resJump.x - jumpX, resJump.y - jumpY) <= 4
  );

  // 4C. Periodic full-frame verification catches a newly added 2nd watermark at Bottom-Right!
  let periodicCaughtSecond = false;
  for (let f = 0; f < 9; f++) {
    const dualBuf = new Uint8ClampedArray(baseDark);
    blendKnownWatermark(dualBuf, vW, vH, jumpX, jumpY, 48, 0.38, 255);
    blendKnownWatermark(dualBuf, vW, vH, vW - 96, vH - 92, 44, 0.42, 255);
    const resDual = tracker.processFrame(makeCanvas(vW, vH, dualBuf).getContext(), vW, vH, { preset: "auto" }, false);
    if (resDual.fullFrameScan && Array.isArray(resDual.regions) && resDual.regions.length === 2) {
      periodicCaughtSecond = true;
      break;
    }
  }

  // 4D. Scene cut to 10 Clean frames (disappears -> 0 frames damaged, backoff engages)
  const cleanTimes = [];
  let sceneCutToClean = false;
  let cleanFramesDamaged = 0;
  for (let f = 0; f < 10; f++) {
    const cC = makeCanvas(vW, vH, baseClean);
    const t0 = performance.now();
    const resC = tracker.processFrame(cC.getContext(), vW, vH, { preset: "auto" }, false);
    cleanTimes.push(performance.now() - t0);
    if (f === 0 && resC.sceneCut) sceneCutToClean = true;
    if (resC.restored) cleanFramesDamaged++;
  }

  // 4E. Scene cut to Scene B with watermark reappearing at Top-Right (new position + new scale!)
  const reappearBuf = new Uint8ClampedArray(baseLight);
  const reX = vW - 112;
  const reY = 44;
  blendKnownWatermark(reappearBuf, vW, vH, reX, reY, 52, 0.40, 255);
  const resReappear = tracker.processFrame(makeCanvas(vW, vH, reappearBuf).getContext(), vW, vH, { preset: "auto" }, false);
  const reappearDetected = Boolean(
    resReappear.sceneCut && resReappear.restored && Math.hypot(resReappear.x - reX, resReappear.y - reY) <= 4
  );

  tracker.release();

  // =========================================================================
  // 5. CUSTOM MASK CACHE INVALIDATION TEST
  // =========================================================================
  const makeCustomPngObj = (val) => {
    const d = new Uint8ClampedArray(64 * 64 * 4);
    for (let i = 0; i < 64 * 64; i++) {
      d[i * 4] = val;
      d[i * 4 + 1] = val;
      d[i * 4 + 2] = val;
      d[i * 4 + 3] = 255;
    }
    return { name: `mask_${val}.png`, width: 64, height: 64, data: d };
  };
  await E.loadCustomMaskFile(makeCustomPngObj(120));
  const v1 = E.getCustomMaskVersion();
  await E.loadCustomMaskFile(makeCustomPngObj(200));
  const v2 = E.getCustomMaskVersion();
  const customCacheInvalidated = v2 === v1 + 1;

  E.releaseBuffers();
  sampleMem();

  // =========================================================================
  // SUMMARY REPORT
  // =========================================================================
  const precision = tp + fp > 0 ? tp / (tp + fp) : 1;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 1;
  const fpr = fp + tn > 0 ? fp / (fp + tn) : 0;
  const mean = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
  const sortedTimes = [...times].sort((a, b) => a - b);
  const p95Time = sortedTimes[Math.min(sortedTimes.length - 1, Math.floor(sortedTimes.length * 0.95))] || 0;

  console.log("\n================ CLEARWATERMARK BENCHMARK SUMMARY ================");
  console.log(`Detection Precision : ${(precision * 100).toFixed(1)}% (${tp} TP, ${fp} FP)`);
  console.log(`Detection Recall    : ${(recall * 100).toFixed(1)}% (${tp}/${tp + fn}) [Positions: ${posTp}/${posTp + posFn}]`);
  console.log(`False-Positive Rate : ${(fpr * 100).toFixed(1)}% (${fp}/${fp + tn})`);
  console.log(`Alpha Est. Error    : MAE ${(mean(alphaErrors) * 100).toFixed(2)}% | Max ${(Math.max(0, ...alphaErrors) * 100).toFixed(2)}%`);
  console.log(`Pixel Recon. Error  : MAE ${mean(pixelMaes).toFixed(2)}/255 | Mean PSNR ${mean(pixelPsnrs).toFixed(1)} dB`);
  console.log(`Processing Time     : Mean ${mean(times).toFixed(1)} ms | P95 ${p95Time.toFixed(1)} ms`);
  console.log(`Video Tracked Frame : Mean ${mean(lockedTimes).toFixed(2)} ms (720p moving track) | Clean backoff avg ${mean(cleanTimes).toFixed(2)} ms`);
  console.log(`Video Full-Frame    : Moving=${movingTrackedOk}/${movingTotal} | JumpNoCut=${teleportRecovered} | Periodic2nd=${periodicCaughtSecond} | Cut->Clean=${sceneCutToClean} (damaged=${cleanFramesDamaged}) | ReappearTR=${reappearDetected}`);
  console.log(`Custom Mask Cache   : Version incremented=${customCacheInvalidated} (v${v1} -> v${v2})`);
  console.log(`Peak Memory (Node)  : Heap ${peakHeapMB.toFixed(1)} MB | RSS ${peakRssMB.toFixed(1)} MB`);

  console.log("\n--- 1. Positive Cases (Backgrounds, Compression, 1080p & 4K) ---");
  for (const r of posDetails) console.log(JSON.stringify(r));
  console.log("\n--- 1B. Full-Frame Position & Scale Matrix (Section 11) ---");
  for (const r of positionDetails) console.log(JSON.stringify(r));
  console.log("\n--- 1C. Multi-Watermark Images (Section 11) ---");
  for (const r of multiDetails) console.log(JSON.stringify(r));
  console.log("\n--- 2. Negative / False-Positive Cases (Full-Frame Scan) ---");
  for (const r of negDetails) console.log(JSON.stringify(r));
  console.log("\n--- 3. Real Screenshot Regressions (Full-Frame Scan) ---");
  for (const r of realResults) console.log(JSON.stringify(r));
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
