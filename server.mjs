import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const CACHE_DIR = path.join(__dirname, '.footprint-cache');
const EXIF_INDEX_FILE = path.join(CACHE_DIR, 'exif-index.json');
const BATCHES_DIR = path.join(__dirname, 'footprint-batches');
const STATE_FILE = path.join(__dirname, '.footprint-state.json');
const PORT = Number(process.env.PORT || 3456);
const MAX_EXIF_CACHE_ENTRIES = 60000;

const exifCache = new Map();
const batchMetaCache = new Map();
let exifCacheDirty = false;
let exifCacheSaveTimer = null;

const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.heic', '.heif', '.png', '.webp']);
const VIDEO_EXTS = new Set(['.mov', '.mp4', '.m4v', '.webm']);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
};

const inFlight = new Map();

// Semaphore to prevent spawning dozens of simultaneous magick/ffmpeg processes on external USB drives
const MAX_CONVERT_CONCURRENCY = 4;
let activeConversions = 0;
const conversionWaiters = [];

async function withConvertSlot(fn) {
  if (activeConversions >= MAX_CONVERT_CONCURRENCY) {
    await new Promise((resolve) => conversionWaiters.push(resolve));
  }
  activeConversions++;
  try {
    return await fn();
  } finally {
    activeConversions--;
    const next = conversionWaiters.shift();
    if (next) next();
  }
}

await fsp.mkdir(CACHE_DIR, { recursive: true });
await fsp.mkdir(BATCHES_DIR, { recursive: true });

// Load persistent EXIF/QuickTime GPS metadata index so re-scanning external hard drives is near-instant
try {
  const rawIdx = await fsp.readFile(EXIF_INDEX_FILE, 'utf-8');
  const parsedIdx = JSON.parse(rawIdx);
  if (parsedIdx && typeof parsedIdx === 'object') {
    for (const [k, v] of Object.entries(parsedIdx)) {
      exifCache.set(k, v);
    }
  }
} catch {
  // first run or empty cache
}

function scheduleExifCacheFlush() {
  exifCacheDirty = true;
  if (exifCacheSaveTimer) return;
  exifCacheSaveTimer = setTimeout(async () => {
    exifCacheSaveTimer = null;
    if (!exifCacheDirty) return;
    exifCacheDirty = false;
    try {
      // Trim oldest entries if index grows past limit
      while (exifCache.size > MAX_EXIF_CACHE_ENTRIES) {
        const firstKey = exifCache.keys().next().value;
        exifCache.delete(firstKey);
      }
      const obj = Object.fromEntries(exifCache.entries());
      const tmp = `${EXIF_INDEX_FILE}.tmp.${process.pid}`;
      await fsp.writeFile(tmp, JSON.stringify(obj), 'utf-8');
      await fsp.rename(tmp, EXIF_INDEX_FILE);
    } catch {
      // non-fatal cache persistence failure
    }
  }, 1200);
}

// ---------------------------------------------------------------------------
// Ultra-fast Header-Only Binary EXIF & QuickTime GPS Parsers (Zero Upload)
// ---------------------------------------------------------------------------

function parseTiffMetadata(buf, offset) {
  if (buf.length < offset + 8) return null;
  const b0 = buf[offset];
  const b1 = buf[offset + 1];
  let le;
  if (b0 === 0x49 && b1 === 0x49) le = true;       // 'II'
  else if (b0 === 0x4d && b1 === 0x4d) le = false; // 'MM'
  else return null;

  const u16 = (p) => (le ? buf.readUInt16LE(p) : buf.readUInt16BE(p));
  const u32 = (p) => (le ? buf.readUInt32LE(p) : buf.readUInt32BE(p));

  if (u16(offset + 2) !== 42) return null;
  const ifd0Off = u32(offset + 4);
  if (ifd0Off > 1000000 || offset + ifd0Off + 2 > buf.length) return null;

  const readIfd = (ifdOff) => {
    const start = offset + ifdOff;
    if (start + 2 > buf.length) return {};
    const count = u16(start);
    if (count > 250) return {};
    const tags = {};
    for (let i = 0; i < count; i++) {
      const e = start + 2 + i * 12;
      if (e + 12 > buf.length) break;
      const tag = u16(e);
      const typ = u16(e + 2);
      const cnt = u32(e + 4);
      tags[tag] = { typ, cnt, valPos: e + 8 };
    }
    return tags;
  };

  const readAscii = (entry) => {
    if (!entry) return '';
    let pos = entry.valPos;
    if (entry.cnt > 4) {
      const rel = u32(entry.valPos);
      pos = offset + rel;
    }
    if (pos < 0 || pos >= buf.length) return '';
    const end = Math.min(buf.length, pos + entry.cnt);
    return buf.subarray(pos, end).toString('ascii').replace(/\0.*$/, '').trim();
  };

  const readRationals = (entry) => {
    if (!entry) return null;
    const rel = u32(entry.valPos);
    const pos = offset + rel;
    if (pos + entry.cnt * 8 > buf.length) return null;
    const out = [];
    for (let i = 0; i < entry.cnt; i++) {
      const num = u32(pos + i * 8);
      const den = u32(pos + i * 8 + 4);
      out.push(den ? num / den : 0);
    }
    return out;
  };

  const readShorts = (entry) => {
    if (!entry) return [];
    if (entry.cnt === 1) return [u16(entry.valPos)];
    if (entry.cnt === 2) return [u16(entry.valPos), u16(entry.valPos + 2)];
    const rel = u32(entry.valPos);
    const pos = offset + rel;
    const n = Math.min(entry.cnt, 4);
    if (pos < 0 || pos + n * 2 > buf.length) return [];
    const out = [];
    for (let i = 0; i < n; i++) out.push(u16(pos + i * 2));
    return out;
  };

  const readLongOrShort = (entry) => {
    if (!entry) return null;
    if (entry.typ === 3) return u16(entry.valPos);
    if (entry.typ === 4) return u32(entry.valPos);
    return null;
  };

  const ifd0 = readIfd(ifd0Off);
  if (!ifd0[0x8825]) return null; // GPS IFD pointer

  const gpsOff = u32(ifd0[0x8825].valPos);
  const gps = readIfd(gpsOff);
  if (!gps[2] || !gps[4]) return null;

  const latRef = readAscii(gps[1]) || 'N';
  const lonRef = readAscii(gps[3]) || 'E';
  const latDms = readRationals(gps[2]);
  const lonDms = readRationals(gps[4]);
  if (!latDms || !lonDms || latDms.length < 3 || lonDms.length < 3) return null;

  let lat = latDms[0] + latDms[1] / 60 + latDms[2] / 3600;
  let lng = lonDms[0] + lonDms[1] / 60 + lonDms[2] / 3600;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (latRef === 'S') lat = -lat;
  if (lonRef === 'W') lng = -lng;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return null;

  let dateTaken = readAscii(ifd0[0x0132]);
  let lensModel = '';
  let focalLen35mm = null;
  let fNumber = null;
  let customRendered = null;
  let subjectArea = null;
  let pixelWidth = null;
  let pixelHeight = null;

  if (ifd0[0x8769]) {
    const exifOff = u32(ifd0[0x8769].valPos);
    const exif = readIfd(exifOff);
    const orig = readAscii(exif[0x9003]);
    if (orig) dateTaken = orig;
    lensModel = readAscii(exif[0xa434]) || '';
    focalLen35mm = readLongOrShort(exif[0xa405]);
    customRendered = readLongOrShort(exif[0xa401]);
    pixelWidth = readLongOrShort(exif[0xa002]);
    pixelHeight = readLongOrShort(exif[0xa003]);
    const fnArr = readRationals(exif[0x829d]);
    if (fnArr && fnArr.length > 0 && Number.isFinite(fnArr[0])) {
      fNumber = Math.round(fnArr[0] * 100) / 100;
    }
    const sa = readShorts(exif[0x9214]);
    if (sa.length >= 4) subjectArea = sa;
  }

  let altitude = null;
  if (gps[6]) {
    const altArr = readRationals(gps[6]);
    if (altArr && altArr.length > 0 && Number.isFinite(altArr[0])) {
      altitude = Math.round(altArr[0] * 10) / 10;
    }
  }

  const camera = readAscii(ifd0[0x0110]) || readAscii(ifd0[0x010f]) || '';
  const orientation = ifd0[0x0112] ? u16(ifd0[0x0112].valPos) : 1;

  return {
    lat: Math.round(lat * 1e6) / 1e6,
    lng: Math.round(lng * 1e6) / 1e6,
    altitude,
    dateTaken: normalizeExifDate(dateTaken),
    camera,
    orientation,
    lensModel,
    focalLen35mm,
    fNumber,
    customRendered,
    subjectArea,
    pixelWidth,
    pixelHeight,
  };
}

function classifyPhotoFromExif(meta, fileSize = 0) {
  const lens = (meta.lensModel || '').toLowerCase();
  const isFrontCamera = /(front|truedepth|selfie|facetime)/i.test(lens);
  const isRearCamera = /(back|rear)/i.test(lens) && !isFrontCamera;
  const isPortraitMode = meta.customRendered === 7 || meta.customRendered === 8;
  const isRotatedVertical = meta.orientation === 6 || meta.orientation === 8;
  const isVertical =
    isRotatedVertical ||
    (meta.pixelWidth && meta.pixelHeight && meta.pixelHeight > meta.pixelWidth);

  let hasFaceBox = false;
  let hasWideSceneBox = false;
  if (Array.isArray(meta.subjectArea) && meta.subjectArea.length >= 4) {
    const sw = meta.subjectArea[2];
    const sh = meta.subjectArea[3];
    if (sw > 0 && sh > 0) {
      const ratio = sw / sh;
      const baseW = meta.pixelWidth || 4032;
      const relW = sw / baseW;
      // Apple writes a compact 1:1 square SubjectArea when locking onto a face/subject
      if (ratio >= 0.82 && ratio <= 1.22 && relW <= 0.36 && sw >= 100) {
        hasFaceBox = true;
      }
      // Apple writes a wide ~5:3 scene metering SubjectArea for landscapes & cityscapes
      if (ratio >= 1.35 && relW >= 0.38) {
        hasWideSceneBox = true;
      }
    }
  }

  let selfieScore = 0;
  if (isFrontCamera) selfieScore += 100;
  if (isPortraitMode) selfieScore += 55;
  if (hasFaceBox) selfieScore += 36;
  if (isVertical) selfieScore += 12;
  if (meta.fNumber && meta.fNumber <= 2.0) selfieScore += 8;

  let cityscapeScore = 0;
  if (isRearCamera) cityscapeScore += 60;
  else if (!isFrontCamera) cityscapeScore += 30;
  if (meta.focalLen35mm && meta.focalLen35mm >= 12 && meta.focalLen35mm <= 28) {
    cityscapeScore += meta.focalLen35mm <= 18 ? 34 : 26;
  }
  if (hasWideSceneBox) cityscapeScore += 28;
  if (!isVertical) cityscapeScore += 14;
  // Rich outdoor architectural scenes generally compress to higher byte size than blank frames
  cityscapeScore += Math.min(12, Math.round((fileSize / (1024 * 1024)) * 3));
  if (isFrontCamera) cityscapeScore -= 65;
  if (isPortraitMode) cityscapeScore -= 25;

  let photoRole = 'cityscape';
  let roleReason = '後置風景構圖';
  if (isFrontCamera) {
    photoRole = 'selfie';
    roleReason = '前置自拍鏡頭';
  } else if (isPortraitMode) {
    photoRole = 'portrait';
    roleReason = '人像景深模式';
  } else if (hasFaceBox && !hasWideSceneBox) {
    photoRole = 'portrait';
    roleReason = '人物／主體對焦';
  } else if (meta.focalLen35mm && meta.focalLen35mm <= 18) {
    roleReason = `${meta.focalLen35mm}mm 超廣角城市`;
  } else if (meta.focalLen35mm && meta.focalLen35mm <= 28) {
    roleReason = `${meta.focalLen35mm}mm 廣角街景`;
  }

  return {
    photoRole,
    selfieScore,
    cityscapeScore,
    roleReason,
    lensModel: meta.lensModel || '',
    focalLen35mm: meta.focalLen35mm ?? null,
  };
}

function normalizeExifDate(str) {
  if (!str) return null;
  // "2026:11:16 05:44:09" -> "2026-11-16T05:44:09"
  const m = str.match(/^(\d{4})[:\-](\d{2})[:\-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}`;
  return str;
}

async function scanImageHeader(filePath, fileSize) {
  const HEADER_BYTES = Math.min(fileSize, 262144); // Read ONLY first 256 KB
  const fh = await fsp.open(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(HEADER_BYTES);
    const { bytesRead } = await fh.read(buf, 0, HEADER_BYTES, 0);
    const slice = buf.subarray(0, bytesRead);

    // Scan for Big-Endian or Little-Endian TIFF headers inside JPEG APP1 / HEIC Exif
    const signatures = [Buffer.from([0x4d, 0x4d, 0x00, 0x2a]), Buffer.from([0x49, 0x49, 0x2a, 0x00])];
    let parsed = null;
    for (const sig of signatures) {
      let idx = 0;
      while ((idx = slice.indexOf(sig, idx)) !== -1) {
        parsed = parseTiffMetadata(slice, idx);
        if (parsed) break;
        idx += 4;
      }
      if (parsed) break;
    }

    return {
      bytesRead,
      ...(parsed || { lat: null, lng: null, dateTaken: null, camera: '', orientation: 1 }),
    };
  } finally {
    await fh.close();
  }
}

function parseQuickTimeBuffer(buf) {
  const text = buf.toString('latin1');
  let lat = null;
  let lng = null;

  // ISO6709 pattern: +35.5071+138.7452/ or +35.5071+138.7452+832.1/
  const isoRegex = /([+-]\d{1,2}\.\d{3,})([+-]\d{1,3}\.\d{3,})(?:[+-]\d+(?:\.\d+)?)?\//g;
  let m;
  while ((m = isoRegex.exec(text)) !== null) {
    const la = parseFloat(m[1]);
    const lo = parseFloat(m[2]);
    if (Number.isFinite(la) && Number.isFinite(lo) && Math.abs(la) <= 90 && Math.abs(lo) <= 180 && (la !== 0 || lo !== 0)) {
      lat = Math.round(la * 1e6) / 1e6;
      lng = Math.round(lo * 1e6) / 1e6;
      break;
    }
  }

  let dateTaken = null;
  const dtMatch = text.match(/(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})/);
  if (dtMatch) dateTaken = dtMatch[1];

  let camera = '';
  const camMatch = text.match(/(iPhone [A-Za-z0-9 ]{1,18}|Pixel [A-Za-z0-9 ]{1,14}|DJI [A-Za-z0-9 ]{1,18}|GoPro [A-Za-z0-9 ]{1,14})/);
  if (camMatch) camera = camMatch[1].trim();

  // Parse mvhd box for duration
  let duration = null;
  const mvhdIdx = buf.indexOf(Buffer.from('mvhd', 'ascii'));
  if (mvhdIdx !== -1 && mvhdIdx + 24 < buf.length) {
    const version = buf[mvhdIdx + 4];
    if (version === 0 && mvhdIdx + 24 <= buf.length) {
      const timescale = buf.readUInt32BE(mvhdIdx + 16);
      const durUnits = buf.readUInt32BE(mvhdIdx + 20);
      if (timescale > 0 && durUnits > 0) {
        duration = Math.round((durUnits / timescale) * 10) / 10;
      }
    } else if (version === 1 && mvhdIdx + 36 <= buf.length) {
      const timescale = buf.readUInt32BE(mvhdIdx + 24);
      const durUnits = Number(buf.readBigUInt64BE(mvhdIdx + 28));
      if (timescale > 0 && durUnits > 0) {
        duration = Math.round((durUnits / timescale) * 10) / 10;
      }
    }
  }

  return { lat, lng, dateTaken, camera, duration };
}

async function scanVideoHeader(filePath, fileSize) {
  const HEAD_SIZE = Math.min(fileSize, 262144);
  const TAIL_SIZE = Math.min(Math.max(0, fileSize - HEAD_SIZE), 1048576); // Up to 1 MB tail for long 4K MOV moov atoms
  const fh = await fsp.open(filePath, 'r');
  let bytesRead = 0;
  try {
    const headBuf = Buffer.allocUnsafe(HEAD_SIZE);
    const h = await fh.read(headBuf, 0, HEAD_SIZE, 0);
    bytesRead += h.bytesRead;

    let tailBuf = Buffer.alloc(0);
    if (TAIL_SIZE > 0) {
      tailBuf = Buffer.allocUnsafe(TAIL_SIZE);
      const t = await fh.read(tailBuf, 0, TAIL_SIZE, fileSize - TAIL_SIZE);
      bytesRead += t.bytesRead;
      tailBuf = tailBuf.subarray(0, t.bytesRead);
    }

    const tailMeta = parseQuickTimeBuffer(tailBuf);
    const headMeta = parseQuickTimeBuffer(headBuf.subarray(0, h.bytesRead));

    let lat = tailMeta.lat ?? headMeta.lat;
    let lng = tailMeta.lng ?? headMeta.lng;
    let dateTaken = tailMeta.dateTaken || headMeta.dateTaken;
    let camera = tailMeta.camera || headMeta.camera;
    let duration = tailMeta.duration ?? headMeta.duration;

    // Fallback to ffprobe ONLY if fast head/tail slice missed GPS (guarded by convert semaphore + 6s timeout)
    if (lat === null || lng === null) {
      try {
        const { stdout } = await withConvertSlot(() =>
          execFileAsync(
            'ffprobe',
            [
              '-v', 'quiet',
              '-print_format', 'json',
              '-show_format',
              filePath,
            ],
            { timeout: 6000 }
          )
        );
        const data = JSON.parse(stdout);
        const tags = data?.format?.tags || {};
        const loc = tags['com.apple.quicktime.location.ISO6709'] || tags.location || '';
        const m = loc.match(/([+-]\d{1,2}\.\d+)([+-]\d{1,3}\.\d+)/);
        if (m) {
          lat = Math.round(parseFloat(m[1]) * 1e6) / 1e6;
          lng = Math.round(parseFloat(m[2]) * 1e6) / 1e6;
        }
        if (!dateTaken && (tags['com.apple.quicktime.creationdate'] || tags.creation_time)) {
          dateTaken = normalizeExifDate(tags['com.apple.quicktime.creationdate'] || tags.creation_time);
        }
        if (!duration && data?.format?.duration) {
          duration = Math.round(parseFloat(data.format.duration) * 10) / 10;
        }
        if (!camera && tags['com.apple.quicktime.model']) {
          camera = tags['com.apple.quicktime.model'];
        }
      } catch {
        // Ignore if ffprobe unavailable
      }
    }

    return { bytesRead, lat, lng, dateTaken, camera, duration };
  } finally {
    await fh.close();
  }
}

const SKIP_DIRS = new Set([
  'public',
  'node_modules',
  '.footprint-cache',
  '.git',
  '__MACOSX',
  '.Spotlight-V100',
  '.Trashes',
  '.fseventsd',
  '.TemporaryItems',
  '$RECYCLE.BIN',
  'System Volume Information',
]);

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const workers = Array.from({ length: Math.min(limit, Math.max(1, items.length)) }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

const SYSTEM_VOLUMES = new Set(['Recovery', 'Preboot', 'VM', 'Update', 'Macintosh HD', 'Macintosh HD - Data']);

async function listMountedVolumes() {
  if (process.platform === 'win32') {
    const volumes = [];
    for (let code = 68; code <= 90; code++) {
      const letter = String.fromCharCode(code);
      const fullPath = `${letter}:\\`;
      try {
        await fsp.access(fullPath);
        volumes.push({ name: `${letter}:`, fullPath, isSystem: false, accessible: true, error: '' });
      } catch {
        // drive letter not mounted
      }
    }
    return { volumes, accessible: true };
  }

  if (process.platform !== 'darwin') {
    const user = os.userInfo().username || '';
    const mountRoots = [
      user ? `/media/${user}` : '',
      user ? `/run/media/${user}` : '',
      '/mnt',
    ].filter(Boolean);
    const volumes = [];
    const seen = new Set();
    for (const root of mountRoots) {
      let entries;
      try {
        entries = await fsp.readdir(root, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith('.')) continue;
        const fullPath = path.join(root, e.name);
        if (seen.has(fullPath)) continue;
        seen.add(fullPath);
        let accessible = false;
        let error = '';
        try {
          await fsp.readdir(fullPath);
          accessible = true;
        } catch (err) {
          error = err.code || err.message;
        }
        volumes.push({ name: e.name, fullPath, isSystem: false, accessible, error });
      }
    }
    return { volumes, accessible: true };
  }

  const volumesDir = '/Volumes';
  try {
    const entries = await fsp.readdir(volumesDir, { withFileTypes: true });
    const volumes = [];
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name.startsWith('com.apple.')) continue;
      const fullPath = path.join(volumesDir, e.name);
      let isSystem = SYSTEM_VOLUMES.has(e.name);
      let accessible = false;
      let error = '';
      try {
        const real = await fsp.realpath(fullPath);
        if (real === '/') isSystem = true;
        await fsp.readdir(fullPath);
        accessible = true;
      } catch (err) {
        error = err.code || err.message;
      }
      volumes.push({
        name: e.name,
        fullPath,
        isSystem,
        accessible,
        error,
      });
    }
    // External drives first, system volumes last
    volumes.sort((a, b) => Number(a.isSystem) - Number(b.isSystem) || a.name.localeCompare(b.name));
    return { volumes, accessible: true };
  } catch (err) {
    return { volumes: [], accessible: false, error: err.code || err.message };
  }
}

function isSupportedMediaName(name) {
  if (!name || name.startsWith('.')) return false;
  const ext = path.extname(name).toLowerCase();
  return IMAGE_EXTS.has(ext) || VIDEO_EXTS.has(ext);
}

async function collectMediaFiles(rootDir, { recursive = false, maxDepth = 4 } = {}) {
  const results = [];

  async function walk(currentDir, depth) {
    let entries;
    try {
      entries = await fsp.readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isFile() && isSupportedMediaName(entry.name)) {
        results.push({ fullPath, name: entry.name });
      } else if (recursive && entry.isDirectory() && depth < maxDepth && !SKIP_DIRS.has(entry.name)) {
        await walk(fullPath, depth + 1);
      }
    }
  }

  await walk(rootDir, 0);
  results.sort((a, b) => a.fullPath.localeCompare(b.fullPath));
  return results;
}

async function countMediaRecursive(dirPath, maxDepth = 3, cap = 500) {
  let count = 0;
  let childFolders = 0;
  let capped = false;
  async function walk(cur, depth) {
    if (count >= cap) {
      capped = true;
      return;
    }
    let entries;
    try {
      entries = await fsp.readdir(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (count >= cap) {
        capped = true;
        return;
      }
      if (e.name.startsWith('.')) continue;
      if (e.isFile() && isSupportedMediaName(e.name)) {
        count++;
      } else if (e.isDirectory() && !SKIP_DIRS.has(e.name)) {
        if (depth === 0) childFolders++;
        if (depth < maxDepth) {
          await walk(path.join(cur, e.name), depth + 1);
        }
      }
    }
  }
  await walk(dirPath, 0);
  return { count, childFolders, capped };
}

async function resolveDroppedFolderPath({ folderName, sampleChildren = [], hintDir = '' }) {
  if (!folderName) return null;
  const targetName = String(folderName).trim();
  const sampleSet = new Set(
    (Array.isArray(sampleChildren) ? sampleChildren : []).map((s) => String(s)).filter(Boolean)
  );

  // Build prioritized search roots: current dir, parent dir, mounted external volumes, workspace, user home subdirs
  const roots = [];
  const addRoot = (p, maxDepth) => {
    if (!p) return;
    const resolved = path.resolve(p);
    if (!roots.some((r) => r.dir === resolved)) {
      roots.push({ dir: resolved, maxDepth });
    }
  };

  if (hintDir) {
    addRoot(hintDir, 3);
    addRoot(path.dirname(path.resolve(hintDir)), 2);
  }
  addRoot(__dirname, 3);
  addRoot(path.dirname(__dirname), 2);

  try {
    const volRes = await listMountedVolumes();
    for (const v of volRes.volumes) {
      if (!v.isSystem && v.accessible) {
        addRoot(v.fullPath, 4);
      }
    }
  } catch {
    // ignore
  }

  const homeDir = os.homedir() || '';
  if (homeDir) {
    for (const sub of ['Desktop', 'Pictures', 'Downloads', 'Documents', 'Sites', 'Movies']) {
      addRoot(path.join(homeDir, sub), 3);
    }
  }

  let bestCandidate = null;
  let bestScore = -1;
  const visited = new Set();
  const deadline = Date.now() + 2500; // hard 2.5s cap so huge external drives stay snappy

  async function scoreMatch(candidatePath) {
    let score = 1;
    if (sampleSet.size > 0) {
      try {
        const names = await fsp.readdir(candidatePath);
        let overlap = 0;
        for (const n of names) {
          if (sampleSet.has(n)) overlap++;
        }
        score += overlap * 10;
      } catch {
        return -1;
      }
    }
    return score;
  }

  async function searchTree(rootDir, maxDepth) {
    const queue = [{ dir: rootDir, depth: 0 }];
    while (queue.length > 0 && Date.now() < deadline) {
      const { dir, depth } = queue.shift();
      if (visited.has(dir)) continue;
      visited.add(dir);

      if (path.basename(dir) === targetName) {
        const sc = await scoreMatch(dir);
        if (sc > bestScore) {
          bestScore = sc;
          bestCandidate = dir;
          if (sampleSet.size > 0 && sc >= 1 + Math.min(3, sampleSet.size) * 10) {
            return true; // exact high-confidence match found!
          }
        }
      }

      if (depth >= maxDepth) continue;
      let entries;
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
        const full = path.join(dir, e.name);
        if (e.name === targetName) {
          const sc = await scoreMatch(full);
          if (sc > bestScore) {
            bestScore = sc;
            bestCandidate = full;
            if (sampleSet.size > 0 && sc >= 1 + Math.min(3, sampleSet.size) * 10) {
              return true;
            }
          }
        }
        if (depth + 1 < maxDepth) {
          queue.push({ dir: full, depth: depth + 1 });
        }
      }
    }
    return false;
  }

  for (const r of roots) {
    if (Date.now() >= deadline) break;
    const exact = await searchTree(r.dir, r.maxDepth);
    if (exact) break;
  }

  return bestCandidate;
}

async function summarizeBatchJsonFile(fullPath, stat) {
  const key = `${fullPath}:${stat.size}:${stat.mtimeMs}`;
  if (batchMetaCache.has(key)) return batchMetaCache.get(key);
  let meta = { batchName: '', spotCount: null, mediaCount: null, regions: [] };
  try {
    if (stat.size <= 40 * 1024 * 1024) {
      const text = await fsp.readFile(fullPath, 'utf-8');
      const parsed = JSON.parse(text);
      if (parsed && Array.isArray(parsed.spots)) {
        const regions = Array.from(new Set(parsed.spots.map((s) => s.region).filter(Boolean))).slice(0, 4);
        const mediaCount = Array.isArray(parsed.media)
          ? parsed.media.length
          : parsed.spots.reduce((sum, sp) => sum + (Array.isArray(sp.mediaIds) ? sp.mediaIds.length : Array.isArray(sp.media) ? sp.media.length : 0), 0);
        meta = {
          batchName: parsed.batchName || '',
          spotCount: parsed.spots.length,
          mediaCount,
          regions,
        };
      }
    }
  } catch {
    // ignore malformed json
  }
  if (batchMetaCache.size > 300) {
    const first = batchMetaCache.keys().next().value;
    batchMetaCache.delete(first);
  }
  batchMetaCache.set(key, meta);
  return meta;
}

async function isFootprintJsonHeader(fullPath) {
  let fh;
  try {
    fh = await fsp.open(fullPath, 'r');
    const buf = Buffer.allocUnsafe(256);
    const { bytesRead } = await fh.read(buf, 0, 256, 0);
    const head = buf.subarray(0, bytesRead).toString('utf-8');
    return /"schemaVersion"\s*:|"batchName"\s*:|"spots"\s*:/i.test(head);
  } catch {
    return false;
  } finally {
    await fh?.close().catch(() => {});
  }
}

async function listBatchJsonFiles(customDir = '') {
  const dirsToScan = [];
  if (customDir) {
    dirsToScan.push({ dir: path.resolve(customDir), tag: path.basename(path.resolve(customDir)) || '指定目錄' });
  } else {
    dirsToScan.push({ dir: BATCHES_DIR, tag: '專案批次庫' });
    dirsToScan.push({ dir: __dirname, tag: '專案目錄' });
    const home = os.homedir() || '';
    if (home) {
      dirsToScan.push({ dir: path.join(home, 'Downloads'), tag: '下載項目' });
      dirsToScan.push({ dir: path.join(home, 'Desktop'), tag: '桌面' });
    }
  }

  const seenPaths = new Set();
  const seenNameSize = new Set();
  const candidates = [];

  for (const { dir, tag } of dirsToScan) {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isFile() || e.name.startsWith('.') || !e.name.toLowerCase().endsWith('.json')) continue;
      if (e.name === 'package.json' || e.name === 'package-lock.json' || e.name === 'tsconfig.json') continue;

      const fullPath = path.join(dir, e.name);
      if (seenPaths.has(fullPath)) continue;

      // In Downloads / Desktop, include footprint-named JSONs OR any JSON whose first 256 bytes match our batch schema
      const isGeneralDir = tag === '下載項目' || tag === '桌面';
      if (isGeneralDir && !/足跡|footprint|batch/i.test(e.name)) {
        const matchesHeader = await isFootprintJsonHeader(fullPath);
        if (!matchesHeader) continue;
      }

      seenPaths.add(fullPath);

      try {
        const st = await fsp.stat(fullPath);
        // Deduplicate exact copy between 專案批次庫 and 下載項目 (same filename & byte size -> prefer 專案批次庫)
        const dedupKey = `${e.name}:${st.size}`;
        if (!customDir && seenNameSize.has(dedupKey)) continue;
        seenNameSize.add(dedupKey);
        candidates.push({ name: e.name, fullPath, folderTag: tag, stat: st });
      } catch {
        // ignore unreadable
      }
    }
  }

  const files = await mapWithConcurrency(candidates, 6, async (c) => {
    const meta = await summarizeBatchJsonFile(c.fullPath, c.stat);
    return {
      name: c.name,
      fullPath: c.fullPath,
      folderTag: c.folderTag,
      size: c.stat.size,
      mtimeMs: c.stat.mtimeMs,
      batchName: meta.batchName,
      spotCount: meta.spotCount,
      mediaCount: meta.mediaCount,
      regions: meta.regions,
    };
  });

  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return {
    batchesDir: BATCHES_DIR,
    searchDir: customDir ? path.resolve(customDir) : '',
    files,
  };
}

function haversineKmServer(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

function createDiskPathChecker() {
  const dirExistsCache = new Map();
  const checkDirAvailable = async (dir) => {
    if (!dir || typeof dir !== 'string') return false;
    const resolved = path.resolve(dir);
    if (dirExistsCache.has(resolved)) return dirExistsCache.get(resolved);
    try {
      const st = await fsp.stat(resolved);
      const ok = st.isDirectory();
      dirExistsCache.set(resolved, ok);
      return ok;
    } catch {
      dirExistsCache.set(resolved, false);
      return false;
    }
  };
  const checkFileAvailable = async (fp) => {
    if (!fp || typeof fp !== 'string') return false;
    const dir = path.dirname(fp);
    if (dirExistsCache.get(dir) === false) return false;
    try {
      await fsp.access(fp);
      dirExistsCache.set(dir, true);
      return true;
    } catch {
      await checkDirAvailable(dir);
      return false;
    }
  };
  return { checkDirAvailable, checkFileAvailable };
}

async function readBatchJsonFilesFromPaths(paths = []) {
  const { checkDirAvailable, checkFileAvailable } = createDiskPathChecker();

  const loaded = [];
  for (const p of paths) {
    if (!p || typeof p !== 'string') continue;
    const resolved = path.resolve(p);
    if (!resolved.toLowerCase().endsWith('.json')) continue;
    try {
      const text = await fsp.readFile(resolved, 'utf-8');
      const data = JSON.parse(text);
      if (data && typeof data === 'object') {
        if (Array.isArray(data.media)) {
          await mapWithConcurrency(data.media, 16, async (m) => {
            if (m && m.filePath) {
              m._diskAvailable = await checkFileAvailable(m.filePath);
            }
          });
        }
        if (Array.isArray(data.candidateMedia)) {
          await mapWithConcurrency(data.candidateMedia, 16, async (c) => {
            if (c && c.filePath) {
              c._diskAvailable = await checkFileAvailable(c.filePath);
            }
          });
        }
        if (Array.isArray(data.spots)) {
          for (const sp of data.spots) {
            if (sp && Array.isArray(sp.candidatePool) && sp.candidatePool.length > 0) {
              await mapWithConcurrency(sp.candidatePool, 16, async (c) => {
                if (c && c.filePath) {
                  c._diskAvailable = await checkFileAvailable(c.filePath);
                }
              });
            }
          }
        }
        const candidateDirs = new Set();
        if (Array.isArray(data.sourceDirectories)) {
          for (const d of data.sourceDirectories) {
            if (d && typeof d === 'string') candidateDirs.add(path.resolve(d));
          }
        }
        if (data.sourceDirectory && typeof data.sourceDirectory === 'string') {
          candidateDirs.add(path.resolve(data.sourceDirectory));
        }
        if (Array.isArray(data.spots)) {
          for (const sp of data.spots) {
            if (Array.isArray(sp?.sourceDirs)) {
              for (const d of sp.sourceDirs) {
                if (d && typeof d === 'string') candidateDirs.add(path.resolve(d));
              }
            }
          }
        }
        const availableSourceDirs = [];
        for (const d of candidateDirs) {
          if (await checkDirAvailable(d)) availableSourceDirs.push(d);
        }
        data._availableSourceDirs = availableSourceDirs;
      }
      loaded.push({ name: path.basename(resolved), fullPath: resolved, data });
    } catch (err) {
      loaded.push({ name: path.basename(resolved), fullPath: resolved, error: err.message });
    }
  }
  return loaded;
}

async function checkPathsAvailability(filePaths = [], directories = []) {
  const { checkDirAvailable, checkFileAvailable } = createDiskPathChecker();
  const availableFiles = {};
  const uniqueFiles = Array.from(new Set((filePaths || []).filter((f) => typeof f === 'string' && f.trim())));
  await mapWithConcurrency(uniqueFiles, 16, async (fp) => {
    availableFiles[fp] = await checkFileAvailable(fp);
  });
  const availableDirs = [];
  const uniqueDirs = Array.from(new Set((directories || []).filter((d) => typeof d === 'string' && d.trim())));
  for (const d of uniqueDirs) {
    const resolved = path.resolve(d);
    if (await checkDirAvailable(resolved)) availableDirs.push(resolved);
  }
  return { availableFiles, availableDirs };
}

async function pickNativeFolderMac(defaultDir = '') {
  if (process.platform !== 'darwin') {
    return { ok: false, fallbackToBrowser: true, error: 'Non-macOS platform' };
  }
  let startDir = os.homedir() || __dirname;
  if (defaultDir) {
    const candidate = path.resolve(defaultDir);
    try {
      const st = await fsp.stat(candidate);
      if (st.isDirectory()) startDir = candidate;
    } catch {
      // fall back to HOME / /Volumes
    }
  }
  const scriptLines = [
    'on run argv',
    '  set startFolder to POSIX file (item 1 of argv)',
    '  tell me to activate',
    '  set chosenFolder to choose folder with prompt "請選擇原照片存放的資料夾（連接後即可使用「換一張」）" default location startFolder',
    '  return POSIX path of chosenFolder',
    'end run',
  ];
  const args = [];
  for (const line of scriptLines) {
    args.push('-e', line);
  }
  args.push('--', startDir);

  try {
    const { stdout } = await execFileAsync('osascript', args, { timeout: 180000 });
    const picked = stdout.trim().replace(/\/+$/, '') || '/';
    return { ok: true, cancelled: false, path: picked };
  } catch (err) {
    const msg = `${err?.stderr || ''} ${err?.message || ''}`;
    if (/-128|User canceled|使用者已取消/i.test(msg)) {
      return { ok: true, cancelled: true, path: '' };
    }
    return { ok: false, fallbackToBrowser: true, error: msg.trim() };
  }
}

async function relinkCandidatesFromDirectories({
  directories = [],
  spots = [],
  existingMedia = [],
  radiusKm = 15,
} = {}) {
  const startHr = process.hrtime.bigint();
  const validSpots = (spots || []).filter(
    (s) => s && s.id && typeof s.lat === 'number' && typeof s.lng === 'number'
  );
  const maxDistKm = Math.max(15, Math.min(80, Number(radiusKm) || 15));

  const validDirs = [];
  const seenDir = new Set();
  for (const raw of directories || []) {
    if (!raw || typeof raw !== 'string') continue;
    const resolved = path.resolve(raw.trim());
    if (seenDir.has(resolved)) continue;
    try {
      const st = await fsp.stat(resolved);
      if (st.isDirectory()) {
        seenDir.add(resolved);
        validDirs.push(resolved);
      }
    } catch {
      // directory not mounted / missing
    }
  }

  if (validDirs.length === 0 || validSpots.length === 0) {
    return {
      ok: true,
      scannedDirs: validDirs,
      scannedCount: 0,
      matchedCandidateCount: 0,
      matchedSpotCount: 0,
      relinkedActiveCount: 0,
      matchedBySpotId: {},
      relinkedActiveById: {},
      elapsedMs: 0,
    };
  }

  // Index active media of the target spots so we can both relink their disk filePath AND avoid duplicating them into candidatePool
  const targetActiveMediaById = new Map();
  const existingById = new Set();
  const existingByPath = new Set();
  const existingByNameSize = new Map();
  const existingByName = new Map();
  const targetSpotActiveSet = new Set();
  for (const sp of validSpots) {
    for (const id of sp.activeMediaIds || []) targetSpotActiveSet.add(id);
  }
  const scopedExisting =
    targetSpotActiveSet.size > 0
      ? (existingMedia || []).filter((m) => m && targetSpotActiveSet.has(m.id))
      : existingMedia || [];

  for (const m of scopedExisting) {
    if (!m || !m.id) continue;
    targetActiveMediaById.set(m.id, m);
    existingById.add(m.id);
    if (m.filePath) existingByPath.add(path.resolve(m.filePath));
    const lowerName = String(m.name || '').toLowerCase();
    if (lowerName) {
      if (m.size) {
        const key = `${lowerName}:${m.size}`;
        if (!existingByNameSize.has(key)) existingByNameSize.set(key, []);
        existingByNameSize.get(key).push(m);
      }
      if (!existingByName.has(lowerName)) existingByName.set(lowerName, []);
      existingByName.get(lowerName).push(m);
    }
  }

  const scannedByPath = new Map();
  for (const dir of validDirs) {
    const scanRes = await scanDirectory(dir, { recursive: true });
    for (const item of scanRes.items || []) {
      if (item && item.filePath && !scannedByPath.has(item.filePath)) {
        scannedByPath.set(item.filePath, item);
      }
    }
  }

  const matchedBySpotId = {};
  const relinkedActiveById = {};
  let matchedCandidateCount = 0;
  let relinkedActiveCount = 0;

  for (const item of scannedByPath.values()) {
    const resolvedFp = path.resolve(item.filePath);
    const lowerName = String(item.name || '').toLowerCase();

    // Check if this disk item corresponds to an already-active media item (relink its path & skip duplicating into candidates)
    let matchedExisting = null;
    if (existingById.has(item.id) || existingByPath.has(resolvedFp)) {
      matchedExisting = { alreadyLinked: true };
    } else if (lowerName && item.size && existingByNameSize.has(`${lowerName}:${item.size}`)) {
      matchedExisting = existingByNameSize.get(`${lowerName}:${item.size}`)[0];
    } else if (lowerName && existingByName.has(lowerName)) {
      const sameNames = existingByName.get(lowerName);
      matchedExisting =
        sameNames.find(
          (em) =>
            typeof em.lat === 'number' &&
            typeof em.lng === 'number' &&
            typeof item.lat === 'number' &&
            typeof item.lng === 'number' &&
            haversineKmServer(em.lat, em.lng, item.lat, item.lng) <= 0.5
        ) || (sameNames.length === 1 && !sameNames[0].filePath ? sameNames[0] : null);
    }

    if (matchedExisting) {
      if (!matchedExisting.alreadyLinked && matchedExisting.id && !relinkedActiveById[matchedExisting.id]) {
        relinkedActiveById[matchedExisting.id] = {
          filePath: item.filePath,
          subFolder: item.subFolder || '',
          thumbUrl: item.thumbUrl,
          fullUrl: item.fullUrl,
          photoRole: item.photoRole,
          selfieScore: item.selfieScore,
          cityscapeScore: item.cityscapeScore,
          roleReason: item.roleReason,
          _diskAvailable: true,
        };
        relinkedActiveCount++;
      }
      continue;
    }

    // Only photos with valid GPS become swap candidates for nearest spot within radius
    if (item.type !== 'photo' || typeof item.lat !== 'number' || typeof item.lng !== 'number') continue;

    let nearestSpot = null;
    let nearestDist = Infinity;
    for (const sp of validSpots) {
      const dist = haversineKmServer(sp.lat, sp.lng, item.lat, item.lng);
      if (dist <= maxDistKm && dist < nearestDist) {
        nearestDist = dist;
        nearestSpot = sp;
      }
    }

    if (!nearestSpot) continue;
    if (!matchedBySpotId[nearestSpot.id]) matchedBySpotId[nearestSpot.id] = [];
    matchedBySpotId[nearestSpot.id].push({
      ...item,
      sourceKind: 'batch-candidate-disk',
      _diskAvailable: true,
    });
    matchedCandidateCount++;
  }

  const elapsedMs = Math.max(1, Math.round(Number(process.hrtime.bigint() - startHr) / 1e6));
  return {
    ok: true,
    scannedDirs: validDirs,
    scannedCount: scannedByPath.size,
    matchedCandidateCount,
    matchedSpotCount: Object.keys(matchedBySpotId).length,
    relinkedActiveCount,
    matchedBySpotId,
    relinkedActiveById,
    elapsedMs,
  };
}

async function pickNativeJsonFilesMac(defaultDir = '') {
  if (process.platform !== 'darwin') {
    return { ok: false, fallbackToBrowser: true, error: 'Non-macOS platform' };
  }
  let startDir = BATCHES_DIR;
  if (defaultDir) {
    const candidate = path.resolve(defaultDir);
    try {
      const st = await fsp.stat(candidate);
      if (st.isDirectory()) startDir = candidate;
    } catch {
      // fall back to BATCHES_DIR
    }
  }
  await fsp.mkdir(startDir, { recursive: true }).catch(() => {});

  const scriptLines = [
    'on run argv',
    '  set startFolder to POSIX file (item 1 of argv)',
    '  tell me to activate',
    '  set chosenFiles to choose file with prompt "請選擇一或多份足跡批次 JSON 檔案（可按住 Command 複選）" of type {"public.json", "json"} default location startFolder with multiple selections allowed',
    '  set outPaths to {}',
    '  repeat with f in chosenFiles',
    '    set end of outPaths to POSIX path of f',
    '  end repeat',
    '  set AppleScript\'s text item delimiters to linefeed',
    '  return outPaths as text',
    'end run',
  ];

  const args = [];
  for (const line of scriptLines) {
    args.push('-e', line);
  }
  args.push('--', startDir);

  try {
    const { stdout } = await execFileAsync('osascript', args, { timeout: 180000 });
    const paths = stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    return { ok: true, cancelled: false, paths };
  } catch (err) {
    const msg = `${err?.stderr || ''} ${err?.message || ''}`;
    if (/-128|User canceled|使用者已取消/i.test(msg)) {
      return { ok: true, cancelled: true, paths: [] };
    }
    return { ok: false, fallbackToBrowser: true, error: msg.trim() };
  }
}

const PROTECTED_JSON_NAMES = new Set([
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'jsconfig.json',
  '.footprint-state.json',
  'exif-index.json',
]);

async function deleteBatchJsonFiles(paths = []) {
  const deleted = [];
  const failed = [];
  for (const p of paths) {
    if (!p || typeof p !== 'string') continue;
    const resolved = path.resolve(p);
    const base = path.basename(resolved);
    if (
      !base.toLowerCase().endsWith('.json') ||
      base.startsWith('.') ||
      PROTECTED_JSON_NAMES.has(base.toLowerCase()) ||
      resolved.startsWith(CACHE_DIR + path.sep)
    ) {
      failed.push({ path: resolved, error: '不允許刪除此檔案' });
      continue;
    }
    try {
      const st = await fsp.stat(resolved);
      if (!st.isFile()) {
        failed.push({ path: resolved, error: '目標不是檔案' });
        continue;
      }
      const isFootprintFile = await isFootprintJsonHeader(resolved);
      if (!isFootprintFile) {
        failed.push({ path: resolved, error: '僅允許刪除足跡批次 JSON 檔案' });
        continue;
      }
      await fsp.unlink(resolved);
      for (const k of Array.from(batchMetaCache.keys())) {
        if (k.startsWith(`${resolved}:`)) batchMetaCache.delete(k);
      }
      deleted.push({ name: base, fullPath: resolved });
    } catch (err) {
      failed.push({ path: resolved, error: err.message });
    }
  }
  return { ok: true, deleted, failed };
}

async function listSubfolders(targetDir) {
  const resolvedDir = path.resolve(targetDir || __dirname);
  const entries = await fsp.readdir(resolvedDir, { withFileTypes: true });

  let rootMediaCount = 0;
  const dirEntries = [];
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    if (e.isFile() && isSupportedMediaName(e.name)) {
      rootMediaCount++;
    } else if (e.isDirectory() && !SKIP_DIRS.has(e.name)) {
      dirEntries.push(e);
    }
  }

  dirEntries.sort((a, b) => a.name.localeCompare(b.name));

  const subfolders = await mapWithConcurrency(dirEntries, 8, async (e) => {
    const fullPath = path.join(resolvedDir, e.name);
    const { count, childFolders, capped } = await countMediaRecursive(fullPath, 3, 500);
    return {
      name: e.name,
      relPath: e.name,
      fullPath,
      mediaCount: count,
      mediaCountCapped: capped,
      childFolderCount: childFolders,
    };
  });

  const parentDir = path.dirname(resolvedDir);
  return {
    currentDir: resolvedDir,
    workspaceDir: __dirname,
    parentDir: parentDir !== resolvedDir ? parentDir : null,
    rootMediaCount,
    subfolders,
  };
}

async function scanDirectory(targetDir, options = {}) {
  const startHr = process.hrtime.bigint();
  const resolvedDir = path.resolve(targetDir || __dirname);
  const recursive = Boolean(options.recursive);
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  const isAborted = typeof options.isAborted === 'function' ? options.isAborted : () => false;
  const subdirs = Array.isArray(options.subdirs)
    ? options.subdirs.map((s) => s.trim()).filter(Boolean)
    : [];

  if (onProgress) {
    onProgress({ phase: 'discovering', done: 0, total: 0, gpsFound: 0, bytesRead: 0 });
  }

  let mediaEntries = [];
  if (subdirs.length > 0) {
    const seen = new Set();
    for (const sub of subdirs) {
      const subPath = path.isAbsolute(sub) ? path.resolve(sub) : path.resolve(resolvedDir, sub);
      const found = await collectMediaFiles(subPath, { recursive: true, maxDepth: 4 });
      for (const f of found) {
        if (!seen.has(f.fullPath)) {
          seen.add(f.fullPath);
          mediaEntries.push(f);
        }
      }
    }
  } else {
    mediaEntries = await collectMediaFiles(resolvedDir, { recursive, maxDepth: 4 });
  }

  let totalBytesRead = 0;
  let totalSourceBytes = 0;
  let doneCount = 0;
  let gpsFoundRunning = 0;
  let lastEmitAt = 0;

  if (onProgress) {
    onProgress({
      phase: 'scanning',
      done: 0,
      total: mediaEntries.length,
      gpsFound: 0,
      bytesRead: 0,
      currentFile: mediaEntries[0]?.name || '',
    });
  }

  let cacheHits = 0;
  let cacheWrites = 0;

  // Bounded concurrency (16 open file handles max) so scanning 5,000+ external drive files never hits EMFILE
  const rawItems = await mapWithConcurrency(mediaEntries, 16, async (entry) => {
    if (isAborted()) return null;
    const fullPath = entry.fullPath;
    const ext = path.extname(entry.name).toLowerCase();
    let stat;
    try {
      stat = await fsp.stat(fullPath);
    } catch {
      doneCount++;
      return null;
    }
    const isVideo = VIDEO_EXTS.has(ext);
    totalSourceBytes += stat.size;

    const metaKey = `${fullPath}:${stat.size}:${Math.floor(stat.mtimeMs)}`;
    let meta = exifCache.get(metaKey);
    if (meta) {
      cacheHits++;
    } else {
      try {
        meta = isVideo
          ? await scanVideoHeader(fullPath, stat.size)
          : await scanImageHeader(fullPath, stat.size);
      } catch {
        meta = { bytesRead: 0, lat: null, lng: null, dateTaken: null, camera: '', duration: null };
      }
      exifCache.set(metaKey, meta);
      cacheWrites++;
    }

    totalBytesRead += meta.bytesRead || 0;
    doneCount++;
    if (meta.lat !== null && meta.lng !== null) gpsFoundRunning++;

    if (onProgress) {
      const now = Date.now();
      if (doneCount === mediaEntries.length || now - lastEmitAt >= 90 || doneCount % 10 === 0) {
        lastEmitAt = now;
        onProgress({
          phase: 'scanning',
          done: doneCount,
          total: mediaEntries.length,
          gpsFound: gpsFoundRunning,
          bytesRead: totalBytesRead,
          currentFile: entry.name,
        });
      }
    }

    const id = crypto
      .createHash('sha1')
      .update(`${fullPath}:${stat.size}:${stat.mtimeMs}`)
      .digest('hex')
      .slice(0, 12);

    const encodedPath = encodeURIComponent(fullPath);
    const relDir = path.relative(resolvedDir, path.dirname(fullPath));
    const roleInfo = isVideo
      ? { photoRole: 'video', selfieScore: -10, cityscapeScore: -10, roleReason: '動態影片', lensModel: '', focalLen35mm: null }
      : classifyPhotoFromExif(meta, stat.size);

    return {
      id: `local-${id}`,
      name: entry.name,
      ext: ext.slice(1).toUpperCase(),
      type: isVideo ? 'video' : 'photo',
      sourceKind: 'local-disk',
      filePath: fullPath,
      subFolder: relDir && !relDir.startsWith('..') ? relDir : '',
      size: stat.size,
      headerBytesRead: meta.bytesRead,
      lat: meta.lat,
      lng: meta.lng,
      altitude: meta.altitude ?? null,
      dateTaken: meta.dateTaken || new Date(stat.mtimeMs).toISOString().slice(0, 19),
      camera: meta.camera || '',
      duration: meta.duration ?? null,
      ...roleInfo,
      thumbUrl: `/api/thumb?file=${encodedPath}&size=480`,
      fullUrl: isVideo ? `/api/video?file=${encodedPath}` : `/api/full?file=${encodedPath}`,
    };
  });

  const items = rawItems.filter(Boolean);
  if (cacheWrites > 0) {
    scheduleExifCacheFlush();
  }

  // Chronological sort
  items.sort((a, b) => (a.dateTaken || '').localeCompare(b.dateTaken || ''));

  const elapsedMs = Math.max(1, Math.round(Number(process.hrtime.bigint() - startHr) / 1e6));
  const gpsFoundCount = items.filter((i) => i.lat !== null && i.lng !== null).length;

  return {
    directory: resolvedDir,
    scannedSubdirs: subdirs,
    recursive,
    stats: {
      totalFiles: items.length,
      photoCount: items.filter((i) => i.type === 'photo').length,
      videoCount: items.filter((i) => i.type === 'video').length,
      gpsFoundCount,
      bytesRead: totalBytesRead,
      totalSourceBytes,
      bytesUploaded: 0,
      cacheHits,
      elapsedMs,
    },
    items,
  };
}

async function buildLocalDiskMediaItem(fullPath, baseDir = '') {
  const name = path.basename(fullPath);
  const ext = path.extname(name).toLowerCase();
  if (!isSupportedMediaName(name)) return null;
  let stat;
  try {
    stat = await fsp.stat(fullPath);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  const isVideo = VIDEO_EXTS.has(ext);
  const metaKey = `${fullPath}:${stat.size}:${Math.floor(stat.mtimeMs)}`;
  let meta = exifCache.get(metaKey);
  let cacheWrite = false;
  if (!meta) {
    try {
      meta = isVideo
        ? await scanVideoHeader(fullPath, stat.size)
        : await scanImageHeader(fullPath, stat.size);
    } catch {
      meta = { bytesRead: 0, lat: null, lng: null, dateTaken: null, camera: '', duration: null };
    }
    exifCache.set(metaKey, meta);
    cacheWrite = true;
  }

  const id = crypto
    .createHash('sha1')
    .update(`${fullPath}:${stat.size}:${stat.mtimeMs}`)
    .digest('hex')
    .slice(0, 12);
  const encodedPath = encodeURIComponent(fullPath);
  const relDir = baseDir ? path.relative(baseDir, path.dirname(fullPath)) : '';
  const roleInfo = isVideo
    ? { photoRole: 'video', selfieScore: -10, cityscapeScore: -10, roleReason: '動態影片', lensModel: '', focalLen35mm: null }
    : classifyPhotoFromExif(meta, stat.size);

  return {
    cacheWrite,
    bytesRead: meta.bytesRead || 0,
    item: {
      id: `local-${id}`,
      name,
      ext: ext.slice(1).toUpperCase(),
      type: isVideo ? 'video' : 'photo',
      sourceKind: 'local-disk',
      filePath: fullPath,
      subFolder: relDir && !relDir.startsWith('..') ? relDir : '',
      size: stat.size,
      headerBytesRead: meta.bytesRead || 0,
      lat: meta.lat,
      lng: meta.lng,
      altitude: meta.altitude ?? null,
      dateTaken: meta.dateTaken || new Date(stat.mtimeMs).toISOString().slice(0, 19),
      camera: meta.camera || '',
      duration: meta.duration ?? null,
      ...roleInfo,
      thumbUrl: `/api/thumb?file=${encodedPath}&size=480`,
      fullUrl: isVideo ? `/api/video?file=${encodedPath}` : `/api/full?file=${encodedPath}`,
    },
  };
}

async function ingestLocalDiskPaths(rawPaths = []) {
  const startHr = process.hrtime.bigint();
  const jsonPaths = [];
  const mediaPaths = [];
  const seenJson = new Set();
  const seenMedia = new Set();

  for (const p of rawPaths) {
    if (!p || typeof p !== 'string') continue;
    const resolved = path.resolve(p);
    let st;
    try {
      st = await fsp.stat(resolved);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      const foundMedia = await collectMediaFiles(resolved, { recursive: true, maxDepth: 4 });
      for (const fm of foundMedia) {
        if (!seenMedia.has(fm.fullPath)) {
          seenMedia.add(fm.fullPath);
          mediaPaths.push({ fullPath: fm.fullPath, baseDir: resolved });
        }
      }
      try {
        const entries = await fsp.readdir(resolved, { withFileTypes: true });
        for (const e of entries) {
          if (e.isFile() && !e.name.startsWith('.') && e.name.toLowerCase().endsWith('.json')) {
            const jp = path.join(resolved, e.name);
            if (!seenJson.has(jp)) {
              seenJson.add(jp);
              jsonPaths.push(jp);
            }
          }
        }
      } catch {
        // ignore
      }
    } else if (st.isFile()) {
      const name = path.basename(resolved);
      if (name.toLowerCase().endsWith('.json')) {
        if (!seenJson.has(resolved)) {
          seenJson.add(resolved);
          jsonPaths.push(resolved);
        }
      } else if (isSupportedMediaName(name)) {
        if (!seenMedia.has(resolved)) {
          seenMedia.add(resolved);
          mediaPaths.push({ fullPath: resolved, baseDir: path.dirname(resolved) });
        }
      }
    }
  }

  const batchFiles = jsonPaths.length > 0 ? await readBatchJsonFilesFromPaths(jsonPaths) : [];
  let bytesRead = 0;
  let wroteCache = false;
  const built = await mapWithConcurrency(mediaPaths, 16, async (entry) => {
    const res = await buildLocalDiskMediaItem(entry.fullPath, entry.baseDir);
    if (!res) return null;
    bytesRead += res.bytesRead;
    if (res.cacheWrite) wroteCache = true;
    return res.item;
  });
  if (wroteCache) scheduleExifCacheFlush();

  const mediaItems = built.filter(Boolean).sort((a, b) => (a.dateTaken || '').localeCompare(b.dateTaken || ''));
  const elapsedMs = Math.max(1, Math.round(Number(process.hrtime.bigint() - startHr) / 1e6));
  const gpsFoundCount = mediaItems.filter((i) => i.lat !== null && i.lng !== null).length;

  return {
    batchFiles,
    mediaItems,
    stats: {
      totalFiles: mediaItems.length,
      gpsFoundCount,
      bytesRead,
      bytesUploaded: 0,
      elapsedMs,
    },
  };
}

// ---------------------------------------------------------------------------
// On-demand Cached Media Converters (HEIC -> JPEG, MOV -> Poster & H.264 MP4)
// ---------------------------------------------------------------------------

function cacheKey(filePath, stat, suffix) {
  return crypto
    .createHash('sha1')
    .update(`${filePath}:${stat.size}:${stat.mtimeMs}:${suffix}`)
    .digest('hex');
}

async function ensureCached(key, ext, builder) {
  const outPath = path.join(CACHE_DIR, `${key}.${ext}`);
  try {
    await fsp.access(outPath);
    return outPath;
  } catch {
    // Not cached yet
  }
  if (inFlight.has(outPath)) {
    return inFlight.get(outPath);
  }
  const promise = (async () => {
    const tmpPath = `${outPath}.tmp.${process.pid}.${Date.now()}.${ext}`;
    try {
      await builder(tmpPath);
      await fsp.rename(tmpPath, outPath);
      return outPath;
    } catch (err) {
      await fsp.unlink(tmpPath).catch(() => {});
      throw err;
    } finally {
      inFlight.delete(outPath);
    }
  })();
  inFlight.set(outPath, promise);
  return promise;
}

async function convertImageToJpeg(srcPath, destPath, maxSize, quality = 84) {
  return withConvertSlot(async () => {
    try {
      await execFileAsync('magick', [
        srcPath,
        '-auto-orient',
        '-resize', `${maxSize}x${maxSize}>`,
        '-strip',
        '-quality', String(quality),
        destPath,
      ]);
      return;
    } catch {
      // Fallback to sips if ImageMagick is unavailable
      await execFileAsync('sips', [
        '-s', 'format', 'jpeg',
        '-s', 'formatOptions', String(quality),
        '-Z', String(maxSize),
        srcPath,
        '--out', destPath,
      ]);
    }
  });
}

async function getThumbnailPath(filePath, size = 480) {
  const stat = await fsp.stat(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const safeSize = Math.min(1200, Math.max(160, Number(size) || 480));
  const key = cacheKey(filePath, stat, `thumb-v2-${safeSize}`);

  if (VIDEO_EXTS.has(ext)) {
    return ensureCached(key, 'jpg', async (tmpOut) => {
      await withConvertSlot(() =>
        execFileAsync('ffmpeg', [
          '-y',
          '-ss', '0.2',
          '-i', filePath,
          '-vframes', '1',
          '-vf', `scale='min(${safeSize},iw)':-2`,
          '-q:v', '4',
          tmpOut,
        ])
      );
    });
  }

  return ensureCached(key, 'jpg', async (tmpOut) => {
    await convertImageToJpeg(filePath, tmpOut, safeSize, 84);
  });
}

async function decodeLocalHeicBufferToJpeg(rawBuf, maxSize = 480) {
  const hash = crypto.createHash('sha1').update(rawBuf).update(`:${maxSize}`).digest('hex');
  return ensureCached(`browser-heic-${hash}`, 'jpg', async (tmpOut) => {
    const tmpIn = path.join(CACHE_DIR, `in-${hash}-${Date.now()}.heic`);
    try {
      await fsp.writeFile(tmpIn, rawBuf);
      await convertImageToJpeg(tmpIn, tmpOut, maxSize, 82);
    } finally {
      await fsp.unlink(tmpIn).catch(() => {});
    }
  });
}

async function getFullPhotoPath(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg' || ext === '.png' || ext === '.webp') {
    return { path: filePath, mime: MIME_TYPES[ext] || 'image/jpeg' };
  }
  const stat = await fsp.stat(filePath);
  const key = cacheKey(filePath, stat, 'full-v2-2048');
  const out = await ensureCached(key, 'jpg', async (tmpOut) => {
    await convertImageToJpeg(filePath, tmpOut, 2048, 88);
  });
  return { path: out, mime: 'image/jpeg' };
}

async function getPlayableVideoPath(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.webm') {
    return { path: filePath, mime: 'video/webm' };
  }
  const stat = await fsp.stat(filePath);
  const key = cacheKey(filePath, stat, 'h264-mp4');
  const out = await ensureCached(key, 'mp4', async (tmpOut) => {
    await withConvertSlot(() =>
      execFileAsync('ffmpeg', [
        '-y',
        '-i', filePath,
        '-c:v', 'libx264',
        '-preset', 'veryfast',
        '-crf', '22',
        '-pix_fmt', 'yuv420p',
        '-c:a', 'aac',
        '-b:a', '128k',
        '-movflags', '+faststart',
        tmpOut,
      ])
    );
  });
  return { path: out, mime: 'video/mp4' };
}

// ---------------------------------------------------------------------------
// HTTP Range-Aware File Streaming
// ---------------------------------------------------------------------------

async function streamFile(req, res, filePath, contentType, cacheHeader = 'public, max-age=86400') {
  const stat = await fsp.stat(filePath);
  const total = stat.size;
  const etag = `"${total.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const range = req.headers.range;

  if (!range && req.headers['if-none-match'] === etag) {
    res.writeHead(304, {
      ETag: etag,
      'Cache-Control': cacheHeader,
    });
    res.end();
    return;
  }

  if (range) {
    const match = range.match(/bytes=(\d*)-(\d*)/);
    if (!match) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      res.end();
      return;
    }
    const start = match[1] ? parseInt(match[1], 10) : 0;
    const end = match[2] ? Math.min(total - 1, parseInt(match[2], 10)) : total - 1;
    if (start >= total || start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      'Content-Type': contentType,
      ETag: etag,
      'Cache-Control': cacheHeader,
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
    return;
  }

  res.writeHead(200, {
    'Content-Length': total,
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    ETag: etag,
    'Cache-Control': cacheHeader,
  });
  fs.createReadStream(filePath).pipe(res);
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

// ---------------------------------------------------------------------------
// Localhost Security Guards (DNS Rebinding, CSRF, Cross-Site Fetch, File Types)
// ---------------------------------------------------------------------------

const ALLOWED_LOCAL_HOSTS = new Set([
  `127.0.0.1:${PORT}`,
  `localhost:${PORT}`,
  `[::1]:${PORT}`,
  ...(PORT === 80 ? ['127.0.0.1', 'localhost', '[::1]'] : []),
]);

const ALLOWED_LOCAL_ORIGINS = new Set([
  `http://127.0.0.1:${PORT}`,
  `http://localhost:${PORT}`,
  `http://[::1]:${PORT}`,
]);

function isAllowedLocalHost(hostHeader) {
  if (!hostHeader || typeof hostHeader !== 'string') return false;
  return ALLOWED_LOCAL_HOSTS.has(hostHeader.trim().toLowerCase());
}

function isAllowedLocalOrigin(originOrReferer) {
  if (!originOrReferer || typeof originOrReferer !== 'string') return false;
  try {
    const parsed = new URL(originOrReferer);
    return ALLOWED_LOCAL_ORIGINS.has(parsed.origin.toLowerCase());
  } catch {
    return false;
  }
}

function checkLocalSecurity(req, pathname) {
  // 1. Block DNS rebinding attacks via Host header allowlist
  if (!isAllowedLocalHost(req.headers.host)) {
    return { ok: false, status: 403, error: 'Forbidden: invalid Host header' };
  }

  // 2. Block cross-site subresource & fetch requests to local APIs
  const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (pathname.startsWith('/api/') && secFetchSite === 'cross-site') {
    return { ok: false, status: 403, error: 'Forbidden: cross-site request blocked' };
  }

  // 3. Enforce strict same-origin + JSON Content-Type on all state-mutating / POST endpoints (anti-CSRF)
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const origin = req.headers.origin;
    const referer = req.headers.referer;
    if (origin && !isAllowedLocalOrigin(origin)) {
      return { ok: false, status: 403, error: 'Forbidden: cross-origin write blocked' };
    }
    if (!origin && referer && !isAllowedLocalOrigin(referer)) {
      return { ok: false, status: 403, error: 'Forbidden: cross-origin referer blocked' };
    }
    if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
      return { ok: false, status: 403, error: 'Forbidden: non-same-origin write blocked' };
    }
    if (pathname !== '/api/heic-preview') {
      const contentType = String(req.headers['content-type'] || '').toLowerCase();
      if (!contentType.includes('application/json')) {
        return { ok: false, status: 415, error: 'Content-Type must be application/json' };
      }
    }
  }

  return { ok: true };
}

// ---------------------------------------------------------------------------
// HTTP Server Router
// ---------------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  try {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'no-referrer');

    const parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
    const pathname = parsedUrl.pathname;

    const sec = checkLocalSecurity(req, pathname);
    if (!sec.ok) {
      sendJson(res, sec.status, { error: sec.error });
      return;
    }

    // API: Lightweight runtime platform info for cross-platform UI hints
    if (pathname === '/api/platform' && req.method === 'GET') {
      sendJson(res, 200, { platform: process.platform, isMac: process.platform === 'darwin' });
      return;
    }

    // API: List mounted external hard drives / Volumes
    if (pathname === '/api/volumes' && req.method === 'GET') {
      const result = await listMountedVolumes();
      sendJson(res, 200, result);
      return;
    }

    // API: Save exported batch JSON directly to local ./footprint-batches/ folder
    if (pathname === '/api/batches/save' && req.method === 'POST') {
      const chunks = [];
      let totalLen = 0;
      for await (const chunk of req) {
        totalLen += chunk.length;
        if (totalLen > 120 * 1024 * 1024) {
          sendJson(res, 413, { error: 'Batch JSON too large' });
          return;
        }
        chunks.push(chunk);
      }
      const rawBody = Buffer.concat(chunks).toString('utf-8');
      const parsed = JSON.parse(rawBody);
      const rawName = path
        .basename(String(parsed.fileName || `足跡批次_${Date.now()}.json`))
        .replace(/[\\/:*?"<>|]+/g, '_')
        .replace(/^\.+/, '');
      const safeName = (rawName || `足跡批次_${Date.now()}`).toLowerCase().endsWith('.json')
        ? rawName
        : `${rawName || `足跡批次_${Date.now()}`}.json`;
      const outPath = path.resolve(BATCHES_DIR, safeName);
      if (!outPath.startsWith(BATCHES_DIR + path.sep)) {
        sendJson(res, 400, { error: 'Invalid batch filename' });
        return;
      }
      const content = typeof parsed.content === 'string' ? parsed.content : JSON.stringify(parsed.payload || parsed);
      await fsp.mkdir(BATCHES_DIR, { recursive: true });
      await fsp.writeFile(outPath, content, 'utf-8');
      const st = await fsp.stat(outPath);
      sendJson(res, 200, { ok: true, fileName: safeName, fullPath: outPath, size: st.size });
      return;
    }

    // API: List local batch JSON files (from ./footprint-batches/, workspace, ~/Downloads, ~/Desktop, or custom dir)
    if (pathname === '/api/batches/list' && req.method === 'GET') {
      const dirParam = parsedUrl.searchParams.get('dir') || '';
      const result = await listBatchJsonFiles(dirParam);
      sendJson(res, 200, result);
      return;
    }

    // API: Read one or more selected local batch JSON files directly from disk
    if (pathname === '/api/batches/read' && req.method === 'POST') {
      const chunks = [];
      let totalLen = 0;
      for await (const chunk of req) {
        totalLen += chunk.length;
        if (totalLen > 1024 * 1024) {
          sendJson(res, 413, { error: 'Request too large' });
          return;
        }
        chunks.push(chunk);
      }
      const { paths = [] } = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}');
      const loaded = await readBatchJsonFilesFromPaths(paths);
      sendJson(res, 200, { files: loaded });
      return;
    }

    // API: Verify disk availability of file paths & source directories (used when JSON is dragged into browser)
    if (pathname === '/api/batches/check-paths' && req.method === 'POST') {
      const chunks = [];
      let totalLen = 0;
      for await (const chunk of req) {
        totalLen += chunk.length;
        if (totalLen > 2 * 1024 * 1024) {
          sendJson(res, 413, { error: 'Request too large' });
          return;
        }
        chunks.push(chunk);
      }
      const { filePaths = [], directories = [] } = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}');
      const result = await checkPathsAvailability(filePaths, directories);
      sendJson(res, 200, result);
      return;
    }

    // API: Open native macOS Finder folder chooser to reconnect original source folder
    if (pathname === '/api/pick-folder-native' && req.method === 'POST') {
      const chunks = [];
      let totalLen = 0;
      for await (const chunk of req) {
        totalLen += chunk.length;
        if (totalLen > 64 * 1024) {
          sendJson(res, 413, { error: 'Request too large' });
          return;
        }
        chunks.push(chunk);
      }
      const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}') : {};
      const pick = await pickNativeFolderMac(body.dir || '');
      sendJson(res, 200, pick);
      return;
    }

    // API: Relink imported JSON spots back to original folder(s) on disk to restore swap candidates ("換一張")
    if (pathname === '/api/relink-candidates' && req.method === 'POST') {
      const chunks = [];
      let totalLen = 0;
      for await (const chunk of req) {
        totalLen += chunk.length;
        if (totalLen > 4 * 1024 * 1024) {
          sendJson(res, 413, { error: 'Request too large' });
          return;
        }
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}');
      const result = await relinkCandidatesFromDirectories(body);
      sendJson(res, 200, result);
      return;
    }

    // API: Open native macOS Finder multi-file JSON picker (works inside IDE built-in browsers where <input type="file"> is blocked!)
    if (pathname === '/api/batches/pick-native' && req.method === 'POST') {
      const chunks = [];
      let totalLen = 0;
      for await (const chunk of req) {
        totalLen += chunk.length;
        if (totalLen > 64 * 1024) {
          sendJson(res, 413, { error: 'Request too large' });
          return;
        }
        chunks.push(chunk);
      }
      const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}') : {};
      const pick = await pickNativeJsonFilesMac(body.dir || '');
      if (!pick.ok) {
        sendJson(res, 200, pick);
        return;
      }
      if (pick.cancelled || pick.paths.length === 0) {
        sendJson(res, 200, { ok: true, cancelled: true, paths: [], files: [] });
        return;
      }
      const files = await readBatchJsonFilesFromPaths(pick.paths);
      sendJson(res, 200, { ok: true, cancelled: false, paths: pick.paths, files });
      return;
    }

    // API: Safely delete one or more batch JSON files from disk
    if (pathname === '/api/batches/delete' && req.method === 'POST') {
      const chunks = [];
      let totalLen = 0;
      for await (const chunk of req) {
        totalLen += chunk.length;
        if (totalLen > 256 * 1024) {
          sendJson(res, 413, { error: 'Request too large' });
          return;
        }
        chunks.push(chunk);
      }
      const { paths = [] } = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}');
      const result = await deleteBatchJsonFiles(paths);
      sendJson(res, 200, result);
      return;
    }

    // API: Ingest dropped local disk paths (photos, videos, batch JSONs, or folders) directly from full-map drop
    if (pathname === '/api/ingest-paths' && req.method === 'POST') {
      const chunks = [];
      let totalLen = 0;
      for await (const chunk of req) {
        totalLen += chunk.length;
        if (totalLen > 512 * 1024) {
          sendJson(res, 413, { error: 'Payload too large' });
          return;
        }
        chunks.push(chunk);
      }
      const { paths = [] } = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}');
      const result = await ingestLocalDiskPaths(paths);
      sendJson(res, 200, result);
      return;
    }

    // API: Resolve a Finder-dropped folder (name + sample children) to its exact local /Volumes or disk path
    if (pathname === '/api/resolve-folder' && req.method === 'POST') {
      const chunks = [];
      let totalLen = 0;
      for await (const chunk of req) {
        totalLen += chunk.length;
        if (totalLen > 256 * 1024) {
          sendJson(res, 413, { error: 'Payload too large' });
          return;
        }
        chunks.push(chunk);
      }
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}');
      const resolvedPath = await resolveDroppedFolderPath(payload);
      sendJson(res, 200, { resolvedPath });
      return;
    }

    // API: List immediate subfolders with media counts for targeted subfolder selection
    if (pathname === '/api/folders' && req.method === 'GET') {
      const dirParam = parsedUrl.searchParams.get('dir') || __dirname;
      try {
        const result = await listSubfolders(dirParam);
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, 400, { error: `無法讀取資料夾：${err.message}` });
      }
      return;
    }

    // API: Real-time Server-Sent Events (SSE) GPS directory / subfolder scan with live progress
    if (pathname === '/api/scan-stream' && req.method === 'GET') {
      const dirParam = parsedUrl.searchParams.get('dir') || __dirname;
      const subdirsParam = parsedUrl.searchParams.get('subdirs') || '';
      const recursive = parsedUrl.searchParams.get('recursive') === '1';
      const subdirs = subdirsParam
        ? subdirsParam.split(',').map((s) => decodeURIComponent(s).trim()).filter(Boolean)
        : [];

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      let clientClosed = false;
      req.on('close', () => {
        clientClosed = true;
      });

      const sendEvent = (event, payload) => {
        if (clientClosed || res.writableEnded) return;
        res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
      };

      try {
        const result = await scanDirectory(dirParam, {
          subdirs,
          recursive,
          isAborted: () => clientClosed,
          onProgress: (p) => sendEvent('progress', p),
        });
        if (!clientClosed) {
          sendEvent('done', result);
        }
      } catch (err) {
        if (!clientClosed) {
          sendEvent('scan_error', { error: `無法掃描路徑：${err.message}` });
        }
      } finally {
        if (!res.writableEnded) res.end();
      }
      return;
    }

    // API: Fast header-only GPS directory / targeted subfolder scan
    if (pathname === '/api/scan' && req.method === 'GET') {
      const dirParam = parsedUrl.searchParams.get('dir') || __dirname;
      const subdirsParam = parsedUrl.searchParams.get('subdirs') || '';
      const recursive = parsedUrl.searchParams.get('recursive') === '1';
      const subdirs = subdirsParam
        ? subdirsParam.split(',').map((s) => decodeURIComponent(s).trim()).filter(Boolean)
        : [];
      try {
        const result = await scanDirectory(dirParam, { subdirs, recursive });
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, 400, { error: `無法掃描路徑：${err.message}` });
      }
      return;
    }

    // API: Load / Save lightweight footprint customization state (no media uploaded)
    if (pathname === '/api/state' && req.method === 'GET') {
      try {
        const raw = await fsp.readFile(STATE_FILE, 'utf-8');
        sendJson(res, 200, JSON.parse(raw));
      } catch {
        sendJson(res, 200, { customState: null });
      }
      return;
    }

    if (pathname === '/api/state' && req.method === 'POST') {
      const chunks = [];
      let totalLen = 0;
      for await (const chunk of req) {
        totalLen += chunk.length;
        if (totalLen > 2 * 1024 * 1024) {
          sendJson(res, 413, { error: 'State payload too large' });
          return;
        }
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks).toString('utf-8');
      JSON.parse(body); // validate JSON
      await fsp.writeFile(STATE_FILE, body, 'utf-8');
      sendJson(res, 200, { ok: true });
      return;
    }

    // API: Localhost-only on-demand HEIC -> JPEG thumbnail converter for Finder-picked HEIC files in Chrome
    if (pathname === '/api/heic-preview' && req.method === 'POST') {
      const size = Math.min(1600, Math.max(200, Number(parsedUrl.searchParams.get('size')) || 480));
      const chunks = [];
      let totalLen = 0;
      for await (const chunk of req) {
        totalLen += chunk.length;
        if (totalLen > 25 * 1024 * 1024) {
          sendJson(res, 413, { error: 'HEIC payload too large' });
          return;
        }
        chunks.push(chunk);
      }
      const rawBuf = Buffer.concat(chunks);
      const jpegPath = await decodeLocalHeicBufferToJpeg(rawBuf, size);
      await streamFile(req, res, jpegPath, 'image/jpeg', 'public, max-age=86400');
      return;
    }

    // API: Media thumbnail (HEIC / JPG / MOV poster)
    if (pathname === '/api/thumb' && req.method === 'GET') {
      const file = parsedUrl.searchParams.get('file');
      const size = parsedUrl.searchParams.get('size') || '480';
      if (!file) {
        sendJson(res, 400, { error: 'Missing file parameter' });
        return;
      }
      const resolved = path.resolve(file);
      const ext = path.extname(resolved).toLowerCase();
      if (!IMAGE_EXTS.has(ext) && !VIDEO_EXTS.has(ext)) {
        sendJson(res, 403, { error: 'Unsupported media file type' });
        return;
      }
      try {
        const thumbPath = await getThumbnailPath(resolved, size);
        await streamFile(req, res, thumbPath, 'image/jpeg', 'public, max-age=604800');
      } catch (err) {
        if (err?.code === 'ENOENT') {
          sendJson(res, 404, { error: 'Source media not currently mounted' });
          return;
        }
        throw err;
      }
      return;
    }

    // API: Full-resolution photo (serves JPG directly, converts HEIC on demand)
    if (pathname === '/api/full' && req.method === 'GET') {
      const file = parsedUrl.searchParams.get('file');
      if (!file) {
        sendJson(res, 400, { error: 'Missing file parameter' });
        return;
      }
      const resolved = path.resolve(file);
      const ext = path.extname(resolved).toLowerCase();
      if (!IMAGE_EXTS.has(ext)) {
        sendJson(res, 403, { error: 'Unsupported photo file type' });
        return;
      }
      try {
        const { path: targetPath, mime } = await getFullPhotoPath(resolved);
        await streamFile(req, res, targetPath, mime, 'public, max-age=604800');
      } catch (err) {
        if (err?.code === 'ENOENT') {
          sendJson(res, 404, { error: 'Source media not currently mounted' });
          return;
        }
        throw err;
      }
      return;
    }

    // API: Web-playable video with Range support
    if (pathname === '/api/video' && req.method === 'GET') {
      const file = parsedUrl.searchParams.get('file');
      if (!file) {
        sendJson(res, 400, { error: 'Missing file parameter' });
        return;
      }
      const resolved = path.resolve(file);
      const ext = path.extname(resolved).toLowerCase();
      if (!VIDEO_EXTS.has(ext)) {
        sendJson(res, 403, { error: 'Unsupported video file type' });
        return;
      }
      try {
        const { path: targetPath, mime } = await getPlayableVideoPath(resolved);
        await streamFile(req, res, targetPath, mime, 'public, max-age=604800');
      } catch (err) {
        if (err?.code === 'ENOENT') {
          sendJson(res, 404, { error: 'Source video not currently mounted' });
          return;
        }
        throw err;
      }
      return;
    }

    // Static Frontend Assets from public/
    const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const safePath = path.resolve(PUBLIC_DIR, relPath);
    if (safePath !== PUBLIC_DIR && !safePath.startsWith(PUBLIC_DIR + path.sep)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    try {
      const st = await fsp.stat(safePath);
      if (st.isFile()) {
        const ext = path.extname(safePath).toLowerCase();
        await streamFile(req, res, safePath, MIME_TYPES[ext] || 'application/octet-stream', 'no-cache');
        return;
      }
    } catch {
      // fall through to 404
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  } catch (err) {
    console.error('[server error]', err);
    if (!res.headersSent) {
      sendJson(res, 500, { error: err.message || 'Internal Server Error' });
    }
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Footprint Atlas Server running at http://127.0.0.1:${PORT}`);
  console.log(`Default scan directory: ${__dirname}`);
});
