/* eslint-disable @typescript-eslint/no-non-null-assertion */
import {
  initialize,
  AudioClip,
  AudioTrack,
  ClipSlot,
  TakeLane,
  Track,
  type ActivationContext,
  type ClipLoopSettings,
  type Handle,
} from "@ableton-extensions/sdk";
import editorHtml from "./interface.html";

import * as fs from "fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { TextDecoder, TextEncoder } from "node:util";

// Number of waveform columns ("buckets") shown in the editor. Each bucket is the
// unit the user chops at, and the same bucketing is used when re-applying the chop
// to the full-resolution samples.
const NUM_BUCKETS = 2400;
const DIALOG_WIDTH = 1280;
const DIALOG_HEIGHT = 760;
const PREVIEW_MAX_SECONDS = 30;

/** What the dialog posts back. `ceil`/`floor` clip; `shift` and `tilt` displace time. */
type ChopResult = {
  cancelled?: boolean;
  ceil?: number[];
  floor?: number[];
  shift?: number[];
  tilt?: number;
};
type DecodeAudio = typeof import("audio-decode").default;
type DecodedAudioData = {
  channels: Float32Array[];
  sampleRate: number;
  totalSamples: number;
};
type PreviewData = {
  sampleRate: number;
  channels: number;
  frames: number;
  samples: string;
  truncated: boolean;
};
type AudioSource = "file" | "rendered";

let decodeAudioPromise: Promise<DecodeAudio> | undefined;

function ensureTextCodecGlobals(): void {
  const g = globalThis as Record<string, unknown>;
  if (typeof g.TextDecoder === "undefined") g.TextDecoder = TextDecoder;
  if (typeof g.TextEncoder === "undefined") g.TextEncoder = TextEncoder;
}

async function getDecodeAudio(): Promise<DecodeAudio> {
  ensureTextCodecGlobals();
  decodeAudioPromise ??= import("audio-decode").then((m) => m.default);
  return decodeAudioPromise;
}

function readAscii(buffer: Buffer, offset: number, length: number): string {
  return buffer.toString("ascii", offset, offset + length);
}

function readExtendedFloat80(buffer: Buffer, offset: number): number {
  const exponentWord = buffer.readUInt16BE(offset);
  const sign = exponentWord & 0x8000 ? -1 : 1;
  const exponent = exponentWord & 0x7fff;
  const highMantissa = buffer.readUInt32BE(offset + 2);
  const lowMantissa = buffer.readUInt32BE(offset + 6);
  if (exponent === 0 && highMantissa === 0 && lowMantissa === 0) return 0;

  const mantissa = highMantissa * 2 ** 32 + lowMantissa;
  return sign * mantissa * 2 ** (exponent - 16383 - 63);
}

function readPcmSample(buffer: Buffer, offset: number, bits: number, littleEndian: boolean): number {
  if (bits === 8) return buffer.readInt8(offset) / 128;
  if (bits === 16) {
    return (littleEndian ? buffer.readInt16LE(offset) : buffer.readInt16BE(offset)) / 32768;
  }
  if (bits === 24) {
    const b0 = buffer[offset]!;
    const b1 = buffer[offset + 1]!;
    const b2 = buffer[offset + 2]!;
    let value = littleEndian ? b0 | (b1 << 8) | (b2 << 16) : (b0 << 16) | (b1 << 8) | b2;
    if (value & 0x800000) value |= 0xff000000;
    return value / 8388608;
  }
  if (bits === 32) {
    return (littleEndian ? buffer.readInt32LE(offset) : buffer.readInt32BE(offset)) / 2147483648;
  }
  throw new Error(`Unsupported AIFF sample size: ${bits} bits`);
}

function isAiffBuffer(buffer: Buffer): boolean {
  return (
    buffer.length >= 12 &&
    readAscii(buffer, 0, 4) === "FORM" &&
    (readAscii(buffer, 8, 4) === "AIFF" || readAscii(buffer, 8, 4) === "AIFC")
  );
}

function decodeAiffPcm(buffer: Buffer): DecodedAudioData {
  const formType = readAscii(buffer, 8, 4);
  let channels = 0;
  let frames = 0;
  let bitsPerSample = 0;
  let sampleRate = 0;
  let compression = formType === "AIFC" ? "" : "NONE";
  let soundDataStart = -1;
  let soundDataEnd = -1;

  for (let pos = 12; pos + 8 <= buffer.length;) {
    const chunkId = readAscii(buffer, pos, 4);
    const chunkSize = buffer.readUInt32BE(pos + 4);
    const dataStart = pos + 8;
    const dataEnd = Math.min(dataStart + chunkSize, buffer.length);

    if (chunkId === "COMM") {
      if (chunkSize < 18) throw new Error("Invalid AIFF COMM chunk.");
      channels = buffer.readUInt16BE(dataStart);
      frames = buffer.readUInt32BE(dataStart + 2);
      bitsPerSample = buffer.readUInt16BE(dataStart + 6);
      sampleRate = readExtendedFloat80(buffer, dataStart + 8);
      if (formType === "AIFC" && chunkSize >= 22) {
        compression = readAscii(buffer, dataStart + 18, 4).replace(/\0+$/, "");
      }
    } else if (chunkId === "SSND") {
      if (chunkSize < 8) throw new Error("Invalid AIFF SSND chunk.");
      const offset = buffer.readUInt32BE(dataStart);
      soundDataStart = dataStart + 8 + offset;
      soundDataEnd = dataEnd;
    }

    pos = dataEnd + (chunkSize % 2);
  }

  if (!channels || !frames || !bitsPerSample || !sampleRate) {
    throw new Error("Missing AIFF audio metadata.");
  }
  if (soundDataStart < 0 || soundDataEnd <= soundDataStart) {
    throw new Error("Missing AIFF sample data.");
  }

  const normalizedCompression = compression.trim();
  const littleEndian = normalizedCompression === "sowt";
  const supported =
    normalizedCompression === "NONE" ||
    normalizedCompression === "twos" ||
    normalizedCompression === "sowt";
  if (!supported) throw new Error(`Unsupported AIFF compression: ${normalizedCompression}`);

  const bytesPerSample = Math.ceil(bitsPerSample / 8);
  const totalSamples = Math.min(
    frames,
    Math.floor((soundDataEnd - soundDataStart) / (channels * bytesPerSample)),
  );
  const decodedChannels = Array.from({ length: channels }, () => new Float32Array(totalSamples));

  let offset = soundDataStart;
  for (let frame = 0; frame < totalSamples; frame++) {
    for (let channel = 0; channel < channels; channel++) {
      decodedChannels[channel]![frame] = readPcmSample(
        buffer,
        offset,
        bitsPerSample,
        littleEndian,
      );
      offset += bytesPerSample;
    }
  }

  return { channels: decodedChannels, sampleRate, totalSamples };
}

async function decodeClipAudioFile(filePath: string): Promise<DecodedAudioData> {
  const file = await fs.readFile(filePath);
  if (isAiffBuffer(file)) return decodeAiffPcm(file);

  const decodeAudio = await getDecodeAudio();
  const decoded = await decodeAudio(file);
  const channels = Array.from({ length: decoded.numberOfChannels }, (_, c) =>
    decoded.getChannelData(c),
  );
  return {
    sampleRate: decoded.sampleRate,
    channels,
    totalSamples: channels.length > 0 ? channels[0]!.length : 0,
  };
}

function isBusyFileError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "EBUSY"
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function decodeClipAudioFileWithRetries(
  filePath: string,
  waits = [0, 250, 750, 1500, 3000, 5000],
): Promise<DecodedAudioData> {
  let lastError: unknown;

  for (let i = 0; i < waits.length; i++) {
    if (waits[i]!) await sleep(waits[i]!);
    try {
      return await decodeClipAudioFile(filePath);
    } catch (error) {
      lastError = error;
      if (!isBusyFileError(error)) throw error;
      console.log(`[soundSlicer] source file busy; retry ${i + 1}/${waits.length}`);
    }
  }

  throw lastError;
}

function parentLabel(parent: unknown): string {
  if (!parent) return "null";
  const ctor = (parent as { constructor?: { name?: string } }).constructor?.name;
  return ctor || typeof parent;
}

function getRenderOwner(parent: unknown): AudioTrack<"1.0.0"> | undefined {
  if (parent instanceof AudioTrack) return parent;
  if (parent instanceof Track) return parent as AudioTrack<"1.0.0">;
  if (parent instanceof TakeLane) {
    const owner = parent.parent;
    if (owner instanceof AudioTrack) return owner;
    if (owner instanceof Track) return owner as AudioTrack<"1.0.0">;
  }
  if (parent instanceof ClipSlot) {
    const owner = parent.parent;
    if (owner instanceof AudioTrack) return owner;
    if (owner instanceof Track) return owner as AudioTrack<"1.0.0">;
  }
  return undefined;
}

function snapshotClip(clip: AudioClip<"1.0.0">): ClipSnapshot {
  return {
    name: clip.name,
    color: clip.color,
    warping: clip.warping,
    warpMode: clip.warpMode,
    looping: clip.looping,
    startMarker: clip.startMarker,
    endMarker: clip.endMarker,
    loopStart: clip.loopStart,
    loopEnd: clip.loopEnd,
    startTime: clip.startTime,
    duration: clip.duration,
  };
}

function renderedClipSnapshot(snap: ClipSnapshot): ClipSnapshot {
  return {
    ...snap,
    warping: false,
    looping: false,
    startMarker: 0,
    endMarker: snap.duration,
    loopStart: 0,
    loopEnd: snap.duration,
  };
}

function loopSettingsFromSnapshot(snap: ClipSnapshot): ClipLoopSettings {
  return {
    looping: snap.looping,
    startMarker: snap.startMarker,
    endMarker: snap.endMarker,
    loopStart: snap.looping ? snap.loopStart : snap.startMarker,
    loopEnd: snap.looping ? snap.loopEnd : snap.endMarker,
  };
}

function errorDialogHtml(message: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>Sound Slicer</title>
  <style>
    html { background: hsl(0, 0%, 21%); color: hsl(0, 0%, 76%); font: 500 12px "AbletonSansSmall", sans-serif; }
    body { margin: 0; padding: 16px; }
    h1 { font-size: 14px; margin: 0 0 10px; }
    p { line-height: 1.4; margin: 0 0 14px; white-space: pre-wrap; }
    button { height: 24px; padding: 0 14px; border-radius: 12px; border: 1px solid hsl(0, 0%, 7%); background: hsl(31, 100%, 67%); color: hsl(0, 0%, 7%); font: inherit; }
  </style>
</head>
<body>
  <h1>Sound Slicer could not open this clip</h1>
  <p id="message"></p>
  <button id="close">Close</button>
  <script>
    document.getElementById("message").textContent = ${JSON.stringify(message)};
    document.getElementById("close").addEventListener("click", () => {
      const msg = { method: "close_and_send", params: ["{}"] };
      if (window.chrome && window.chrome.webview) window.chrome.webview.postMessage(msg);
      else if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.live) window.webkit.messageHandlers.live.postMessage(msg);
    });
  </script>
</body>
</html>`;
}

/** Per-bucket min/max across all channels, used to render the waveform. */
function buildPeaks(
  channels: Float32Array[],
  totalSamples: number,
  samplesPerBucket: number,
  numBuckets: number,
): [number, number][] {
  const peaks: [number, number][] = [];
  for (let b = 0; b < numBuckets; b++) {
    const start = b * samplesPerBucket;
    const end = Math.min(start + samplesPerBucket, totalSamples);
    let mn = 0;
    let mx = 0;
    let seen = false;
    for (let i = start; i < end; i++) {
      for (let c = 0; c < channels.length; c++) {
        const v = channels[c]![i]!;
        if (!seen) {
          mn = v;
          mx = v;
          seen = true;
        } else {
          if (v < mn) mn = v;
          if (v > mx) mx = v;
        }
      }
    }
    // Round to keep the injected JSON small.
    peaks.push([Math.round(mn * 1e4) / 1e4, Math.round(mx * 1e4) / 1e4]);
  }
  return peaks;
}

function buildPreview(
  channels: Float32Array[],
  totalSamples: number,
  sampleRate: number,
): PreviewData {
  if (!channels.length || !totalSamples || !sampleRate) {
    return { sampleRate: sampleRate || 44100, channels: 0, frames: 0, samples: "", truncated: false };
  }

  const previewFrames = Math.min(totalSamples, Math.floor(sampleRate * PREVIEW_MAX_SECONDS));
  const channelCount = channels.length;
  const buffer = Buffer.alloc(previewFrames * channelCount * 2);
  let offset = 0;

  for (let i = 0; i < previewFrames; i++) {
    for (let c = 0; c < channelCount; c++) {
      const sample = Math.max(-1, Math.min(1, channels[c]![i]!));
      const quantized = Math.max(-32768, Math.min(32767, Math.round(sample * 32767)));
      buffer.writeInt16LE(quantized, offset);
      offset += 2;
    }
  }

  return {
    sampleRate,
    channels: channelCount,
    frames: previewFrames,
    samples: buffer.toString("base64"),
    truncated: previewFrames < totalSamples,
  };
}

function sampleAt(source: Float32Array, position: number): number {
  if (position <= 0) return source[0]!;
  const last = source.length - 1;
  if (position >= last) return source[last]!;
  const left = Math.floor(position);
  const right = left + 1;
  const t = position - left;
  return source[left]! + (source[right]! - source[left]!) * t;
}

function bucketValueAt(values: number[], position: number): number {
  if (position <= 0) return values[0]!;
  const last = values.length - 1;
  if (position >= last) return values[last]!;
  const left = Math.floor(position);
  const right = left + 1;
  const t = position - left;
  return values[left]! + (values[right]! - values[left]!) * t;
}

function hasChopEdits(ceil: number[], floor: number[], shift: number[], tilt: number): boolean {
  const epsilon = 1e-9;
  return (
    ceil.some((v) => v < 1 - epsilon) ||
    floor.some((v) => v > -1 + epsilon) ||
    shift.some((v) => Math.abs(v) > epsilon) ||
    Math.abs(tilt) > epsilon
  );
}

/**
 * Hard-clip ("chop") every sample to the per-bucket ceiling/floor. Samples above
 * `ceil[b]` are flattened down to it; samples below `floor[b]` are flattened up to
 * it. `shift[b]` time-displaces the source sample read for that output bucket.
 * `tilt` adds amplitude-based time displacement so waveform columns can lean
 * sideways. Untouched edits keep ceil = +1 / floor = -1 / shift = 0 / tilt = 0.
 * Mutates in place.
 */
function applyChop(
  channels: Float32Array[],
  totalSamples: number,
  samplesPerBucket: number,
  numBuckets: number,
  ceil: number[],
  floor: number[],
  shift: number[],
  tilt: number,
): void {
  const sourceChannels = channels.map((data) => data.slice());
  for (let c = 0; c < channels.length; c++) {
    const data = channels[c]!;
    const source = sourceChannels[c]!;
    for (let i = 0; i < totalSamples; i++) {
      const bucketPosition = i / samplesPerBucket;
      const shiftedBuckets = bucketValueAt(shift, bucketPosition);
      const basePosition = i - shiftedBuckets * samplesPerBucket;
      const tiltBuckets = sampleAt(source, basePosition) * tilt;
      const sourceBucketPosition = bucketPosition - shiftedBuckets - tiltBuckets;
      const hi = bucketValueAt(ceil, sourceBucketPosition);
      const lo = bucketValueAt(floor, sourceBucketPosition);
      const shiftedSamples = (shiftedBuckets + tiltBuckets) * samplesPerBucket;
      let v = sampleAt(source, i - shiftedSamples);
      if (v > hi) v = hi;
      if (v < lo) v = lo;
      data[i] = v;
    }
  }
}

/** Encode interleaved 32-bit float PCM into a WAV buffer (preserves [-1, 1] exactly). */
function encodeWavFloat32(channels: Float32Array[], sampleRate: number): Buffer {
  const numCh = channels.length;
  const numFrames = numCh > 0 ? channels[0]!.length : 0;
  const bytesPerSample = 4;
  const blockAlign = numCh * bytesPerSample;
  const dataSize = numFrames * blockAlign;
  const buffer = Buffer.alloc(44 + dataSize);

  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write("WAVE", 8, "ascii");

  buffer.write("fmt ", 12, "ascii");
  buffer.writeUInt32LE(16, 16); // fmt chunk size
  buffer.writeUInt16LE(3, 20); // WAVE_FORMAT_IEEE_FLOAT
  buffer.writeUInt16LE(numCh, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * blockAlign, 28); // byte rate
  buffer.writeUInt16LE(blockAlign, 32);
  buffer.writeUInt16LE(32, 34); // bits per sample

  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(dataSize, 40);

  let offset = 44;
  for (let i = 0; i < numFrames; i++) {
    for (let c = 0; c < numCh; c++) {
      buffer.writeFloatLE(channels[c]![i]!, offset);
      offset += 4;
    }
  }
  return buffer;
}

/** Clip state we preserve when swapping in the chopped audio. */
interface ClipSnapshot {
  name: string;
  color: number;
  warping: boolean;
  warpMode: number;
  looping: boolean;
  startMarker: number;
  endMarker: number;
  loopStart: number;
  loopEnd: number;
  startTime: number;
  duration: number;
}

type TimelineArgs = {
  filePath: string;
  startTime: number;
  duration?: number;
  isWarped?: boolean;
  loopSettings?: ClipLoopSettings;
};

/** Create a replacement clip in a session slot, falling back if loop settings are rejected. */
async function createSession(
  slot: ClipSlot<"1.0.0">,
  filePath: string,
  warping: boolean,
  loopSettings: ClipLoopSettings,
): Promise<AudioClip<"1.0.0">> {
  try {
    return await slot.createAudioClip({ filePath, isWarped: warping, loopSettings });
  } catch {
    return await slot.createAudioClip({ filePath, isWarped: warping });
  }
}

/** Create a replacement clip on the arrangement timeline (track or take lane). */
async function createTimeline(
  create: (args: TimelineArgs) => Promise<AudioClip<"1.0.0">>,
  filePath: string,
  snap: ClipSnapshot,
  loopSettings: ClipLoopSettings,
): Promise<AudioClip<"1.0.0">> {
  const base: TimelineArgs = {
    filePath,
    startTime: snap.startTime,
    isWarped: snap.warping,
  };
  if (Number.isFinite(snap.duration) && snap.duration > 0) base.duration = snap.duration;
  try {
    return await create({ ...base, loopSettings });
  } catch {
    return await create(base);
  }
}

export function activate(activation: ActivationContext) {
  const ctx = initialize(activation, "1.0.0");

  ctx.commands.registerCommand("soundSlicer.chop", (args: unknown) =>
    void (async (handle: Handle) => {
      console.log("[soundSlicer] chop invoked");
      const clip = ctx.getObjectFromHandle(handle, AudioClip);
      console.log("[soundSlicer] clip filePath:", clip.filePath);
      const parent = clip.parent;
      const snap = snapshotClip(clip);

      const showError = async (message: string) => {
        const url = `data:text/html,${encodeURIComponent(errorDialogHtml(message))}`;
        try {
          await ctx.ui.showModalDialog(url, 460, 220);
        } catch (dialogError) {
          console.error("[soundSlicer] Could not show error dialog:", dialogError);
        }
      };

      // 1. Read + decode the clip's source audio file into per-channel Float32 samples.
      let decoded: DecodedAudioData | undefined;
      let source: AudioSource = "file";
      try {
        decoded = await decodeClipAudioFileWithRetries(
          clip.filePath,
          parent instanceof ClipSlot ? [0, 250] : undefined,
        );
      } catch (e) {
        let renderedPath: string | undefined;
        console.log(
          "[soundSlicer] decode failed after retries:",
          errorMessage(e),
          "parent:",
          parentLabel(parent),
          "parent parent:",
          parent && "parent" in parent ? parentLabel(parent.parent) : "n/a",
          "start:",
          snap.startTime,
          "duration:",
          snap.duration,
        );
        if (isBusyFileError(e) && Number.isFinite(snap.startTime) && snap.duration > 0) {
          if (parent instanceof ClipSlot) {
            let tempTrack: AudioTrack<"1.0.0"> | undefined;
            try {
              console.log(
                "[soundSlicer] source file locked in Session; creating temporary arrangement render:",
                snap.duration,
              );
              tempTrack = await ctx.application.song.createAudioTrack();
              tempTrack.name = "Sound Slicer Temp Render";
              const tempSnap: ClipSnapshot = {
                ...snap,
                startTime: 0,
                duration: snap.duration,
              };
              await createTimeline(
                (a) => tempTrack!.createAudioClip(a),
                clip.filePath,
                tempSnap,
                loopSettingsFromSnapshot(snap),
              );
              renderedPath = await ctx.resources.renderPreFxAudio(
                tempTrack,
                0,
                snap.duration,
              );
              console.log("[soundSlicer] rendered Session fallback WAV:", renderedPath);
              decoded = await decodeClipAudioFileWithRetries(renderedPath, [0, 100, 250]);
              source = "rendered";
            } catch (renderError) {
              console.error("[soundSlicer] Session render fallback failed:", renderError);
              await showError(
                "Live has this Session clip's source file locked, and Sound Slicer could not render a temporary copy.\n\n" +
                  errorMessage(renderError),
              );
              return;
            } finally {
              if (tempTrack) {
                await ctx.application.song.deleteTrack(tempTrack).catch((deleteError) => {
                  console.error("[soundSlicer] Could not delete temporary render track:", deleteError);
                });
              }
            }
          } else {
            const owner = getRenderOwner(parent);
            if (owner) {
              try {
                console.log(
                  "[soundSlicer] source file locked; rendering pre-FX fallback:",
                  snap.startTime,
                  snap.startTime + snap.duration,
                );
                renderedPath = await ctx.resources.renderPreFxAudio(
                  owner,
                  snap.startTime,
                  snap.startTime + snap.duration,
                );
                console.log("[soundSlicer] rendered fallback WAV:", renderedPath);
                decoded = await decodeClipAudioFileWithRetries(renderedPath, [0, 100, 250]);
                source = "rendered";
              } catch (renderError) {
                console.error("[soundSlicer] Render fallback failed:", renderError);
                await showError(
                  "Live has this clip's source file locked, and Sound Slicer could not render a temporary copy.\n\n" +
                    errorMessage(renderError),
                );
                return;
              }
            }
          }
        }
        if (!renderedPath) {
          console.error("[soundSlicer] Could not read/decode clip audio:", e);
          await showError(errorMessage(e));
          return;
        }
      }
      if (!decoded) {
        console.error("[soundSlicer] Clip audio decode did not return data.");
        await showError("Sound Slicer could not decode this clip.");
        return;
      }
      const { channels, sampleRate, totalSamples } = decoded;
      if (!totalSamples) {
        console.error("[soundSlicer] Clip has no audio samples.");
        await showError("This clip has no audio samples to edit.");
        return;
      }

      const samplesPerBucket = Math.max(1, Math.ceil(totalSamples / NUM_BUCKETS));
      const numBuckets = Math.ceil(totalSamples / samplesPerBucket);
      const peaks = buildPeaks(channels, totalSamples, samplesPerBucket, numBuckets);
      const preview = buildPreview(channels, totalSamples, sampleRate);
      const tmpDir =
        typeof ctx.environment.tempDirectory === "string" && ctx.environment.tempDirectory
          ? ctx.environment.tempDirectory
          : os.tmpdir();
      await fs.mkdir(tmpDir, { recursive: true });

      // 2. Open the waveform editor and wait for the user's chop contour.
      const html = editorHtml
        .replace("__PEAKS__", () => JSON.stringify(peaks))
        .replace("__PREVIEW__", () => JSON.stringify(preview))
        .replace("__CLIP_NAME__", () => JSON.stringify(clip.name || "audio clip"));
      const dialogPath = path.join(
        tmpDir,
        `soundSlicer-editor-${process.pid}-${Date.now()}-${Math.random()
          .toString(36)
          .slice(2)}.html`,
      );
      await fs.writeFile(dialogPath, html, "utf8");
      const url = pathToFileURL(dialogPath).toString();
      console.log(
        `[soundSlicer] opening dialog (${peaks.length} columns, ${html.length} char html file)`,
      );
      let raw: string;
      try {
        raw = await ctx.ui.showModalDialog(url, DIALOG_WIDTH, DIALOG_HEIGHT);
      } catch (dialogError) {
        console.error("[soundSlicer] dialog failed:", dialogError);
        await showError("Sound Slicer could not open the editor.\n\n" + errorMessage(dialogError));
        return;
      } finally {
        await fs.unlink(dialogPath).catch(() => undefined);
      }
      console.log(`[soundSlicer] dialog returned ${raw.length} chars`);

      let result: ChopResult;
      try {
        result = JSON.parse(raw) as ChopResult;
      } catch {
        return;
      }
      if (result.cancelled || !result.ceil || !result.floor) return;
      const ceil = result.ceil;
      const floor = result.floor;
      const shift = result.shift ?? Array.from({ length: numBuckets }, () => 0);
      const rawTilt = typeof result.tilt === "number" && Number.isFinite(result.tilt)
        ? result.tilt
        : 0;
      const tilt = Math.max(-numBuckets, Math.min(numBuckets, rawTilt));
      if (ceil.length !== numBuckets || floor.length !== numBuckets) {
        console.error("[soundSlicer] Chop data size mismatch; aborting.");
        return;
      }
      if (shift.length !== numBuckets) {
        console.error("[soundSlicer] Shift data size mismatch; aborting.");
        return;
      }
      if (!hasChopEdits(ceil, floor, shift, tilt)) {
        console.log("[soundSlicer] no slice applied; edit is neutral.");
        return;
      }

      const replacementSnap = source === "rendered" ? renderedClipSnapshot(snap) : snap;

      // 3-6. Apply, encode, import and swap, with progress feedback.
      await ctx.ui.withinProgressDialog("Sound Slicer", { progress: 0 }, async (update, signal) => {
        await update("Chopping waveform…", 20);
        applyChop(
          channels,
          totalSamples,
          samplesPerBucket,
          numBuckets,
          ceil,
          floor,
          shift,
          tilt,
        );
        if (signal.aborted) return;

        await update("Encoding audio…", 50);
        const wav = encodeWavFloat32(channels, sampleRate);
        const safe = (snap.name || "clip").replace(/[^a-z0-9_-]+/gi, "_").slice(0, 40);
        const tmpPath = path.join(tmpDir, `soundSlicer-${safe}-${Date.now()}.wav`);
        await fs.writeFile(tmpPath, wav);
        console.log("[soundSlicer] wrote scratch WAV:", tmpPath);
        if (signal.aborted) return;

        await update("Importing…", 70);
        const importedPath = await ctx.resources.importIntoProject(tmpPath);
        console.log("[soundSlicer] imported chopped WAV:", importedPath);
        await fs.unlink(tmpPath).catch(() => undefined);
        if (signal.aborted) return;

        // Once we start deleting/creating we run to completion to avoid leaving
        // an empty slot behind, so we stop honouring cancellation here.
        await update("Replacing clip…", 90);

        const loopSettings: ClipLoopSettings = {
          looping: replacementSnap.looping,
          startMarker: replacementSnap.startMarker,
          endMarker: replacementSnap.endMarker,
          loopStart: replacementSnap.looping ? replacementSnap.loopStart : replacementSnap.startMarker,
          loopEnd: replacementSnap.looping ? replacementSnap.loopEnd : replacementSnap.endMarker,
        };

        let newClip: AudioClip<"1.0.0"> | undefined;

        if (parent instanceof ClipSlot) {
          // Session clip: delete from the slot, then recreate in the same slot.
          await parent.deleteClip();
          newClip = await createSession(parent, importedPath, replacementSnap.warping, loopSettings);
        } else if (parent instanceof TakeLane) {
          // Arrangement clip living in a take lane: the owning track deletes it.
          const owner = parent.parent;
          if (owner instanceof Track) await owner.deleteClip(clip);
          newClip = await createTimeline(
            (a) => parent.createAudioClip(a),
            importedPath,
            replacementSnap,
            loopSettings,
          );
        } else if (parent instanceof AudioTrack) {
          // Arrangement clip owned directly by the track.
          await parent.deleteClip(clip);
          newClip = await createTimeline(
            (a) => parent.createAudioClip(a),
            importedPath,
            replacementSnap,
            loopSettings,
          );
        } else {
          console.error("[soundSlicer] Unsupported clip location; cannot replace it.");
          return;
        }

        // Restore the metadata Live can't infer from the imported file.
        if (newClip) {
          try {
            newClip.name = snap.name;
            newClip.color = snap.color;
            if (snap.warping) newClip.warpMode = snap.warpMode;
            console.log("[soundSlicer] replacement clip created.");
          } catch (e) {
            console.error("[soundSlicer] Could not restore clip metadata:", e);
          }
        }
      });
    })(args as Handle).catch((e) => console.error("[soundSlicer]", e)),
  );

  ctx.ui
    .registerContextMenuAction("AudioClip", "Sound Slicer…", "soundSlicer.chop")
    .then(() => console.log("[soundSlicer] context menu action registered"))
    .catch((e) => console.error("[soundSlicer] failed to register action:", e));

  console.log("[soundSlicer] activated");
}
