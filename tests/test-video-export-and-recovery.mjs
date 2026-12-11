/**
 * ClearWatermark — Video Export, Strict MP4/WebM Container, Validation & Recovery Test Suite
 *
 * Verifies:
 *  1. Real Mediabunny Fast-Start MP4 (AVC+AAC) & WebM (VP9+Opus) muxing + round-trip demuxing
 *     (container magic bytes, moov-before-mdat Fast-Start, exact dimensions, 0 dropped frames,
 *      monotonic VFR timestamps, duration accuracy, audio track sync)
 *  2. Strict format selection (pickSupportedMimeType & exportCleanVideo NEVER silently fall back MP4 -> WebM)
 *  3. Capability probing (WebCodecs MP4/WebM, MediaRecorder fallback, unsupported MP4 reporting)
 *  4. Mandatory post-export validation (validateExportedVideoBlob rejects 0-byte, mismatched MIME,
 *     WebM bytes disguised as .mp4, MP4 bytes disguised as .webm, corrupt headers; verifies temp <video>
 *     decode + near-end seek + guaranteed 0 leaked Object URLs)
 *  5. Preview worker timeout watchdog & automatic terminate-and-respawn recovery (never wedges inFlight)
 *  6. Distinct export stages (never emits 100% before validation), mid-export cancellation, stall timeout,
 *     and repeated consecutive exports with zero leaked workers or Object URLs
 */
import fs from "fs";
import path from "path";
import vm from "vm";
import { fileURLToPath } from "url";
import * as MB from "../js/vendor/mediabunny.min.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(predicate, timeoutMs = 4000, pollMs = 5) {
  const t0 = performance.now();
  while (performance.now() - t0 < timeoutMs) {
    if (predicate()) return true;
    await sleep(pollMs);
  }
  return predicate();
}

// ---------------------------------------------------------------------------
// Load WatermarkEngine + VideoEngine into an isolated sandbox with tracked URLs & DOM
// ---------------------------------------------------------------------------
function createEngineHarness(overrides = {}) {
  const liveUrls = new Map();
  let nextUrlId = 1;
  let totalCreatedUrls = 0;
  let totalRevokedUrls = 0;
  const createdVideos = [];

  const mockURL = {
    createObjectURL(blob) {
      const url = `blob:test/${nextUrlId++}`;
      liveUrls.set(url, blob);
      totalCreatedUrls++;
      return url;
    },
    revokeObjectURL(url) {
      if (liveUrls.has(url)) {
        liveUrls.delete(url);
        totalRevokedUrls++;
      }
    },
  };

  const createMockCanvas = (w = 1, h = 1) => ({
    width: w,
    height: h,
    getContext() {
      return {
        imageSmoothingEnabled: true,
        drawImage() {},
        getImageData: (_x, _y, sw, sh) => ({ data: new Uint8ClampedArray(sw * sh * 4), width: sw, height: sh }),
        putImageData() {},
      };
    },
  });

  const createMockVideo = () => {
    const vid = {
      src: "",
      muted: false,
      playsInline: false,
      preload: "",
      readyState: 0,
      videoWidth: overrides.mockVideoWidth ?? 1280,
      videoHeight: overrides.mockVideoHeight ?? 720,
      duration: overrides.mockVideoDuration ?? 2.0,
      _currentTime: 0,
      audioTracks: overrides.mockHasAudio === false ? [] : [{ id: "1" }],
      onloadedmetadata: null,
      onloadeddata: null,
      onseeked: null,
      onerror: null,
      pause() {},
      removeAttribute(attr) {
        if (attr === "src") this.src = "";
      },
      load() {
        if (!this.src) return;
        if (overrides.failVideoLoad) {
          setTimeout(() => this.onerror && this.onerror(new Error("Corrupt video")), 5);
          return;
        }
        setTimeout(() => {
          this.readyState = 4;
          if (typeof this.onloadedmetadata === "function") this.onloadedmetadata();
          if (typeof this.onloadeddata === "function") this.onloadeddata();
        }, 5);
      },
      get currentTime() {
        return this._currentTime;
      },
      set currentTime(v) {
        this._currentTime = v;
        setTimeout(() => {
          if (typeof this.onseeked === "function") this.onseeked();
        }, 5);
      },
    };
    createdVideos.push(vid);
    return vid;
  };

  const sandboxWindow = {};
  const sandbox = {
    window: sandboxWindow,
    document: {
      createElement(tag) {
        if (tag === "canvas") return createMockCanvas(1, 1);
        if (tag === "video") return createMockVideo();
        throw new Error(`Unsupported element tag: ${tag}`);
      },
    },
    URL: mockURL,
    Blob,
    MediaRecorder: overrides.MediaRecorder,
    navigator: { hardwareConcurrency: 4 },
    console,
    Math,
    Float32Array,
    Uint8Array,
    Uint8ClampedArray,
    Int32Array,
    Uint32Array,
    ArrayBuffer,
    Map,
    Set,
    Promise,
    Error,
    performance,
    setTimeout,
    clearTimeout,
  };

  const ctx = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, "js/watermark-engine.js"), "utf8"), ctx, {
    filename: "watermark-engine.js",
  });
  vm.runInContext(fs.readFileSync(path.join(ROOT, "js/video-engine.js"), "utf8"), ctx, {
    filename: "video-engine.js",
  });

  return {
    WEngine: sandboxWindow.WatermarkEngine,
    VEngine: sandboxWindow.VideoEngine,
    getUrlAudit: () => ({
      totalCreatedUrls,
      totalRevokedUrls,
      leakedUrls: liveUrls.size,
      clearedVideos: createdVideos.every((v) => v.src === ""),
    }),
  };
}

// ---------------------------------------------------------------------------
// Real Mediabunny Container Builder (Genuine Fast-Start MP4 & WebM)
// ---------------------------------------------------------------------------
async function buildRealContainerBuffer(format, { width = 1280, height = 720, frameCount = 60, fps = 30, withAudio = true } = {}) {
  const target = new MB.BufferTarget();
  const outputFormat =
    format === "mp4"
      ? new MB.Mp4OutputFormat({ fastStart: "in-memory" })
      : new MB.WebMOutputFormat();

  const output = new MB.Output({ format: outputFormat, target });
  const videoCodec = format === "mp4" ? "avc" : "vp9";
  const audioCodec = format === "mp4" ? "aac" : "opus";

  const videoSource = new MB.EncodedVideoPacketSource(videoCodec);
  output.addVideoTrack(videoSource, { frameRate: fps });

  let audioSource = null;
  if (withAudio) {
    audioSource = new MB.EncodedAudioPacketSource(audioCodec);
    output.addAudioTrack(audioSource);
  }

  await output.start();

  // Minimal valid-length avcC / VP9 codec description + encoded packets with slight VFR jitter
  const avcDescription = new Uint8Array([
    0x01, 0x42, 0xe0, 0x1e, 0xff, 0xe1, 0x00, 0x08,
    0x67, 0x42, 0xe0, 0x1e, 0x9a, 0x74, 0x05, 0x01,
    0x01, 0x00, 0x04, 0x68, 0xce, 0x3c, 0x80,
  ]);
  const aacDescription = new Uint8Array([0x11, 0x90]); // AAC-LC 48kHz stereo

  const baseStep = 1 / fps;
  let ts = 0;
  for (let i = 0; i < frameCount; i++) {
    // Slight deterministic VFR variance (+/- 1.5ms) to verify exact timestamp preservation
    const dur = i % 3 === 0 ? baseStep + 0.0015 : i % 3 === 1 ? baseStep - 0.0015 : baseStep;
    const payload = new Uint8Array(64);
    payload[0] = 0x00;
    payload[1] = 0x00;
    payload[2] = 0x00;
    payload[3] = 0x3c;
    payload[4] = i % 15 === 0 ? 0x65 : 0x41;
    payload[5] = i & 0xff;
    const packet = new MB.EncodedPacket(payload, i % 15 === 0 ? "key" : "delta", ts, dur);
    if (i === 0) {
      await videoSource.add(packet, {
        decoderConfig: {
          codec: format === "mp4" ? "avc1.42e01e" : "vp09.00.10.08",
          codedWidth: width,
          codedHeight: height,
          ...(format === "mp4" ? { description: avcDescription } : {}),
        },
      });
    } else {
      await videoSource.add(packet);
    }
    ts += dur;
  }

  if (audioSource) {
    const audioDur = 1024 / 48000;
    const audioPackets = Math.ceil(ts / audioDur);
    for (let a = 0; a < audioPackets; a++) {
      const audioPayload = new Uint8Array(32);
      audioPayload[0] = 0x21;
      audioPayload[1] = a & 0xff;
      const packet = new MB.EncodedPacket(audioPayload, "key", a * audioDur, audioDur);
      if (a === 0) {
        await audioSource.add(packet, {
          decoderConfig: {
            codec: format === "mp4" ? "mp4a.40.2" : "opus",
            sampleRate: 48000,
            numberOfChannels: 2,
            ...(format === "mp4" ? { description: aacDescription } : {}),
          },
        });
      } else {
        await audioSource.add(packet);
      }
    }
  }

  await output.finalize();
  return {
    buffer: target.buffer,
    expectedDuration: ts,
    expectedFrames: frameCount,
    width,
    height,
    mimeType: outputFormat.mimeType,
  };
}

function findAsciiOffset(u8, needle) {
  for (let i = 0; i <= u8.length - needle.length; i++) {
    let ok = true;
    for (let j = 0; j < needle.length; j++) {
      if (u8[i + j] !== needle.charCodeAt(j)) {
        ok = false;
        break;
      }
    }
    if (ok) return i;
  }
  return -1;
}

// ---------------------------------------------------------------------------
// Test 1: Real Mediabunny Fast-Start MP4 & WebM Round-Trip Container Integrity
// ---------------------------------------------------------------------------
async function testRealMediabunnyContainers() {
  const { VEngine } = createEngineHarness();
  const mp4 = await buildRealContainerBuffer("mp4", { width: 1280, height: 720, frameCount: 60, fps: 30, withAudio: true });
  const webm = await buildRealContainerBuffer("webm", { width: 1920, height: 1080, frameCount: 45, fps: 30, withAudio: true });

  const mp4Magic = VEngine.inspectContainerBytes(mp4.buffer);
  const webmMagic = VEngine.inspectContainerBytes(webm.buffer);

  // Check MP4 Fast-Start (moov atom before mdat atom)
  const mp4Bytes = new Uint8Array(mp4.buffer);
  const moovOffset = findAsciiOffset(mp4Bytes, "moov");
  const mdatOffset = findAsciiOffset(mp4Bytes, "mdat");
  const fastStartOk = moovOffset > 0 && mdatOffset > moovOffset;

  // Demux round-trip for both MP4 and WebM
  async function inspectDemux(buf) {
    const input = new MB.Input({
      source: new MB.BufferSource(buf),
      formats: MB.ALL_FORMATS,
    });
    try {
      const vTrack = await input.getPrimaryVideoTrack();
      const aTrack = await input.getPrimaryAudioTrack();
      const duration = await input.computeDuration();
      const sink = new MB.EncodedPacketSink(vTrack);
      let count = 0;
      let monotonic = true;
      let prevTs = -1;
      for await (const pkt of sink.packets()) {
        if (pkt.timestamp < prevTs - 1e-6) monotonic = false;
        prevTs = pkt.timestamp;
        count++;
      }
      const aDur = aTrack ? await aTrack.computeDuration() : 0;
      const vDur = await vTrack.computeDuration();
      return {
        width: vTrack.displayWidth,
        height: vTrack.displayHeight,
        videoCodec: vTrack.codec,
        audioCodec: aTrack ? aTrack.codec : null,
        frameCount: count,
        monotonic,
        duration,
        avSyncDriftSec: Math.abs(vDur - aDur),
      };
    } finally {
      input.dispose();
    }
  }

  const mp4Demux = await inspectDemux(mp4.buffer);
  const webmDemux = await inspectDemux(webm.buffer);

  const pass =
    mp4Magic.validMp4 &&
    !mp4Magic.validWebm &&
    fastStartOk &&
    mp4Demux.width === 1280 &&
    mp4Demux.height === 720 &&
    mp4Demux.videoCodec === "avc" &&
    mp4Demux.audioCodec === "aac" &&
    mp4Demux.frameCount === 60 &&
    mp4Demux.monotonic &&
    Math.abs(mp4Demux.duration - mp4.expectedDuration) < 0.06 &&
    mp4Demux.avSyncDriftSec < 0.05 &&
    webmMagic.validWebm &&
    !webmMagic.validMp4 &&
    webmDemux.width === 1920 &&
    webmDemux.height === 1080 &&
    webmDemux.videoCodec === "vp9" &&
    webmDemux.audioCodec === "opus" &&
    webmDemux.frameCount === 45 &&
    webmDemux.monotonic &&
    Math.abs(webmDemux.duration - webm.expectedDuration) < 0.06 &&
    webmDemux.avSyncDriftSec < 0.05;

  return {
    test: "realMediabunnyContainers",
    pass,
    mp4: {
      bytes: mp4.buffer.byteLength,
      magic: mp4Magic.container,
      fastStartMoovBeforeMdat: fastStartOk,
      ...mp4Demux,
    },
    webm: {
      bytes: webm.buffer.byteLength,
      magic: webmMagic.container,
      ...webmDemux,
    },
    buffers: { mp4, webm },
  };
}

// ---------------------------------------------------------------------------
// Test 2: Strict Format Selection & Zero Silent MP4 -> WebM Fallback
// ---------------------------------------------------------------------------
async function testStrictMp4NoSilentFallback() {
  // Simulate a browser whose MediaRecorder ONLY supports WebM (like Chrome Linux without MP4 MediaRecorder)
  const webmOnlyRecorder = {
    isTypeSupported: (mime) => mime.startsWith("video/webm"),
  };
  const { VEngine } = createEngineHarness({ MediaRecorder: webmOnlyRecorder });

  const pickedMp4 = VEngine.pickSupportedMimeType("mp4");
  const pickedWebm = VEngine.pickSupportedMimeType("webm");

  const caps = await VEngine.getExportCapabilities(1280, 720, 12_000_000, {
    bypassCache: true,
    skipWorkerProbe: true,
  });

  // Attempting MP4 export via fallback MUST fail explicitly with MP4_UNSUPPORTED — NEVER produce WebM!
  let rejectedCode = null;
  let rejectedMsg = "";
  try {
    const job = VEngine.exportCleanVideo("blob:test/src", {
      videoFormat: "mp4",
      forceMediaRecorderFallback: true,
    });
    await job.promise;
  } catch (err) {
    rejectedCode = err.code;
    rejectedMsg = err.message;
  }

  const pass =
    pickedMp4 === null &&
    typeof pickedWebm === "string" &&
    pickedWebm.startsWith("video/webm") &&
    caps.mp4.supported === false &&
    caps.webm.supported === true &&
    caps.webm.engine === "mediarecorder-fallback" &&
    rejectedCode === "MP4_UNSUPPORTED" &&
    rejectedMsg.toLowerCase().includes("webm");

  return {
    test: "strictMp4NoSilentFallback",
    pass,
    pickedMp4,
    pickedWebm,
    capsMp4Supported: caps.mp4.supported,
    capsWebmSupported: caps.webm.supported,
    rejectedCode,
  };
}

// ---------------------------------------------------------------------------
// Test 3: Mandatory Post-Export Output Validation & Guaranteed URL/Video Cleanup
// ---------------------------------------------------------------------------
async function testPostExportValidation(realBuffers) {
  const { VEngine, getUrlAudit } = createEngineHarness({
    mockVideoWidth: 1280,
    mockVideoHeight: 720,
    mockVideoDuration: 2.0,
    mockHasAudio: true,
  });

  const expectReject = async (fn) => {
    try {
      await fn();
      return { rejected: false, error: null };
    } catch (err) {
      return { rejected: true, error: err.message };
    }
  };

  // 1. Empty 0-byte blob must be rejected
  const emptyRes = await expectReject(() =>
    VEngine.validateExportedVideoBlob(new Blob([], { type: "video/mp4" }), "mp4")
  );
  // 2. WebM bytes disguised as MP4 (video/mp4) must be rejected by magic-byte inspection!
  const disguisedMp4 = await expectReject(() =>
    VEngine.validateExportedVideoBlob(new Blob([realBuffers.webm.buffer], { type: "video/mp4" }), "mp4")
  );
  // 3. MP4 bytes disguised as WebM (video/webm) must be rejected by magic-byte inspection!
  const disguisedWebm = await expectReject(() =>
    VEngine.validateExportedVideoBlob(new Blob([realBuffers.mp4.buffer], { type: "video/webm" }), "webm")
  );
  // 4. MIME mismatch (video/webm passed when mp4 requested) must be rejected!
  const mimeMismatch = await expectReject(() =>
    VEngine.validateExportedVideoBlob(new Blob([realBuffers.mp4.buffer], { type: "video/webm" }), "mp4")
  );
  // 5. Genuine Fast-Start MP4 must pass full validation (magic + temp <video> metadata + first-frame + near-end seek)
  const validMp4 = await VEngine.validateExportedVideoBlob(
    new Blob([realBuffers.mp4.buffer], { type: "video/mp4" }),
    "mp4",
    { width: 1280, height: 720, duration: 2.0 }
  );
  // 6. Genuine WebM must pass full validation
  const validWebm = await VEngine.validateExportedVideoBlob(
    new Blob([realBuffers.webm.buffer], { type: "video/webm" }),
    "webm",
    { width: 1920, height: 1080, duration: 1.5 }
  );

  // 7. Failing <video> decode must still revoke Object URL and clean up <video>
  const corruptHarness = createEngineHarness({ failVideoLoad: true });
  const failedDecode = await expectReject(() =>
    corruptHarness.VEngine.validateExportedVideoBlob(
      new Blob([realBuffers.mp4.buffer], { type: "video/mp4" }),
      "mp4"
    )
  );

  const audit = getUrlAudit();
  const corruptAudit = corruptHarness.getUrlAudit();

  const pass =
    emptyRes.rejected &&
    disguisedMp4.rejected &&
    disguisedWebm.rejected &&
    mimeMismatch.rejected &&
    failedDecode.rejected &&
    validMp4.valid &&
    validMp4.container === "mp4" &&
    validMp4.firstFrameDecoded &&
    validMp4.endFrameDecoded &&
    validWebm.valid &&
    validWebm.container === "webm" &&
    audit.leakedUrls === 0 &&
    audit.clearedVideos &&
    corruptAudit.leakedUrls === 0 &&
    corruptAudit.clearedVideos;

  return {
    test: "postExportValidation",
    pass,
    rejectedEmpty: emptyRes.rejected,
    rejectedWebmDisguisedAsMp4: disguisedMp4.rejected,
    rejectedMp4DisguisedAsWebm: disguisedWebm.rejected,
    rejectedMimeMismatch: mimeMismatch.rejected,
    rejectedBrokenDecode: failedDecode.rejected,
    validMp4FirstAndEndDecoded: validMp4.firstFrameDecoded && validMp4.endFrameDecoded,
    leakedUrls: audit.leakedUrls + corruptAudit.leakedUrls,
    clearedVideos: audit.clearedVideos && corruptAudit.clearedVideos,
  };
}

// ---------------------------------------------------------------------------
// Test 4: Preview Worker Timeout Watchdog & Automatic Respawn Recovery
// ---------------------------------------------------------------------------
async function testPreviewWorkerTimeoutAndRecovery() {
  const { VEngine } = createEngineHarness();
  let spawnCount = 0;
  let terminatedCount = 0;
  const statuses = [];
  let recoveredResult = null;

  const sched = VEngine.createVideoPreviewScheduler({
    workerTimeoutMs: 120,
    maxWorkerRestarts: 2,
    onStatusChange: (s) => statuses.push(s.mode),
    onResult: (r) => {
      recoveredResult = r;
    },
    captureBitmap: (src) => Promise.resolve({ width: src.videoWidth, height: src.videoHeight, close() {} }),
    customWorkerFactory: () => {
      const id = ++spawnCount;
      const w = {
        onmessage: null,
        onerror: null,
        onmessageerror: null,
        postMessage(msg) {
          if (msg.type === "init") {
            setTimeout(() => w.onmessage && w.onmessage({ data: { type: "ready" } }), 5);
          } else if (msg.type === "processFrame") {
            if (id === 1) {
              // First worker HANGS permanently (never replies!) -> watchdog MUST fire at ~120ms
              return;
            }
            // Second respawned worker succeeds cleanly!
            setTimeout(() => {
              if (w.onmessage) {
                w.onmessage({
                  data: {
                    type: "frameResult",
                    sessionId: msg.sessionId,
                    seq: msg.seq,
                    timestamp: msg.timestamp,
                    width: msg.width,
                    height: msg.height,
                    restored: true,
                    detected: true,
                    status: "high_confidence_restored",
                    confidence: 0.92,
                    regions: [{ x: 100, y: 100, width: 48, height: 48 }],
                    workerMs: 8,
                    fullFrameScan: true,
                    bitmap: { width: msg.width, height: msg.height, close() {} },
                  },
                });
              }
            }, 10);
          }
        },
        terminate() {
          terminatedCount++;
        },
      };
      return w;
    },
  });

  await sleep(20);
  const video = { videoWidth: 1280, videoHeight: 720, readyState: 4, paused: false, ended: false, currentTime: 0.5 };
  sched.submitFrame(video, { preset: "auto" }, null, true, 0.5);

  await waitFor(() => recoveredResult !== null, 3000);
  const st = sched.getStats();
  sched.dispose();

  const pass =
    st.mode === "worker" &&
    st.workerTimeouts === 1 &&
    st.workerRestarts === 1 &&
    st.inFlight === false &&
    spawnCount === 2 &&
    terminatedCount >= 2 &&
    statuses.includes("recovering") &&
    Boolean(recoveredResult && recoveredResult.restored);

  return {
    test: "previewWorkerTimeoutAndRecovery",
    pass,
    mode: st.mode,
    workerTimeouts: st.workerTimeouts,
    workerRestarts: st.workerRestarts,
    spawnCount,
    terminatedCount,
    statuses,
  };
}

// ---------------------------------------------------------------------------
// Test 5, 6 & 7: Export Stages, Cancel, Stall Watchdog & 5x Repeated Exports
// ---------------------------------------------------------------------------
async function testExportStagesCancelStallAndRepeated(realBuffers) {
  const { VEngine, getUrlAudit } = createEngineHarness({
    mockVideoWidth: 1280,
    mockVideoHeight: 720,
    mockVideoDuration: 2.0,
  });

  let activeWorkerCount = 0;

  function makeMockExportWorkerFactory(mode = "success") {
    return () => {
      activeWorkerCount++;
      let alive = true;
      const timers = [];
      const schedule = (fn, ms) => {
        const id = setTimeout(() => {
          if (alive) fn();
        }, ms);
        timers.push(id);
      };
      const w = {
        onmessage: null,
        onerror: null,
        onmessageerror: null,
        postMessage(msg) {
          if (!alive) return;
          if (msg.type === "cancel") {
            timers.forEach(clearTimeout);
            if (w.onmessage) {
              w.onmessage({ data: { type: "cancelled", exportId: msg.exportId } });
            }
            return;
          }
          if (msg.type !== "startExport") return;

          const fmt = msg.format === "mp4" ? "mp4" : "webm";
          const src = fmt === "mp4" ? realBuffers.mp4 : realBuffers.webm;

          if (mode === "stall") {
            schedule(() => {
              w.onmessage && w.onmessage({ data: { type: "progress", exportId: msg.exportId, stage: "initializing_decoder", progress: 0.05, label: "Initializing..." } });
            }, 10);
            // Stall forever afterwards
            return;
          }

          if (mode === "slow_cancel") {
            schedule(() => {
              w.onmessage && w.onmessage({ data: { type: "progress", exportId: msg.exportId, stage: "restoring_frames", progress: 0.35, label: "Restoring frame 20/60..." } });
            }, 10);
            return;
          }

          const seq = [
            [5, { type: "progress", exportId: msg.exportId, stage: "initializing_decoder", progress: 0.06, label: "Initializing decoder..." }],
            [10, { type: "progress", exportId: msg.exportId, stage: "detecting_watermark", progress: 0.12, label: "Detecting watermark..." }],
            [15, { type: "progress", exportId: msg.exportId, stage: "restoring_frames", progress: 0.52, label: "Restoring frame 30/60..." }],
            [20, { type: "progress", exportId: msg.exportId, stage: "encoding_video", progress: 0.80, label: "Encoding video..." }],
            [25, { type: "progress", exportId: msg.exportId, stage: "finalizing_container", progress: 0.94, label: "Finalizing container..." }],
            [
              30,
              {
                type: "exportComplete",
                exportId: msg.exportId,
                buffer: src.buffer.slice(0),
                mimeType: src.mimeType,
                extension: fmt,
                format: fmt,
                videoCodec: fmt === "mp4" ? "avc" : "vp9",
                audioCodec: fmt === "mp4" ? "aac" : "opus",
                audioPreserved: true,
                audioCopied: true,
                framesProcessed: src.expectedFrames,
                restoredFrames: src.expectedFrames,
                width: src.width,
                height: src.height,
                duration: src.expectedDuration,
                engine: "webcodecs-mediabunny",
              },
            ],
          ];
          for (const [delay, payload] of seq) {
            schedule(() => w.onmessage && w.onmessage({ data: payload }), delay);
          }
        },
        terminate() {
          if (alive) {
            alive = false;
            timers.forEach(clearTimeout);
            activeWorkerCount--;
          }
        },
      };
      return w;
    };
  }

  // 5A. Stage order & no 100% before validation
  const seenStages = [];
  let pctAtValidation = 0;
  let pctAtReady = 0;
  const job1 = VEngine.exportCleanVideo(
    { file: new Blob([new Uint8Array(16)], { type: "video/mp4" }), sourceUrl: "blob:test/in1" },
    { videoFormat: "mp4", customExportWorkerFactory: makeMockExportWorkerFactory("success") },
    {
      onStage: (info) => {
        seenStages.push(info.stage);
        if (info.stage === "validating_output") pctAtValidation = info.pct;
        if (info.stage === "download_ready") pctAtReady = info.pct;
      },
    }
  );
  const out1 = await job1.promise;

  // 5B. Mid-export cancellation
  let cancelErrCode = null;
  const cancelStages = [];
  const jobCancel = VEngine.exportCleanVideo(
    { file: new Blob([new Uint8Array(16)], { type: "video/mp4" }), sourceUrl: "blob:test/in2" },
    { videoFormat: "mp4", customExportWorkerFactory: makeMockExportWorkerFactory("slow_cancel") },
    { onStage: (i) => cancelStages.push(i.stage) }
  );
  await sleep(25);
  jobCancel.abort();
  try {
    await jobCancel.promise;
  } catch (err) {
    cancelErrCode = err.code;
  }

  // 5C. Stall timeout recovery
  let stallErrCode = null;
  const jobStall = VEngine.exportCleanVideo(
    { file: new Blob([new Uint8Array(16)], { type: "video/webm" }), sourceUrl: "blob:test/in3" },
    {
      videoFormat: "webm",
      stallTimeoutMs: 1000,
      customExportWorkerFactory: makeMockExportWorkerFactory("stall"),
    }
  );
  try {
    await jobStall.promise;
  } catch (err) {
    stallErrCode = err.code;
  }

  // 5D. 5 consecutive repeated alternating MP4/WebM exports (zero leaked workers/URLs)
  const repeatedResults = [];
  for (let i = 0; i < 5; i++) {
    const fmt = i % 2 === 0 ? "mp4" : "webm";
    const job = VEngine.exportCleanVideo(
      { file: new Blob([new Uint8Array(16)], { type: `video/${fmt}` }), sourceUrl: `blob:test/rep${i}` },
      { videoFormat: fmt, customExportWorkerFactory: makeMockExportWorkerFactory("success") }
    );
    const res = await job.promise;
    repeatedResults.push({ requested: fmt, actual: res.extension, container: res.container, valid: res.validation.valid });
  }

  const audit = getUrlAudit();
  const requiredStages = [
    "preparing",
    "initializing_decoder",
    "detecting_watermark",
    "restoring_frames",
    "encoding_video",
    "finalizing_container",
    "validating_output",
    "download_ready",
  ];
  const allStagesPresent = requiredStages.every((s) => seenStages.includes(s));
  const allRepeatedMatch = repeatedResults.every((r) => r.requested === r.actual && r.actual === r.container && r.valid);

  const pass =
    allStagesPresent &&
    pctAtValidation < 100 &&
    pctAtReady === 100 &&
    out1.extension === "mp4" &&
    out1.container === "mp4" &&
    out1.audioPreserved &&
    cancelErrCode === "EXPORT_CANCELLED" &&
    cancelStages.includes("cancelled") &&
    stallErrCode === "EXPORT_TIMEOUT" &&
    allRepeatedMatch &&
    activeWorkerCount === 0 &&
    audit.leakedUrls === 0 &&
    audit.clearedVideos;

  return {
    test: "exportStagesCancelStallAndRepeated",
    pass,
    seenStages,
    pctAtValidation,
    pctAtReady,
    cancelErrCode,
    stallErrCode,
    repeatedExportsCount: repeatedResults.length,
    activeWorkerCount,
    leakedUrls: audit.leakedUrls,
  };
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------
async function main() {
  console.log("=== ClearWatermark Video Export, MP4/WebM Container & Recovery Tests ===");

  const t1 = await testRealMediabunnyContainers();
  const { buffers, ...t1Summary } = t1;
  console.log(JSON.stringify(t1Summary));

  const t2 = await testStrictMp4NoSilentFallback();
  console.log(JSON.stringify(t2));

  const t3 = await testPostExportValidation(buffers);
  console.log(JSON.stringify(t3));

  const t4 = await testPreviewWorkerTimeoutAndRecovery();
  console.log(JSON.stringify(t4));

  const t5 = await testExportStagesCancelStallAndRepeated(buffers);
  console.log(JSON.stringify(t5));

  const all = [t1Summary, t2, t3, t4, t5];
  const passed = all.filter((r) => r.pass).length;
  console.log(`\nSUMMARY: Export & Recovery Suite = ${passed === all.length ? "PASS" : "FAIL"} (${passed}/${all.length})`);
  if (passed !== all.length) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
