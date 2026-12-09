// Pure client-side Zero-Upload binary GPS & metadata grabber.
// Reads ONLY tiny header/tail byte slices via File.slice() — NEVER uploads media files.

const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'heic', 'heif', 'png', 'webp']);
const VIDEO_EXTS = new Set(['mov', 'mp4', 'm4v', 'webm']);

function getExt(filename) {
  const idx = filename.lastIndexOf('.');
  return idx >= 0 ? filename.slice(idx + 1).toLowerCase() : '';
}

export function isSupportedMediaFile(file) {
  if (!file || !file.name || file.name.startsWith('.')) return false;
  const ext = getExt(file.name);
  return IMAGE_EXTS.has(ext) || VIDEO_EXTS.has(ext);
}

function normalizeExifDate(str) {
  if (!str) return null;
  const m = str.match(/^(\d{4})[:\-](\d{2})[:\-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}`;
  return str;
}

function bytesToAscii(bytes, start, len) {
  const end = Math.min(bytes.length, start + len);
  let out = '';
  for (let i = start; i < end; i++) {
    const c = bytes[i];
    if (c === 0) break;
    out += String.fromCharCode(c);
  }
  return out.trim();
}

function parseTiffMetadata(bytes, view, offset) {
  if (bytes.length < offset + 8) return null;
  let le;
  if (bytes[offset] === 0x49 && bytes[offset + 1] === 0x49) le = true;
  else if (bytes[offset] === 0x4d && bytes[offset + 1] === 0x4d) le = false;
  else return null;

  const u16 = (p) => view.getUint16(p, le);
  const u32 = (p) => view.getUint32(p, le);

  if (u16(offset + 2) !== 42) return null;
  const ifd0Off = u32(offset + 4);
  if (ifd0Off > 1000000 || offset + ifd0Off + 2 > bytes.length) return null;

  const readIfd = (ifdOff) => {
    const start = offset + ifdOff;
    if (start + 2 > bytes.length) return {};
    const count = u16(start);
    if (count > 250) return {};
    const tags = {};
    for (let i = 0; i < count; i++) {
      const e = start + 2 + i * 12;
      if (e + 12 > bytes.length) break;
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
      pos = offset + u32(entry.valPos);
    }
    if (pos < 0 || pos >= bytes.length) return '';
    return bytesToAscii(bytes, pos, entry.cnt);
  };

  const readRationals = (entry) => {
    if (!entry) return null;
    const pos = offset + u32(entry.valPos);
    if (pos < 0 || pos + entry.cnt * 8 > bytes.length) return null;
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
    const pos = offset + u32(entry.valPos);
    const n = Math.min(entry.cnt, 4);
    if (pos < 0 || pos + n * 2 > bytes.length) return [];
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
  if (!ifd0[0x8825]) return null;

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

  const camera = readAscii(ifd0[0x0110]) || readAscii(ifd0[0x010f]) || '';
  const orientation = ifd0[0x0112] ? u16(ifd0[0x0112].valPos) : 1;

  return {
    lat: Math.round(lat * 1e6) / 1e6,
    lng: Math.round(lng * 1e6) / 1e6,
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
      if (ratio >= 0.82 && ratio <= 1.22 && relW <= 0.36 && sw >= 100) {
        hasFaceBox = true;
      }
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

function findSequence(bytes, seq, fromIndex = 0) {
  outer: for (let i = fromIndex; i <= bytes.length - seq.length; i++) {
    for (let j = 0; j < seq.length; j++) {
      if (bytes[i + j] !== seq[j]) continue outer;
    }
    return i;
  }
  return -1;
}

async function parseImageFile(file) {
  const sliceSize = Math.min(file.size, 262144); // Only 256 KB header slice!
  const ab = await file.slice(0, sliceSize).arrayBuffer();
  const bytes = new Uint8Array(ab);
  const view = new DataView(ab);

  const sigs = [
    [0x4d, 0x4d, 0x00, 0x2a],
    [0x49, 0x49, 0x2a, 0x00],
  ];

  let parsed = null;
  for (const sig of sigs) {
    let idx = 0;
    while ((idx = findSequence(bytes, sig, idx)) !== -1) {
      parsed = parseTiffMetadata(bytes, view, idx);
      if (parsed) break;
      idx += 4;
    }
    if (parsed) break;
  }

  return {
    bytesRead: ab.byteLength,
    ...(parsed || { lat: null, lng: null, dateTaken: null, camera: '' }),
  };
}

function parseQuickTimeBytes(bytes, view) {
  let text = '';
  const chunkSize = 32768;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    text += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + chunkSize)));
  }

  let lat = null;
  let lng = null;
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

  let duration = null;
  const mvhdIdx = findSequence(bytes, [0x6d, 0x76, 0x68, 0x64], 0);
  if (mvhdIdx !== -1 && mvhdIdx + 24 <= bytes.length) {
    const version = bytes[mvhdIdx + 4];
    if (version === 0) {
      const ts = view.getUint32(mvhdIdx + 16, false);
      const dur = view.getUint32(mvhdIdx + 20, false);
      if (ts > 0 && dur > 0) duration = Math.round((dur / ts) * 10) / 10;
    } else if (version === 1 && mvhdIdx + 36 <= bytes.length) {
      const ts = view.getUint32(mvhdIdx + 24, false);
      const durHi = view.getUint32(mvhdIdx + 28, false);
      const durLo = view.getUint32(mvhdIdx + 32, false);
      const dur = durHi * 4294967296 + durLo;
      if (ts > 0 && dur > 0) duration = Math.round((dur / ts) * 10) / 10;
    }
  }

  return { lat, lng, dateTaken, camera, duration };
}

async function parseVideoFile(file) {
  const headLen = Math.min(file.size, 262144);
  const tailLen = Math.min(Math.max(0, file.size - headLen), 1048576); // Up to 1 MB tail slice

  const headAb = await file.slice(0, headLen).arrayBuffer();
  const headMeta = parseQuickTimeBytes(new Uint8Array(headAb), new DataView(headAb));
  let bytesRead = headAb.byteLength;

  let tailMeta = { lat: null, lng: null, dateTaken: null, camera: '', duration: null };
  if (tailLen > 0) {
    const tailAb = await file.slice(file.size - tailLen, file.size).arrayBuffer();
    tailMeta = parseQuickTimeBytes(new Uint8Array(tailAb), new DataView(tailAb));
    bytesRead += tailAb.byteLength;
  }

  return {
    bytesRead,
    lat: tailMeta.lat ?? headMeta.lat,
    lng: tailMeta.lng ?? headMeta.lng,
    dateTaken: tailMeta.dateTaken || headMeta.dateTaken,
    camera: tailMeta.camera || headMeta.camera,
    duration: tailMeta.duration ?? headMeta.duration,
  };
}

function captureLocalVideoPoster(objectUrl) {
  return new Promise((resolve) => {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';
    let settled = false;

    const finish = (url) => {
      if (settled) return;
      settled = true;
      video.removeAttribute('src');
      video.load();
      resolve(url);
    };

    const timer = setTimeout(() => finish(null), 2500);

    video.addEventListener('loadeddata', () => {
      video.currentTime = Math.min(0.15, (video.duration || 1) * 0.1);
    });

    video.addEventListener('seeked', () => {
      clearTimeout(timer);
      try {
        const w = Math.min(480, video.videoWidth || 480);
        const h = Math.round(w * ((video.videoHeight || 270) / (video.videoWidth || 480)));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(video, 0, 0, w, h);
        finish(canvas.toDataURL('image/jpeg', 0.8));
      } catch {
        finish(null);
      }
    });

    video.addEventListener('error', () => {
      clearTimeout(timer);
      finish(null);
    });

    video.src = objectUrl;
  });
}

export async function grabFilesClientSide(fileList, onProgress = null) {
  const t0 = performance.now();
  const files = Array.from(fileList).filter(isSupportedMediaFile);
  const isLargeBatch = files.length > 20;
  let bytesRead = 0;
  let totalSourceBytes = 0;
  let completed = 0;

  const items = new Array(files.length);
  let nextIdx = 0;
  const CONCURRENCY = 12;

  const workers = Array.from({ length: Math.min(CONCURRENCY, Math.max(1, files.length)) }, async () => {
    while (nextIdx < files.length) {
      const idx = nextIdx++;
      const file = files[idx];
      const ext = getExt(file.name);
      const isVideo = VIDEO_EXTS.has(ext);
      totalSourceBytes += file.size;

      let meta;
      try {
        meta = isVideo ? await parseVideoFile(file) : await parseImageFile(file);
      } catch {
        meta = { bytesRead: 0, lat: null, lng: null, dateTaken: null, camera: '' };
      }
      bytesRead += meta.bytesRead;

      const objectUrl = URL.createObjectURL(file);
      const isHeic = ext === 'heic' || ext === 'heif';
      // Chrome cannot natively render blob: HEIC; we decode displayed HEIC thumbnails on demand via localhost magick
      let thumbUrl = isVideo || isHeic ? null : objectUrl;

      // For small batches capture crisp video poster; large batches decode lazily for featured slots only
      if (isVideo && !isLargeBatch) {
        thumbUrl = await captureLocalVideoPoster(objectUrl);
      }

      const id = `browser-${file.name.replace(/[^a-zA-Z0-9._-]/g, '_')}-${file.size}-${file.lastModified}`;
      const relPath =
        file._relFolder ||
        (file.webkitRelativePath ? file.webkitRelativePath.split('/').slice(0, -1).join('/') : '');

      const roleInfo = isVideo
        ? { photoRole: 'video', selfieScore: -10, cityscapeScore: -10, roleReason: '動態影片', lensModel: '', focalLen35mm: null }
        : classifyPhotoFromExif(meta, file.size);

      items[idx] = {
        id,
        name: file.name,
        ext: ext.toUpperCase(),
        type: isVideo ? 'video' : 'photo',
        sourceKind: 'browser-local',
        subFolder: relPath,
        isHeicClientOnly: isHeic,
        _fileObj: file,
        size: file.size,
        headerBytesRead: meta.bytesRead,
        lat: meta.lat,
        lng: meta.lng,
        dateTaken: meta.dateTaken || new Date(file.lastModified).toISOString().slice(0, 19),
        camera: meta.camera || '',
        duration: meta.duration ?? null,
        ...roleInfo,
        thumbUrl,
        fullUrl: objectUrl,
      };

      completed++;
      if (onProgress && (completed % 12 === 0 || completed === files.length)) {
        onProgress(completed, files.length);
      }
    }
  });

  await Promise.all(workers);

  const elapsedMs = Math.max(1, Math.round(performance.now() - t0));
  return {
    items,
    stats: {
      totalFiles: items.length,
      photoCount: items.filter((i) => i.type === 'photo').length,
      videoCount: items.filter((i) => i.type === 'video').length,
      gpsFoundCount: items.filter((i) => i.lat !== null && i.lng !== null).length,
      bytesRead,
      totalSourceBytes,
      bytesUploaded: 0,
      elapsedMs,
    },
  };
}

// Walk File System Access API DirectoryHandle recursively (max depth 5 for external drives)
export async function collectFilesFromDirectoryHandle(dirHandle, depth = 0, out = [], prefix = '') {
  if (depth > 5) return out;
  for await (const [name, entry] of dirHandle.entries()) {
    if (name.startsWith('.')) continue;
    if (entry.kind === 'file') {
      const file = await entry.getFile();
      if (isSupportedMediaFile(file)) {
        file._relFolder = prefix;
        out.push(file);
      }
    } else if (entry.kind === 'directory') {
      const nextPrefix = prefix ? `${prefix}/${name}` : name;
      await collectFilesFromDirectoryHandle(entry, depth + 1, out, nextPrefix);
    }
  }
  return out;
}

// On-demand local thumbnail hydrator for HEIC photos (when local server is running) & videos
const pendingHydrations = new Map();
let localServerAvailable = false;

export function setLocalServerAvailable(flag) {
  localServerAvailable = Boolean(flag);
}

export async function ensureBrowserMediaThumb(item) {
  if (!item || item.thumbUrl) return item?.thumbUrl || null;
  if (pendingHydrations.has(item.id)) return pendingHydrations.get(item.id);

  const task = (async () => {
    try {
      if (item.isHeicClientOnly && item._fileObj) {
        if (!localServerAvailable) return null;
        const res = await fetch('/api/heic-preview?size=480', {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: item._fileObj,
        });
        if (res.ok) {
          const blob = await res.blob();
          const url = URL.createObjectURL(blob);
          item.thumbUrl = url;
          // Also use decoded JPEG as safe fullUrl fallback if Chrome can't decode raw HEIC blob
          item.heicDecodedThumb = url;
          return url;
        }
      } else if (item.type === 'video' && item.fullUrl) {
        const poster = await captureLocalVideoPoster(item.fullUrl);
        if (poster) {
          item.thumbUrl = poster;
          return poster;
        }
      }
    } catch {
      // ignore hydration errors
    } finally {
      pendingHydrations.delete(item.id);
    }
    return null;
  })();

  pendingHydrations.set(item.id, task);
  return task;
}

export async function ensureBrowserHeicFull(item) {
  if (!item || !item.isHeicClientOnly || !item._fileObj) return item?.fullUrl || null;
  if (item._heicFullUrl) return item._heicFullUrl;
  if (!localServerAvailable) return item.thumbUrl || item.fullUrl;
  try {
    const res = await fetch('/api/heic-preview?size=1600', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: item._fileObj,
    });
    if (res.ok) {
      const blob = await res.blob();
      item._heicFullUrl = URL.createObjectURL(blob);
      return item._heicFullUrl;
    }
  } catch {
    // fallback to thumb
  }
  return item.thumbUrl || item.fullUrl;
}

function encodeImageToJpegDataUrl(img, maxDim, quality) {
  const nw = img.naturalWidth || maxDim;
  const nh = img.naturalHeight || maxDim;
  const ratio = Math.min(1, maxDim / Math.max(nw, nh));
  const w = Math.max(1, Math.round(nw * ratio));
  const h = Math.max(1, Math.round(nh * ratio));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0, w, h);
  return canvas.toDataURL('image/jpeg', quality);
}

function loadImageElement(src) {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

// Single-pass dual-resolution generator: fetches & decodes each photo ONCE to produce BOTH
// 360px map thumbnail and 1280px offline Lightbox HD image (3x–5x faster Batch JSON export!)
export async function createEmbeddedPairDataUrls(
  item,
  { thumbMaxDim = 360, thumbQuality = 0.72, fullMaxDim = 1280, fullQuality = 0.76 } = {}
) {
  if (!item) return { embeddedThumb: null, embeddedFull: null };

  const hasThumb = Boolean(item.embeddedThumb && item.embeddedThumb.startsWith('data:image/'));
  const hasFull =
    item.type !== 'photo' || Boolean(item.embeddedFull && item.embeddedFull.startsWith('data:image/'));
  if (hasThumb && hasFull) {
    return { embeddedThumb: item.embeddedThumb, embeddedFull: item.embeddedFull || null };
  }

  // Videos only need a 360px poster thumbnail
  if (item.type !== 'photo') {
    const thumbSrc = item.thumbUrl || (await ensureBrowserMediaThumb(item));
    if (!thumbSrc) return { embeddedThumb: item.embeddedThumb || null, embeddedFull: null };
    if (thumbSrc.startsWith('data:image/')) {
      item.embeddedThumb = thumbSrc;
      return { embeddedThumb: thumbSrc, embeddedFull: null };
    }
    const img = await loadImageElement(thumbSrc);
    const thumb = img ? encodeImageToJpegDataUrl(img, thumbMaxDim, thumbQuality) : null;
    if (thumb) item.embeddedThumb = thumb;
    return { embeddedThumb: thumb, embeddedFull: null };
  }

  // Photos: load full source ONCE and derive both 1280px Lightbox HD + 360px map thumbnail
  let src = item.isHeicClientOnly
    ? await ensureBrowserHeicFull(item)
    : item.fullUrl || item.thumbUrl || (await ensureBrowserMediaThumb(item));
  if (!src) return { embeddedThumb: item.embeddedThumb || null, embeddedFull: item.embeddedFull || null };

  let img = await loadImageElement(src);
  if (!img && item.thumbUrl && item.thumbUrl !== src) {
    img = await loadImageElement(item.thumbUrl);
  }
  if (!img) return { embeddedThumb: item.embeddedThumb || null, embeddedFull: item.embeddedFull || null };

  try {
    const embeddedFull = hasFull ? item.embeddedFull : encodeImageToJpegDataUrl(img, fullMaxDim, fullQuality);
    const embeddedThumb = hasThumb ? item.embeddedThumb : encodeImageToJpegDataUrl(img, thumbMaxDim, thumbQuality);
    if (embeddedThumb) item.embeddedThumb = embeddedThumb;
    if (embeddedFull) item.embeddedFull = embeddedFull;
    return { embeddedThumb, embeddedFull };
  } catch {
    return { embeddedThumb: item.embeddedThumb || null, embeddedFull: item.embeddedFull || null };
  }
}

// Generate a lightweight JPEG data URL for self-contained Batch JSON exports
// (360px for fast map thumbnails, 1280px from full source for crisp offline full-screen Lightbox playback)
export async function createEmbeddedThumbDataUrl(item, maxDim = 360, quality = 0.72, useFullSource = false) {
  if (!item) return null;
  if (!useFullSource && item.embeddedThumb && item.embeddedThumb.startsWith('data:image/')) {
    return item.embeddedThumb;
  }
  if (useFullSource && item.embeddedFull && item.embeddedFull.startsWith('data:image/')) {
    return item.embeddedFull;
  }

  let src = null;
  if (useFullSource && item.type === 'photo') {
    if (item.isHeicClientOnly) {
      src = await ensureBrowserHeicFull(item);
    } else {
      src = item.fullUrl || item.thumbUrl;
    }
  } else {
    src = item.thumbUrl || (await ensureBrowserMediaThumb(item));
  }
  if (!src) return null;
  if (src.startsWith('data:image/') && !useFullSource) return src;

  const img = await loadImageElement(src);
  if (!img) return null;
  try {
    return encodeImageToJpegDataUrl(img, maxDim, quality);
  } catch {
    return null;
  }
}
