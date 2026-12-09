import {
  grabFilesClientSide,
  collectFilesFromDirectoryHandle,
  ensureBrowserMediaThumb,
  ensureBrowserHeicFull,
  createEmbeddedPairDataUrls,
  setLocalServerAvailable,
} from './exif-grabber.js';
import {
  clusterMediaIntoSpots,
  formatBytes,
  formatCoord,
  formatDateShort,
  formatDateTime,
  formatDuration,
  guessPlaceInstant,
  haversineKm,
  reverseGeocodeOnline,
} from './geo-utils.js';

// ---------------------------------------------------------------------------
// Application State
// ---------------------------------------------------------------------------

const STORAGE_KEY = 'footprint_atlas_state_v1';

const state = {
  mediaById: new Map(),      // id -> MediaItem
  spots: [],                 // Spot[]
  unlocatedIds: [],          // Media IDs without GPS
  selectedSpotId: null,
  activeRegion: 'ALL',
  filterMode: 'all',         // 'all' | 'video' | 'open-slots'
  spotSearchQuery: '',       // Instant spot / country filter in left rail
  clusterRadiusKm: 15,
  pinStyle: 'compact',       // Default compact markers per user preference ('compact' | 'collage')
  showRoutes: false,         // Default unchecked per user preference
  basemap: 'topo',           // 'topo' | 'osm' | 'satellite' | 'dark'
  addSpotMode: false,
  hasLocalServer: false,     // Auto-detected at startup; false on static hosting (e.g. GitHub Pages)
  workspaceDir: '',
  smartTwoPhotoAuto: true,   // Auto-curate randomized distinctive photos on large grabs
  smartPhotoTarget: 5,       // User-customizable per-spot photo count (default 5)
  smartKeepSelfie: true,     // Whether to reserve 1 selfie when randomly picking/swapping photos
  smartTwoPhotoActive: false,
  folderBrowser: {
    currentDir: '',
    parentDir: null,
    rootMediaCount: 0,
    subfolders: [],
    selectedSubdirs: new Set(),
    scanMode: 'replace',     // 'replace' | 'merge'
    recursive: true,         // Default true so nested trip folders on external drives scan automatically
  },
  batchImportMode: 'merge',  // 'merge' | 'replace'
  importedBatches: [],       // [{ name, spotCount, mediaCount }]
  importedBatchPaths: new Set(),  // Disk fullPaths of currently imported JSONs
  importedBatchNames: new Set(),  // Filenames & batchNames of currently imported JSONs
  pendingAutoCheckBatches: new Set(), // Newly imported keys to auto-check when disk list renders
  diskBatchFiles: [],        // Discovered local batch JSON files
  selectedDiskBatches: new Set(),
  relinkedSourceDirs: [],    // Recently connected original disk folders for batch JSON candidate relink
  playback: {
    active: false,
    paused: false,
    completed: false,
    phase: 'traveling',      // 'traveling' (map route glide) | 'lightbox' (full-screen 1s photo cycling) | 'completed'
    country: '',
    stops: [],               // [{ spot, photos: [MediaItem...] }] — cycles all spot photos 1s each in lightbox
    index: 0,
    photoIndex: 0,
    dwellMs: 2000,           // Default 2 seconds per photo in full-screen lightbox
    travelTimer: null,
    stepStartedAt: 0,
    elapsedBeforePause: 0,
    rafId: null,
    legRafId: null,
  },
  stats: {
    totalFiles: 0,
    gpsFoundCount: 0,
    bytesRead: 0,
    bytesUploaded: 0,
    elapsedMs: 0,
  },
  // Persisted overrides (names, regions, slotLimit, order, notes, custom spots, excluded removed media, drag-merged pins)
  savedOverrides: {
    spotsById: {},
    customSpots: [],
    excludedMediaIds: [],
    pinnedMediaToSpot: {},
  },
  excludedMediaIds: new Set(),
  lightbox: {
    spotId: null,
    mediaIds: [],
    index: 0,
    autoplay: false,
    timer: null,
  },
};

// Leaflet references
let map;
let tileLayer;
let tileOverlayLayer;
let markerLayer;
let routeLayer;
let playbackLayer;
const markersBySpotId = new Map();

const BASEMAPS = {
  topo: {
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}',
    attribution: 'Tiles &copy; Esri',
    maxZoom: 18,
  },
  osm: {
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution: '&copy; OpenStreetMap contributors',
    maxZoom: 19,
  },
  satellite: {
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    overlayUrl: 'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',
    attribution: 'Tiles &copy; Esri',
    maxZoom: 18,
  },
  dark: {
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}',
    overlayUrl: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}',
    attribution: 'Tiles &copy; Esri',
    maxZoom: 16,
  },
};

// ---------------------------------------------------------------------------
// DOM Helpers & Toast
// ---------------------------------------------------------------------------

const $ = (id) => document.getElementById(id);

let toastTimer;
function showToast(msg, duration = 3000) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, duration);
}

function refreshIcons() {
  if (!window.lucide || typeof window.lucide.createIcons !== 'function') return;
  // O(1) short-circuit when no unrendered <i data-lucide> placeholders remain in DOM
  if (!document.querySelector('i[data-lucide]')) return;
  window.lucide.createIcons();
}

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ---------------------------------------------------------------------------
// Persistence (Metadata & Custom Slot Layout ONLY — 0 B Media Uploaded)
// ---------------------------------------------------------------------------

function loadOverridesFromStorage() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        const excluded = Array.isArray(parsed.excludedMediaIds) ? parsed.excludedMediaIds : [];
        state.savedOverrides = {
          spotsById: parsed.spotsById || {},
          customSpots: Array.isArray(parsed.customSpots) ? parsed.customSpots : [],
          excludedMediaIds: excluded,
          pinnedMediaToSpot:
            parsed.pinnedMediaToSpot && typeof parsed.pinnedMediaToSpot === 'object'
              ? parsed.pinnedMediaToSpot
              : {},
        };
        state.excludedMediaIds = new Set(excluded);
      }
    }
  } catch {
    // ignore storage errors
  }
}

async function syncOverridesFromServer() {
  if (!state.hasLocalServer) return;
  try {
    const res = await fetch('/api/state');
    if (!res.ok) return;
    const data = await res.json();
    if (data && data.spotsById) {
      const mergedExcluded = Array.from(
        new Set([
          ...(Array.isArray(data.excludedMediaIds) ? data.excludedMediaIds : []),
          ...(state.savedOverrides.excludedMediaIds || []),
        ])
      );
      state.savedOverrides = {
        spotsById: { ...(data.spotsById || {}), ...(state.savedOverrides.spotsById || {}) },
        customSpots:
          state.savedOverrides.customSpots.length > 0
            ? state.savedOverrides.customSpots
            : data.customSpots || [],
        excludedMediaIds: mergedExcluded,
        pinnedMediaToSpot: {
          ...(data.pinnedMediaToSpot || {}),
          ...(state.savedOverrides.pinnedMediaToSpot || {}),
        },
      };
      state.excludedMediaIds = new Set(mergedExcluded);
    }
  } catch {
    // standalone or offline
  }
}

let saveTimer;
function persistOverrides() {
  const spotsById = {};
  const customSpots = [];

  for (const spot of state.spots) {
    if (spot.isCustom) {
      customSpots.push({
        id: spot.id,
        name: spot.name,
        customName: true,
        customRegion: Boolean(spot.customRegion),
        region: spot.region,
        lat: spot.lat,
        lng: spot.lng,
        slotLimit: spot.slotLimit,
        mediaIds: spot.mediaIds.filter((id) => id.startsWith('local-')),
        note: spot.note,
        isCustom: true,
      });
    } else if (spot.mediaIds.length > 0) {
      spotsById[spot.id] = {
        id: spot.id,
        name: spot.name,
        customName: spot.customName,
        customRegion: Boolean(spot.customRegion),
        region: spot.region,
        lat: spot.lat,
        lng: spot.lng,
        slotLimit: spot.slotLimit,
        mediaIds: spot.mediaIds,
        note: spot.note,
      };
    }
  }

  state.savedOverrides = {
    spotsById,
    customSpots,
    excludedMediaIds: Array.from(state.excludedMediaIds),
    pinnedMediaToSpot: state.savedOverrides.pinnedMediaToSpot || {},
  };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state.savedOverrides));
  } catch {
    // ignore
  }

  if (!state.hasLocalServer) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fetch('/api/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(state.savedOverrides),
    }).catch(() => {});
  }, 450);
}

// ---------------------------------------------------------------------------
// Map Initialization & Route Arc Geometry
// ---------------------------------------------------------------------------

function initMap() {
  map = L.map('map', {
    center: [28, 70],
    zoom: 3,
    minZoom: 2,
    maxZoom: 19,
    zoomControl: false,
    worldCopyJump: true,
  });

  L.control.zoom({ position: 'bottomright' }).addTo(map);
  setBasemap(state.basemap);

  routeLayer = L.layerGroup().addTo(map);
  playbackLayer = L.layerGroup().addTo(map);
  markerLayer = L.layerGroup().addTo(map);

  map.on('click', (e) => {
    if (state.addSpotMode) {
      createCustomSpotAt(e.latlng.lat, e.latlng.lng);
      setAddSpotMode(false);
    }
  });

  map.on('zoomend', () => {
    renderMapMarkersAndRoutes();
    if (state.playback.active && !state.playback.legRafId) {
      drawCompletedPlaybackRoutes(state.playback.completed ? state.playback.stops.length - 1 : state.playback.index);
    }
    refreshIcons();
  });
}

function setBasemap(key) {
  const cfg = BASEMAPS[key] || BASEMAPS.topo;
  state.basemap = key;
  if (tileLayer) map.removeLayer(tileLayer);
  if (tileOverlayLayer) {
    map.removeLayer(tileOverlayLayer);
    tileOverlayLayer = null;
  }
  tileLayer = L.tileLayer(cfg.url, {
    attribution: cfg.attribution,
    maxZoom: cfg.maxZoom,
  }).addTo(map);
  if (cfg.overlayUrl) {
    tileOverlayLayer = L.tileLayer(cfg.overlayUrl, {
      maxZoom: cfg.maxZoom,
      opacity: 0.9,
    }).addTo(map);
  }

  $('atlas-shell').classList.toggle('basemap-dark', key === 'dark');
  document.querySelectorAll('.map-style-bar .style-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.basemap === key);
  });
}

function buildCurvedArc(p1, p2, steps = 28) {
  const lat1 = p1[0];
  const lng1 = p1[1];
  const lat2 = p2[0];
  const lng2 = p2[1];
  const midLat = (lat1 + lat2) / 2;
  const midLng = (lng1 + lng2) / 2;
  // Cosine-corrected longitude scale so arcs stay visually symmetric at all latitudes (equator to Europe)
  const cosLat = Math.max(0.25, Math.cos((midLat * Math.PI) / 180));
  const dx = (lng2 - lng1) * cosLat;
  const dy = lat2 - lat1;
  const dist = Math.hypot(dx, dy);
  if (dist < 1e-5) return [[lat1, lng1], [lat2, lng2]];

  const curve = Math.min(dist * 0.11, 2.2);
  const perpX = -dy / dist;
  const perpY = dx / dist;
  const ctrlLat = midLat + perpY * curve;
  const ctrlLng = midLng + (perpX * curve) / cosLat;

  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const inv = 1 - t;
    const lat = inv * inv * lat1 + 2 * inv * t * ctrlLat + t * t * lat2;
    const lng = inv * inv * lng1 + 2 * inv * t * ctrlLng + t * t * lng2;
    pts.push([lat, lng]);
  }
  return pts;
}

// ---------------------------------------------------------------------------
// Spot Building, Clustering & Background Reverse Geocoding
// ---------------------------------------------------------------------------

function rebuildSpotsFromMedia(preserveSelection = true, options = {}) {
  const { silent = false } = options;
  const prevSpotMap = new Map();
  for (const [id, ov] of Object.entries(state.savedOverrides.spotsById || {})) {
    prevSpotMap.set(id, ov);
  }
  for (const s of state.spots) {
    if (!s.isCustom) prevSpotMap.set(s.id, s);
  }

  const allMedia = Array.from(state.mediaById.values()).filter(
    (m) => !state.excludedMediaIds.has(m.id)
  );
  const clustered = clusterMediaIntoSpots(
    allMedia,
    state.clusterRadiusKm,
    prevSpotMap,
    state.savedOverrides.pinnedMediaToSpot || {}
  ).filter((s) => s.mediaIds.length > 0);

  // Merge any custom user-created spots
  const existingCustom = new Map();
  for (const cs of state.savedOverrides.customSpots || []) {
    existingCustom.set(cs.id, { ...cs, isCustom: true });
  }
  for (const s of state.spots) {
    if (s.isCustom) existingCustom.set(s.id, s);
  }

  // Ensure custom spot manually assigned mediaIds stay valid
  const customList = Array.from(existingCustom.values()).map((cs) => ({
    ...cs,
    mediaIds: (cs.mediaIds || []).filter((id) => state.mediaById.has(id)),
  }));

  // Never keep unlocated (no-GPS) files in state or UI
  state.unlocatedIds = [];

  state.spots = [...clustered, ...customList];

  if (!preserveSelection || !state.spots.some((s) => s.id === state.selectedSpotId)) {
    state.selectedSpotId = null;
  }

  if (!silent) {
    renderAll();
    enrichUnknownSpotNamesInBackground();
  }
}

async function enrichUnknownSpotNamesInBackground() {
  const targets = state.spots.filter((s) => s.needsGeocode && !s.customName);
  for (const spot of targets) {
    spot.needsGeocode = false;
    const found = await reverseGeocodeOnline(spot.lat, spot.lng);
    if (found) {
      let changed = false;
      if (!spot.customName && found.name) {
        spot.name = found.name;
        changed = true;
      }
      if (!spot.customRegion && found.region) {
        spot.region = found.region;
        changed = true;
      }
      if (changed) renderAll();
    }
    await new Promise((r) => setTimeout(r, 1100));
  }
}

function getSpotActiveMedia(spot) {
  return spot.mediaIds
    .slice(0, spot.slotLimit)
    .map((id) => state.mediaById.get(id))
    .filter(Boolean);
}

function getSpotOverflowMedia(spot) {
  return spot.mediaIds
    .slice(spot.slotLimit)
    .map((id) => state.mediaById.get(id))
    .filter(Boolean);
}

function getSpotCounts(spot) {
  const active = getSpotActiveMedia(spot);
  const photos = active.filter((m) => m.type === 'photo').length;
  const videos = active.filter((m) => m.type === 'video').length;
  return { filled: active.length, photos, videos, totalAssigned: spot.mediaIds.length };
}

function getFilteredSpots() {
  const q = state.spotSearchQuery.trim().toLowerCase();
  return state.spots.filter((spot) => {
    if (state.activeRegion !== 'ALL' && spot.region !== state.activeRegion) return false;
    if (q) {
      const hay = `${spot.name || ''} ${spot.region || ''} ${spot.note || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    const c = getSpotCounts(spot);
    if (state.filterMode === 'video' && c.videos === 0) return false;
    if (state.filterMode === 'open-slots' && c.filled >= spot.slotLimit) return false;
    return true;
  });
}

// ---------------------------------------------------------------------------
// Rendering: Telemetry, Region Bar, Map Markers, Routes, Rail, Drawer
// ---------------------------------------------------------------------------

function getDisplayThumbSrc(media) {
  if (!media) return '';
  return media.thumbUrl || media.embeddedThumb || media.embeddedFull || '';
}

function getDisplayFullSrc(media) {
  if (!media) return '';
  if (media.isHeicClientOnly) {
    return media._heicFullUrl || media.thumbUrl || media.embeddedFull || media.embeddedThumb || '';
  }
  return media.fullUrl || media.embeddedFull || media.thumbUrl || media.embeddedThumb || '';
}

function getOfflineFullFallback(media) {
  if (!media) return '';
  return media.embeddedFull || media.embeddedThumb || '';
}

function sanitizeEmbeddedImageUrl(val) {
  if (typeof val !== 'string' || !val) return null;
  return /^data:image\/(?:jpeg|jpg|png|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i.test(val) ? val : null;
}

function buildResilientThumbImg(media, altText = '') {
  const primary = getDisplayThumbSrc(media);
  const rawFallback = media?.embeddedThumb && media.embeddedThumb !== primary ? media.embeddedThumb : '';
  const fallback = sanitizeEmbeddedImageUrl(rawFallback) || '';
  if (!primary) {
    const label = media?.isHeicClientOnly ? '解碼 HEIC...' : media?.ext || 'MEDIA';
    return `<div class="slot-media-fallback"><span>${escapeHtml(label)}</span></div>`;
  }
  const fbAttr = fallback ? `data-fallback-src="${escapeHtml(fallback)}"` : '';
  return `<img src="${escapeHtml(primary)}" alt="${escapeHtml(altText)}" loading="lazy" data-hide-on-error="1" ${fbAttr} />`;
}

let hydrationRunning = false;
async function hydrateVisibleThumbnails() {
  if (hydrationRunning) return;
  const targets = [];
  for (const spot of state.spots) {
    for (const m of getSpotActiveMedia(spot)) {
      if (!m.thumbUrl && !m.embeddedThumb && (m.isHeicClientOnly || (m.type === 'video' && m.sourceKind === 'browser-local')) && !m._hydrationAttempted) {
        targets.push(m);
      }
    }
  }
  if (targets.length === 0) return;

  hydrationRunning = true;
  let updatedAny = false;
  let idx = 0;
  const workers = Array.from({ length: Math.min(4, targets.length) }, async () => {
    while (idx < targets.length) {
      const m = targets[idx++];
      m._hydrationAttempted = true;
      const url = await ensureBrowserMediaThumb(m);
      if (url) updatedAny = true;
    }
  });
  await Promise.all(workers);
  hydrationRunning = false;

  if (updatedAny) {
    renderMapMarkersAndRoutes();
    renderSpotRail();
    renderSpotDrawer();
    if (state.playback.active) renderJourneyPlayer();
    refreshIcons();
  }
}

function renderAll() {
  renderTelemetry();
  renderRegionBar();
  renderMapMarkersAndRoutes();
  renderSpotRail();
  renderSpotDrawer();
  refreshIcons();
  hydrateVisibleThumbnails();
}

function renderTelemetry() {
  const totalMedia = state.mediaById.size;
  const spotCount = state.spots.length;
  const ms = state.stats.elapsedMs || 0;
  $('telemetry-summary').textContent = `${totalMedia} 來源・${spotCount} 景點・0 B 上傳`;

  $('tele-total').textContent = `${totalMedia}`;
  $('tele-gps').textContent = `${Array.from(state.mediaById.values()).filter((m) => m.lat !== null).length}`;
  $('tele-read').textContent = formatBytes(state.stats.bytesRead);
  $('tele-ms').textContent = `${ms} ms`;
}

function renderRegionBar() {
  const countsByRegion = new Map();
  const playableSpotsByRegion = new Map();
  const playablePhotosByRegion = new Map();
  for (const spot of state.spots) {
    const n = Math.max(1, spot.mediaIds.length);
    countsByRegion.set(spot.region, (countsByRegion.get(spot.region) || 0) + n);
    const photos = getPlayablePhotosForSpot(spot);
    if (photos.length > 0) {
      playableSpotsByRegion.set(spot.region, (playableSpotsByRegion.get(spot.region) || 0) + 1);
      playablePhotosByRegion.set(
        spot.region,
        (playablePhotosByRegion.get(spot.region) || 0) + photos.length
      );
    }
  }

  const bar = $('region-bar');
  const totalCount = state.mediaById.size;
  const chips = [
    `<button type="button" class="region-chip ${state.activeRegion === 'ALL' ? 'active' : ''}" data-region="ALL">
      <span>全球全覽</span>
      <span class="region-count">${totalCount}</span>
    </button>`,
  ];

  for (const [region, count] of countsByRegion.entries()) {
    chips.push(
      `<button type="button" class="region-chip ${state.activeRegion === region ? 'active' : ''}" data-region="${escapeHtml(region)}">
        <span>${escapeHtml(region)}</span>
        <span class="region-count">${count}</span>
      </button>`
    );
  }

  bar.innerHTML = chips.join('');

  // Update 1-click country autoplay button label & dropdown menu (ONLY countries with real photos)
  const playBtn = $('btn-play-country-route');
  const playLabel = $('play-country-label');
  const compactMobile = window.innerWidth <= 720;
  if (state.playback.active) {
    playBtn.classList.add('is-playing');
    if (compactMobile) {
      playLabel.textContent = state.playback.country;
    } else if (state.playback.completed) {
      playLabel.textContent = `已完成：${state.playback.country}`;
    } else if (state.playback.paused) {
      playLabel.textContent = `已暫停：${state.playback.country}`;
    } else {
      playLabel.textContent = `播放中：${state.playback.country}`;
    }
  } else {
    playBtn.classList.remove('is-playing');
    if (compactMobile) {
      playLabel.textContent =
        state.activeRegion !== 'ALL' ? `播放${state.activeRegion}` : '播放路線';
    } else {
      playLabel.textContent =
        state.activeRegion !== 'ALL' ? `播放${state.activeRegion}路線` : '播放國家路線';
    }
  }

  const optHost = $('country-play-options');
  const playableRegions = Array.from(playableSpotsByRegion.entries());
  if (playableRegions.length === 0) {
    optHost.innerHTML = `<div class="subfolder-empty">目前沒有包含照片的景點可供播放</div>`;
  } else {
    optHost.innerHTML = playableRegions
      .map(
        ([region, spotCount]) => `
        <button type="button" class="country-play-opt" data-play-country="${escapeHtml(region)}">
          <span class="country-play-opt-left">
            <i data-lucide="play"></i>
            <span>${escapeHtml(region)}</span>
          </span>
          <span class="country-play-opt-meta">${spotCount} 景點・${playablePhotosByRegion.get(region) || spotCount} 張照片</span>
        </button>
      `
      )
      .join('');
  }
}

function buildCollageMarkerHtml(spot, isSelected) {
  const active = getSpotActiveMedia(spot);
  const filled = active.length;
  const quotaText = `${filled}/${spot.slotLimit}`;
  const isPlayingStop =
    state.playback.active &&
    state.playback.stops[state.playback.index]?.spot?.id === spot.id;
  const activeClasses = `${isSelected || isPlayingStop ? 'is-selected' : ''} ${isPlayingStop ? 'is-playing-stop' : ''}`.trim();

  if (state.pinStyle === 'compact') {
    const cover = active[0];
    const thumbHtml = cover ? buildResilientThumbImg(cover, spot.name) : `<i data-lucide="map-pin"></i>`;
    return `
      <div class="compact-pin ${activeClasses}" data-spot-id="${escapeHtml(spot.id)}">
        <div class="compact-circle">${thumbHtml}</div>
        <span class="compact-badge">${quotaText}</span>
        <div class="compact-label">${escapeHtml(spot.name)}</div>
      </div>
    `;
  }

  // Collage Mode: adapts cleanly to 0, 1, 2, 3, or 4+ filled items
  let mosaicHtml = '';
  if (filled === 0) {
    mosaicHtml = `
      <div class="collage-mosaic layout-empty">
        <i data-lucide="image-plus"></i>
        <span>待放 ${spot.slotLimit} 格</span>
      </div>
    `;
  } else {
    const displayCount = Math.min(filled, 4);
    const extraCount = filled - 4;
    const tiles = active.slice(0, displayCount).map((m, idx) => {
      const isLastWithExtra = idx === 3 && extraCount > 0;
      const imgTag = buildResilientThumbImg(m, m.name);
      const videoTag =
        m.type === 'video' && !isLastWithExtra
          ? `<span class="mosaic-video-badge" aria-label="影片"><i data-lucide="play"></i></span>`
          : '';
      const moreTag = isLastWithExtra
        ? `<span class="mosaic-more-badge">+${extraCount + 1}</span>`
        : '';
      return `<div class="mosaic-tile">${imgTag}${videoTag}${moreTag}</div>`;
    });

    mosaicHtml = `<div class="collage-mosaic layout-${displayCount}">${tiles.join('')}</div>`;
  }

  return `
    <div class="collage-pin ${activeClasses}" data-spot-id="${escapeHtml(spot.id)}">
      <div class="collage-card">
        ${mosaicHtml}
        <div class="collage-label-row">
          <span class="collage-spot-title">${escapeHtml(spot.name)}</span>
          <span class="collage-quota-tag" title="已放 / 自訂上限">${quotaText}</span>
        </div>
      </div>
      <div class="collage-stem"></div>
      <div class="collage-dot"></div>
    </div>
  `;
}

function buildRegionClusterMarkerHtml(groupSpots) {
  const allActive = [];
  let totalQuota = 0;
  for (const s of groupSpots) {
    totalQuota += s.slotLimit;
    for (const m of getSpotActiveMedia(s)) {
      allActive.push(m);
    }
  }
  const regionName = groupSpots[0].region;
  const filled = allActive.length;

  if (state.pinStyle === 'compact') {
    const cover = allActive[0];
    const thumbHtml = cover ? buildResilientThumbImg(cover, regionName) : `<i data-lucide="map-pin"></i>`;
    return `
      <div class="compact-pin is-region-cluster">
        <div class="compact-circle">${thumbHtml}</div>
        <span class="compact-badge">${groupSpots.length} 站</span>
        <div class="compact-label">${escapeHtml(regionName)}・${groupSpots.length} 景點</div>
      </div>
    `;
  }

  const displayCount = Math.min(filled, 4);
  const extraCount = filled - 4;

  let mosaicHtml = '';
  if (filled === 0) {
    mosaicHtml = `
      <div class="collage-mosaic layout-empty">
        <i data-lucide="map-pin"></i>
        <span>${groupSpots.length} 景點</span>
      </div>
    `;
  } else {
    const tiles = allActive.slice(0, displayCount).map((m, idx) => {
      const isLastWithExtra = idx === 3 && extraCount > 0;
      const imgTag = buildResilientThumbImg(m, m.name);
      const videoTag =
        m.type === 'video' && !isLastWithExtra
          ? `<span class="mosaic-video-badge" aria-label="影片"><i data-lucide="play"></i></span>`
          : '';
      const moreTag = isLastWithExtra
        ? `<span class="mosaic-more-badge">+${extraCount + 1}</span>`
        : '';
      return `<div class="mosaic-tile">${imgTag}${videoTag}${moreTag}</div>`;
    });
    mosaicHtml = `<div class="collage-mosaic layout-${displayCount}">${tiles.join('')}</div>`;
  }

  return `
    <div class="collage-pin is-region-cluster">
      <div class="collage-card">
        ${mosaicHtml}
        <div class="collage-label-row">
          <span class="collage-spot-title">${escapeHtml(regionName)}・${groupSpots.length} 景點</span>
          <span class="collage-quota-tag" title="本區媒體數 / 總格數">${filled}/${totalQuota}</span>
        </div>
      </div>
      <div class="collage-stem"></div>
      <div class="collage-dot"></div>
    </div>
  `;
}

function groupOverlappingSpotsForZoom(visibleSpots) {
  // During country playback, NEVER collapse spots into regional clusters so every stop name is visible!
  if (!map || visibleSpots.length <= 1 || state.playback.active) {
    return visibleSpots.map((s) => ({ type: 'spot', spot: s }));
  }

  const zoom = map.getZoom();
  // Threshold in screen pixels: condense colliding nearby pins at wide zoom levels
  const thresholdPx = zoom <= 4 ? 135 : zoom <= 6 ? 88 : 0;
  if (thresholdPx === 0) {
    return visibleSpots.map((s) => ({ type: 'spot', spot: s }));
  }

  const pts = visibleSpots.map((s) => ({
    spot: s,
    px: map.latLngToContainerPoint([s.lat, s.lng]),
  }));

  const visited = new Set();
  const clusters = [];

  for (let i = 0; i < pts.length; i++) {
    if (visited.has(i)) continue;
    visited.add(i);
    const queue = [i];
    const group = [pts[i].spot];

    while (queue.length > 0) {
      const cur = queue.shift();
      for (let j = 0; j < pts.length; j++) {
        if (visited.has(j)) continue;
        // Only merge spots within the same region when zoomed out
        if (pts[j].spot.region !== pts[cur].spot.region) continue;
        const dist = pts[cur].px.distanceTo(pts[j].px);
        if (dist <= thresholdPx) {
          visited.add(j);
          queue.push(j);
          group.push(pts[j].spot);
        }
      }
    }

    if (group.length === 1) {
      clusters.push({ type: 'spot', spot: group[0] });
    } else {
      const lat = group.reduce((sum, s) => sum + s.lat, 0) / group.length;
      const lng = group.reduce((sum, s) => sum + s.lng, 0) / group.length;
      clusters.push({ type: 'cluster', spots: group, lat, lng });
    }
  }

  return clusters;
}

function renderMapMarkersAndRoutes() {
  markerLayer.clearLayers();
  routeLayer.clearLayers();
  markersBySpotId.clear();

  const visibleSpots = getFilteredSpots();
  const renderItems = groupOverlappingSpotsForZoom(visibleSpots);

  // Draw graceful curved chronological route arcs
  if (state.showRoutes && visibleSpots.length > 1) {
    const zoom = map ? map.getZoom() : 3;
    if (zoom <= 4 && renderItems.length > 1) {
      // Inter-regional chronological footprint arc across the globe
      const sortedNodes = [...renderItems].sort((a, b) => {
        const da = a.type === 'spot' ? a.spot.firstDate : a.spots[0].firstDate;
        const db = b.type === 'spot' ? b.spot.firstDate : b.spots[0].firstDate;
        return (da || '').localeCompare(db || '');
      });
      for (let i = 0; i < sortedNodes.length - 1; i++) {
        const a = sortedNodes[i];
        const b = sortedNodes[i + 1];
        const p1 = a.type === 'spot' ? [a.spot.lat, a.spot.lng] : [a.lat, a.lng];
        const p2 = b.type === 'spot' ? [b.spot.lat, b.spot.lng] : [b.lat, b.lng];
        const arcPts = buildCurvedArc(p1, p2, 28);
        L.polyline(arcPts, {
          color: '#C84B31',
          weight: 2.2,
          opacity: 0.62,
          dashArray: '6 8',
          lineCap: 'round',
          interactive: false,
        }).addTo(routeLayer);
      }
    } else {
      const byRegion = new Map();
      for (const s of visibleSpots) {
        if (!byRegion.has(s.region)) byRegion.set(s.region, []);
        byRegion.get(s.region).push(s);
      }

      for (const group of byRegion.values()) {
        if (group.length < 2) continue;
        for (let i = 0; i < group.length - 1; i++) {
          const arcPts = buildCurvedArc([group[i].lat, group[i].lng], [group[i + 1].lat, group[i + 1].lng]);
          L.polyline(arcPts, {
            color: '#C84B31',
            weight: 2.3,
            opacity: 0.7,
            dashArray: '5 7',
            lineCap: 'round',
            interactive: false,
          }).addTo(routeLayer);
        }
      }
    }
  }

  // Render markers (individual spots or zoom-condensed regional collage clusters)
  for (const item of renderItems) {
    if (item.type === 'cluster') {
      const icon = L.divIcon({
        className: 'footprint-marker-wrap',
        html: buildRegionClusterMarkerHtml(item.spots),
        iconSize: [0, 0],
        iconAnchor: [0, 0],
      });
      const marker = L.marker([item.lat, item.lng], { icon, zIndexOffset: 250 });
      marker.on('click', (e) => {
        L.DomEvent.stopPropagation(e);
        const bounds = L.latLngBounds(item.spots.map((s) => [s.lat, s.lng]));
        const leftPad = $('spot-rail').classList.contains('collapsed') ? 80 : 350;
        const rightPad = state.selectedSpotId ? 440 : 100;
        map.flyToBounds(bounds, {
          paddingTopLeft: [leftPad, 120],
          paddingBottomRight: [rightPad, 110],
          maxZoom: 11,
          duration: 0.8,
        });
      });
      marker.addTo(markerLayer);
      continue;
    }

    const spot = item.spot;
    const isSelected = spot.id === state.selectedSpotId;
    const isPlayingStop =
      state.playback.active &&
      state.playback.stops[state.playback.index]?.spot?.id === spot.id;
    const icon = L.divIcon({
      className: 'footprint-marker-wrap',
      html: buildCollageMarkerHtml(spot, isSelected),
      iconSize: [0, 0],
      iconAnchor: [0, 0],
    });

    const marker = L.marker([spot.lat, spot.lng], {
      icon,
      zIndexOffset: isPlayingStop ? 1200 : isSelected ? 1000 : 120,
    });

    marker.on('click', (e) => {
      L.DomEvent.stopPropagation(e);
      selectSpot(spot.id, true);
    });
    marker.on('mouseover', () => {
      if (spot.id !== state.selectedSpotId) marker.setZIndexOffset(900);
    });
    marker.on('mouseout', () => {
      if (spot.id !== state.selectedSpotId) marker.setZIndexOffset(120);
    });

    marker.addTo(markerLayer);
    markersBySpotId.set(spot.id, marker);
  }
}

const FALLBACK_REGIONS = new Set(['歐洲', '東亞', '東南亞', '美洲', '大洋洲', '探索足跡']);
const COMMON_TRAVEL_COUNTRIES = [
  '日本', '義大利', '馬來西亞', '台灣', '法國', '瑞士', '德國', '奧地利',
  '西班牙', '英國', '荷蘭', '韓國', '泰國', '新加坡', '香港', '美國',
  '澳洲', '紐西蘭', '加拿大', '希臘', '葡萄牙', '捷克', '比利時', '越南', '印尼',
];

function getKnownMapCountries(excludeRegion = '') {
  const mapRegions = Array.from(new Set(state.spots.map((s) => s.region).filter(Boolean)));
  const concrete = mapRegions.filter((r) => !FALLBACK_REGIONS.has(r) && r !== excludeRegion);
  const common = COMMON_TRAVEL_COUNTRIES.filter((c) => !concrete.includes(c) && c !== excludeRegion);
  return { concrete, common };
}

function buildCountryOptionsHtml(currentRegion, { includeCustom = true, placeholder = '' } = {}) {
  const { concrete, common } = getKnownMapCountries();
  const parts = [];
  if (placeholder) {
    parts.push(`<option value="">${escapeHtml(placeholder)}</option>`);
  }
  const currentInLists = concrete.includes(currentRegion) || common.includes(currentRegion);
  if (currentRegion && !placeholder && !currentInLists) {
    const label = FALLBACK_REGIONS.has(currentRegion)
      ? `${currentRegion}（點此歸入國家）`
      : currentRegion;
    parts.push(`<option value="${escapeHtml(currentRegion)}" selected>${escapeHtml(label)}</option>`);
  }
  if (concrete.length > 0) {
    parts.push(
      `<optgroup label="地圖現有國家">${concrete
        .filter((r) => !placeholder || r !== currentRegion)
        .map(
          (r) =>
            `<option value="${escapeHtml(r)}" ${!placeholder && r === currentRegion ? 'selected' : ''}>${escapeHtml(r)}</option>`
        )
        .join('')}</optgroup>`
    );
  }
  if (common.length > 0) {
    parts.push(
      `<optgroup label="常用旅遊國家">${common
        .filter((r) => !placeholder || r !== currentRegion)
        .map(
          (r) =>
            `<option value="${escapeHtml(r)}" ${!placeholder && r === currentRegion ? 'selected' : ''}>${escapeHtml(r)}</option>`
        )
        .join('')}</optgroup>`
    );
  }
  if (includeCustom) {
    parts.push(`<option value="__custom__">＋ 自訂國家名稱...</option>`);
  }
  return parts.join('');
}

function assignSpotRegion(spotId, nextRegion) {
  const clean = String(nextRegion || '').trim();
  if (!clean) return false;
  const spot = state.spots.find((s) => s.id === spotId);
  if (!spot || spot.region === clean) return false;

  const prevRegion = spot.region;
  spot.region = clean;
  spot.customRegion = true;

  // If user is currently filtered on prevRegion and it became empty, follow the spot into its new country
  if (
    state.activeRegion === prevRegion &&
    !state.spots.some((s) => s.region === prevRegion)
  ) {
    state.activeRegion = clean;
  }

  persistOverrides();
  renderAll();
  showToast(`已將「${spot.name}」歸入國家「${clean}」`);
  return true;
}

function reassignRegionGroup(fromRegion, toRegion) {
  const cleanTarget = String(toRegion || '').trim();
  if (!fromRegion || !cleanTarget || fromRegion === cleanTarget) return;
  const targets = state.spots.filter((s) => s.region === fromRegion);
  if (targets.length === 0) return;

  for (const s of targets) {
    s.region = cleanTarget;
    s.customRegion = true;
  }
  if (state.activeRegion === fromRegion) {
    state.activeRegion = cleanTarget;
  }

  persistOverrides();
  renderAll();
  showToast(`已將「${fromRegion}」共 ${targets.length} 個景點歸入「${cleanTarget}」`, 4000);
}

function mergeSpotIntoTargetSpot(sourceSpotId, targetSpotId) {
  if (!sourceSpotId || !targetSpotId || sourceSpotId === targetSpotId) return false;
  const source = state.spots.find((s) => s.id === sourceSpotId);
  const target = state.spots.find((s) => s.id === targetSpotId);
  if (!source || !target) return false;

  const prevRegion = source.region;
  const sourceActiveIds = [...source.mediaIds];
  const sourcePool = [...(source.candidatePool || [])];
  const pinnedMap = state.savedOverrides.pinnedMediaToSpot || {};

  let movedCount = 0;
  for (const mid of sourceActiveIds) {
    if (!target.mediaIds.includes(mid)) {
      target.mediaIds.push(mid);
      movedCount++;
    }
    pinnedMap[mid] = target.id;
  }

  target.candidatePool = target.candidatePool || [];
  const existingPoolIds = new Set([
    ...target.mediaIds,
    ...target.candidatePool.map((c) => c.id),
  ]);
  for (const cand of sourcePool) {
    if (cand && !existingPoolIds.has(cand.id) && !state.excludedMediaIds.has(cand.id)) {
      target.candidatePool.push(cand);
      existingPoolIds.add(cand.id);
      movedCount++;
    }
    if (cand?.id) pinnedMap[cand.id] = target.id;
  }

  if (Array.isArray(source.offlineCandidates) && source.offlineCandidates.length > 0) {
    target.offlineCandidates = target.offlineCandidates || [];
    const seenOff = new Set([...existingPoolIds, ...target.offlineCandidates.map((c) => c.id)]);
    for (const oc of source.offlineCandidates) {
      if (oc && !seenOff.has(oc.id) && !state.excludedMediaIds.has(oc.id)) {
        target.offlineCandidates.push(oc);
        seenOff.add(oc.id);
      }
    }
  }
  if (Array.isArray(source.sourceDirs) && source.sourceDirs.length > 0) {
    target.sourceDirs = Array.from(new Set([...(target.sourceDirs || []), ...source.sourceDirs]));
  }

  state.savedOverrides.pinnedMediaToSpot = pinnedMap;

  // Expand target's visible slots up to 12 so newly merged photos show up immediately
  if (target.mediaIds.length > target.slotLimit) {
    target.slotLimit = Math.min(12, target.mediaIds.length);
  }
  if (source.note && (!target.note || !target.note.includes(source.note))) {
    target.note = target.note ? `${target.note}\n${source.note}` : source.note;
  }

  const dates = [target.firstDate, target.lastDate, source.firstDate, source.lastDate]
    .filter(Boolean)
    .sort();
  if (dates.length > 0) {
    target.firstDate = dates[0];
    target.lastDate = dates[dates.length - 1];
  }

  // Remove the merged source spot and select the target spot
  state.spots = state.spots.filter((s) => s.id !== source.id);
  state.selectedSpotId = target.id;

  if (
    state.activeRegion === prevRegion &&
    !state.spots.some((s) => s.region === prevRegion)
  ) {
    state.activeRegion = target.region;
  }

  persistOverrides();
  renderAll();
  showToast(
    `已將「${source.name}」（${movedCount} 筆影像）合併歸入「${target.name}」（${target.region}）`,
    4200
  );
  return true;
}

function removeSpotById(spotId) {
  const spot = state.spots.find((s) => s.id === spotId);
  if (!spot) return;

  if (state.playback.active && state.playback.stops.some((st) => st.spot.id === spotId)) {
    stopCountryPlayback(false);
  }

  const droppedIds = [...spot.mediaIds, ...(spot.candidatePool || []).map((c) => c.id)];
  for (const mid of droppedIds) {
    state.excludedMediaIds.add(mid);
  }

  state.spots = state.spots.filter((s) => s.id !== spot.id);
  if (state.selectedSpotId === spot.id) {
    state.selectedSpotId = null;
  }
  releaseUnusedMediaFromState(droppedIds, true);

  if (
    state.activeRegion !== 'ALL' &&
    !state.spots.some((s) => s.region === state.activeRegion)
  ) {
    state.activeRegion = 'ALL';
  }

  persistOverrides();
  renderAll();
  showToast(`已移除景點「${spot.name}」（硬碟原檔不受影響）`);
}

function removeRegionGroup(regionName) {
  if (!regionName) return;
  const targets = state.spots.filter((s) => s.region === regionName);
  if (targets.length === 0) return;

  if (state.playback.active && state.playback.country === regionName) {
    stopCountryPlayback(false);
  }

  const droppedIds = [];
  for (const spot of targets) {
    for (const mid of spot.mediaIds) {
      state.excludedMediaIds.add(mid);
      droppedIds.push(mid);
    }
    for (const cand of spot.candidatePool || []) {
      if (cand?.id) {
        state.excludedMediaIds.add(cand.id);
        droppedIds.push(cand.id);
      }
    }
  }

  const removedIdSet = new Set(targets.map((s) => s.id));
  state.spots = state.spots.filter((s) => !removedIdSet.has(s.id));
  if (state.selectedSpotId && removedIdSet.has(state.selectedSpotId)) {
    state.selectedSpotId = null;
  }
  if (state.activeRegion === regionName) {
    state.activeRegion = 'ALL';
  }

  releaseUnusedMediaFromState(droppedIds, true);
  persistOverrides();
  renderAll();
  showToast(`已移除「${regionName}」（共 ${targets.length} 個景點，硬碟原檔不受影響）`, 4000);
}

function renderSpotRail() {
  const listEl = $('spot-list');
  const visibleSpots = getFilteredSpots();

  if (visibleSpots.length === 0) {
    const emptyMsg =
      state.spots.length === 0
        ? '直接將照片、影片、資料夾或足跡 JSON 拖曳到地圖上，或點擊右上角「快速抓取 GPS」（0 B 上傳，完全在您的瀏覽器本機運算）。'
        : '目前篩選條件下沒有景點，可切換篩選或點擊右上角「快速抓取 GPS」。';
    const demoBtn =
      state.spots.length === 0
        ? `<div style="margin-top: 12px;"><button type="button" class="mini-pill-btn smart-apply-pill" data-load-demo-spots="1">載入 3 張示範足跡</button></div>`
        : '';
    listEl.innerHTML = `
      <div style="padding: 28px 14px; text-align: center; color: var(--ink-muted); font-size: 13px; line-height: 1.6;">
        <div>${emptyMsg}</div>
        ${demoBtn}
      </div>
    `;
    return;
  }

  // Group by Region preserving chronological appearance
  const groups = new Map();
  for (const spot of visibleSpots) {
    if (!groups.has(spot.region)) groups.set(spot.region, []);
    groups.get(spot.region).push(spot);
  }

  const parts = [];
  if (visibleSpots.length >= 2) {
    parts.push(`
      <div class="rail-drag-hint">
        <i data-lucide="move"></i>
        <span>可拖曳景點至其他「景點」合併，或拖至「國家」標題歸入</span>
      </div>
    `);
  }

  for (const [region, groupSpots] of groups.entries()) {
    const isFallback = FALLBACK_REGIONS.has(region);
    const playableCount = groupSpots.filter((s) => Boolean(pickPlayablePhotoForSpot(s))).length;
    const playBtnHtml =
      playableCount > 0
        ? `<button type="button" class="rail-play-btn" data-play-country="${escapeHtml(region)}" title="一鍵自動播放${escapeHtml(region)}足跡路線（${playableCount} 站照片）">
             <i data-lucide="play"></i>
             <span>播放</span>
           </button>`
        : '';
    const moveGroupHtml = isFallback
      ? `<select class="rail-group-move-select" data-move-region-group="${escapeHtml(region)}" title="將「${escapeHtml(region)}」內所有景點一次歸入指定國家" aria-label="將${escapeHtml(region)}全部景點歸入國家">
           ${buildCountryOptionsHtml(region, { includeCustom: false, placeholder: '歸入國家 ▾' })}
         </select>`
      : '';
    parts.push(`
      <div class="rail-group-heading" data-drop-region="${escapeHtml(region)}">
        <span class="rail-group-title-wrap">
          <span>${escapeHtml(region)}</span>
          <span class="rail-group-drop-pill">放開歸入</span>
        </span>
        <span class="rail-group-meta">
          ${moveGroupHtml}
          <span>${groupSpots.length} 景點</span>
          ${playBtnHtml}
          <button
            type="button"
            class="rail-remove-country-btn"
            data-remove-country="${escapeHtml(region)}"
            title="移除整個「${escapeHtml(region)}」與其下景點（硬碟原檔不受影響，按兩下確認）"
            aria-label="移除 ${escapeHtml(region)}"
          >
            <i data-lucide="trash-2"></i>
          </button>
        </span>
      </div>
    `);

    for (const spot of groupSpots) {
      const c = getSpotCounts(spot);
      const active = getSpotActiveMedia(spot);
      const cover = active[0];
      const isSelected = spot.id === state.selectedSpotId;

      const mediaSummary =
        c.filled === 0
          ? '尚未放入媒體'
          : [
              c.photos > 0 ? `${c.photos} 照片` : '',
              c.videos > 0 ? `${c.videos} 影片` : '',
            ]
              .filter(Boolean)
              .join('・');

      const thumbHtml = cover ? buildResilientThumbImg(cover, spot.name) : `<i data-lucide="image-plus"></i>`;

      const videoDot =
        c.videos > 0
          ? `<span class="spot-row-video-dot"><i data-lucide="play"></i></span>`
          : '';

      parts.push(`
        <div
          role="button"
          tabindex="0"
          draggable="true"
          class="spot-row ${isSelected ? 'active' : ''}"
          data-select-spot="${escapeHtml(spot.id)}"
          title="點擊檢視；可拖曳至其他景點合併或拖至國家標題歸入"
        >
          <div class="spot-row-thumb">${thumbHtml}${videoDot}</div>
          <div class="spot-row-info">
            <div class="spot-row-name">${escapeHtml(spot.name)}</div>
            <div class="spot-row-sub">${mediaSummary}</div>
          </div>
          <div class="spot-row-right">
            <span class="spot-row-quota" title="已放 / 自訂格數">${c.filled}/${spot.slotLimit} 格</span>
            <button
              type="button"
              class="spot-row-remove-btn"
              draggable="false"
              data-remove-spot="${escapeHtml(spot.id)}"
              title="移除景點「${escapeHtml(spot.name)}」（硬碟原檔不受影響，按兩下確認）"
              aria-label="移除 ${escapeHtml(spot.name)}"
            >
              <i data-lucide="trash-2"></i>
            </button>
          </div>
          <span class="spot-row-merge-tag">放開併入此景點</span>
        </div>
      `);
    }
  }

  listEl.innerHTML = parts.join('');
}

function renderUnlocatedTray() {
  // Unlocated media tray intentionally disabled — only GPS-geotagged media enter the footprint map.
}

function updateRightPanelShellClass() {
  const shell = $('atlas-shell');
  shell.classList.toggle('drawer-open', Boolean(state.selectedSpotId) && !state.playback.active);
  shell.classList.toggle('journey-open', Boolean(state.playback.active));
}

function getRoleBadgeMeta(media) {
  if (!media || media.type === 'video') return null;
  if (media.photoRole === 'selfie') {
    return { label: '自拍', cls: 'role-selfie', title: media.roleReason || '前置自拍鏡頭' };
  }
  if (media.photoRole === 'portrait') {
    return { label: '人像', cls: 'role-portrait', title: media.roleReason || '人物焦點' };
  }
  // Simplified photo overlay: never clutter scenic/cityscape photos with a "特色城市" tag
  return null;
}

function pickRandomItem(arr) {
  if (!arr || arr.length === 0) return null;
  return arr[Math.floor(Math.random() * arr.length)];
}

function getSmartSummaryPhrase(n, keepSelfie = state.smartKeepSelfie) {
  if (!keepSelfie || n <= 1) {
    return `每景點自訂保留 ${n} 張（全數隨機 ${n} 張特色照片）`;
  }
  return `每景點自訂保留 ${n} 張（隨機 ${n - 1} 張特色照片 ＋ 1 張自拍）`;
}

function setSmartPhotoTarget(nextCount) {
  const clamped = Math.min(12, Math.max(1, Number(nextCount) || 5));
  state.smartPhotoTarget = clamped;
  try {
    localStorage.setItem('footprint_smart_count_v1', String(clamped));
  } catch {
    // ignore
  }
  updateSmartCurateButtons();
}

function setSmartKeepSelfie(keep) {
  state.smartKeepSelfie = Boolean(keep);
  try {
    localStorage.setItem('footprint_smart_selfie_v1', state.smartKeepSelfie ? '1' : '0');
  } catch {
    // ignore
  }
  updateSmartCurateButtons();
  // Immediately update locked selfie swap buttons ("換自拍" <-> "換一張") in the open drawer
  renderSpotDrawer();
  refreshIcons();
}

function isTrueSelfiePhoto(m) {
  return Boolean(m && m.type === 'photo' && m.photoRole === 'selfie');
}

function isSelfieLikePhoto(m) {
  return Boolean(
    m &&
      m.type === 'photo' &&
      (m.photoRole === 'selfie' || m.photoRole === 'portrait' || (m.selfieScore ?? 0) >= 35)
  );
}

// When "保留 1 張自拍" is checked, lock exactly 1 active selfie/portrait slot so swapping it
// strictly looks for another selfie photo; when unchecked, return null so selfies can swap to scenic photos!
function getLockedSelfieMediaId(spot) {
  if (!spot || !state.smartKeepSelfie) return null;
  const active = getSpotActiveMedia(spot);
  const trueSelfies = active.filter(isTrueSelfiePhoto);
  if (trueSelfies.length > 0) return trueSelfies[trueSelfies.length - 1].id;
  const portraits = active.filter(isSelfieLikePhoto);
  if (portraits.length > 0) return portraits[portraits.length - 1].id;
  return null;
}

/**
 * Smart Customizable Representative Photo Picker per Spot (Default 5: 4 Random Distinctive + 1 Selfie):
 * - Reserves 1 slot for a selfie/portrait (randomly chosen among selfie candidates).
 * - Fills the remaining (N - 1) slots with time-stratified randomized distinctive scenic/cityscape photos
 *   drawn from the highest-scoring EXIF cityscape pool (so burst duplicates are avoided and every spot shows variety).
 * - Strictly prunes excess unchosen overflow files so hundreds of redundant external-drive photos never bloat the UI.
 */
function curateSpotTwoRepresentativePhotos(spot, pruneExtras = true, targetCount = state.smartPhotoTarget) {
  const limit = Math.min(12, Math.max(1, Number(targetCount) || 5));

  // Combine currently active items + any previously cached hidden candidate pool for this spot
  const combinedMap = new Map();
  for (const id of spot.mediaIds) {
    if (state.excludedMediaIds.has(id)) continue;
    const m = state.mediaById.get(id);
    if (m) combinedMap.set(m.id, m);
  }
  for (const cand of spot.candidatePool || []) {
    if (cand && !state.excludedMediaIds.has(cand.id) && !combinedMap.has(cand.id)) {
      combinedMap.set(cand.id, cand);
    }
  }

  const items = Array.from(combinedMap.values());
  if (items.length === 0) return { hasCity: false, hasSelfie: false, droppedIds: [] };

  const photos = items.filter((m) => m.type === 'photo');
  const videos = items.filter((m) => m.type === 'video');
  const chosen = [];
  let pickedSelfie = null;
  let hasCity = false;
  let hasSelfie = false;

  if (photos.length > 0) {
    // 1. Pick 1 Selfie / Portrait photo ONLY when smartKeepSelfie is enabled and limit >= 2
    if (state.smartKeepSelfie && limit >= 2) {
      const trueSelfies = photos
        .filter(isTrueSelfiePhoto)
        .sort((a, b) => (b.selfieScore ?? 0) - (a.selfieScore ?? 0));
      const portraits = photos
        .filter((p) => !isTrueSelfiePhoto(p) && isSelfieLikePhoto(p))
        .sort((a, b) => (b.selfieScore ?? 0) - (a.selfieScore ?? 0));

      if (trueSelfies.length > 0) {
        // Pick randomly across ALL true selfies at this spot so every selfie gets represented
        pickedSelfie = pickRandomItem(trueSelfies);
        hasSelfie = true;
      } else if (portraits.length > 0) {
        pickedSelfie = pickRandomItem(portraits.slice(0, Math.min(8, portraits.length)));
        hasSelfie = true;
      }
    }

    // 2. Pick up to (limit - (pickedSelfie ? 1 : 0)) randomized distinctive scenic / cityscape photos
    const scenicNeed = Math.max(0, limit - (pickedSelfie ? 1 : 0));
    const remaining = photos.filter((p) => !pickedSelfie || p.id !== pickedSelfie.id);
    const nonSelfiePool = remaining.filter((p) => p.photoRole !== 'selfie');
    const primaryPool = nonSelfiePool.length >= scenicNeed ? nonSelfiePool : remaining;

    let pickedScenic = [];
    if (primaryPool.length <= scenicNeed) {
      pickedScenic = [...primaryPool];
    } else if (scenicNeed > 0) {
      // Rank by cityscapeScore and keep top distinctive tier (filters out blurry/low-detail duds)
      const ranked = [...primaryPool].sort((a, b) => (b.cityscapeScore ?? 0) - (a.cityscapeScore ?? 0));
      const tierSize = Math.min(
        ranked.length,
        Math.max(scenicNeed * 3, Math.ceil(ranked.length * 0.65))
      );
      const distinctiveTier = ranked.slice(0, tierSize);

      // Sort distinctive tier chronologically and stratify into `scenicNeed` time buckets -> 1 random shot per bucket!
      distinctiveTier.sort((a, b) => (a.dateTaken || '').localeCompare(b.dateTaken || ''));
      for (let b = 0; b < scenicNeed; b++) {
        const start = Math.floor((b * distinctiveTier.length) / scenicNeed);
        const end = Math.max(start + 1, Math.floor(((b + 1) * distinctiveTier.length) / scenicNeed));
        const bucket = distinctiveTier.slice(start, end);
        const pick = pickRandomItem(bucket);
        if (pick && !pickedScenic.some((x) => x.id === pick.id)) {
          pickedScenic.push(pick);
        }
      }
    }

    // Order so the highest cityscapeScore is Slot 01 (map cover) and the 1 selfie sits cleanly at the last photo slot
    pickedScenic.sort((a, b) => (b.cityscapeScore ?? 0) - (a.cityscapeScore ?? 0));
    chosen.push(...pickedScenic);
    hasCity = pickedScenic.some((p) => p.photoRole !== 'selfie');
    if (pickedSelfie) chosen.push(pickedSelfie);
  }

  // Keep videos only if room remains within target limit (e.g., Kawaguchiko with 1 photo + 1 video)
  if (chosen.length < limit && videos.length > 0) {
    chosen.push(...videos.slice(0, limit - chosen.length));
  }

  // Ensure every chosen item is active in state.mediaById
  for (const m of chosen) {
    if (!state.mediaById.has(m.id)) {
      if (m.sourceKind === 'browser-local' && m._fileObj && !m.fullUrl) {
        m.fullUrl = URL.createObjectURL(m._fileObj);
        if (!m.isHeicClientOnly && m.type === 'photo') m.thumbUrl = m.fullUrl;
      }
      state.mediaById.set(m.id, m);
    }
  }

  const chosenSet = new Set(chosen.map((m) => m.id));
  const chosenIds = chosen.map((m) => m.id);
  const unchosenItems = items.filter((m) => !chosenSet.has(m.id));
  const droppedIds = unchosenItems.map((m) => m.id);

  // Store unchosen items ONLY in lightweight hidden metadata candidatePool (ZERO DOM, ZERO eager thumbnails!)
  // so the user can click "換一張" / "換自拍" on any photo in the right drawer to randomly swap!
  spot.candidatePool = unchosenItems;
  spot._recentSelfieSwapIds = new Set(chosen.filter(isSelfieLikePhoto).map((m) => m.id));
  spot._recentScenicSwapIds = new Set(chosen.filter((m) => !isSelfieLikePhoto(m)).map((m) => m.id));

  if (pruneExtras) {
    spot.mediaIds = chosenIds;
  } else {
    spot.mediaIds = [...chosenIds, ...droppedIds];
  }
  spot.slotLimit = limit;
  return { hasCity, hasSelfie, droppedIds };
}

function isDisplayableSwapCandidate(m) {
  if (!m || m.type !== 'photo') return false;
  if (m._fileObj) return true;
  if (m.filePath && m._diskAvailable !== false) return true;
  if (m.embeddedThumb || m.embeddedFull) return true;
  if (m.thumbUrl || m.fullUrl) return m._diskAvailable !== false;
  return false;
}

function getSwapCandidatesForSpot(spot) {
  if (!spot) return [];
  const activeIdSet = new Set(spot.mediaIds.slice(0, spot.slotLimit));
  const seen = new Set();
  const out = [];

  // Include both hidden metadata candidatePool and any overflow items beyond slotLimit
  const sources = [
    ...(spot.candidatePool || []),
    ...spot.mediaIds.slice(spot.slotLimit).map((id) => state.mediaById.get(id)).filter(Boolean),
  ];

  for (const m of sources) {
    if (!isDisplayableSwapCandidate(m)) continue;
    if (activeIdSet.has(m.id) || state.excludedMediaIds.has(m.id) || seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(m);
  }
  return out;
}

function rerollSingleSlotInSelectedSpot(mediaId) {
  const spot = state.spots.find((s) => s.id === state.selectedSpotId);
  if (!spot) return;

  const slotIdx = spot.mediaIds.indexOf(mediaId);
  if (slotIdx < 0) return;

  const currentMedia = state.mediaById.get(mediaId);
  const allCandidates = getSwapCandidatesForSpot(spot);
  if (allCandidates.length === 0) {
    showToast('此景點沒有更多同地點候選照片可換（可點下方「補抓照片 / 影片」）');
    return;
  }

  const activeItems = spot.mediaIds.slice(0, spot.slotLimit).map((id) => state.mediaById.get(id)).filter(Boolean);
  if (!spot._recentSelfieSwapIds) {
    spot._recentSelfieSwapIds = new Set(activeItems.filter(isSelfieLikePhoto).map((m) => m.id));
  }
  if (!spot._recentScenicSwapIds) {
    spot._recentScenicSwapIds = new Set(activeItems.filter((m) => !isSelfieLikePhoto(m)).map((m) => m.id));
  }

  // Lock & restore rule tied directly to "保留 1 張自拍":
  // - Checked + spot already has a selfie: lock that 1 selfie slot -> clicking it strictly finds another selfie!
  // - Checked + spot currently has NO selfie shown (0 active selfies) AND selfies exist in candidates:
  //   clicking swap on ANY slot immediately pulls in a selfie photo so the spot has its 1 selfie!
  // - Unchecked: unlocked -> clicking swap on any slot (including selfies) swaps to a distinctive scenic photo!
  const lockedSelfieId = getLockedSelfieMediaId(spot);
  const isLockedSelfieSlot = Boolean(lockedSelfieId && mediaId === lockedSelfieId);
  const allTrueSelfies = allCandidates.filter(isTrueSelfiePhoto);
  const allPortraitSelfies = allCandidates
    .filter((c) => !isTrueSelfiePhoto(c) && isSelfieLikePhoto(c))
    .sort((a, b) => (b.selfieScore ?? 0) - (a.selfieScore ?? 0));
  const hasAnySelfieCandidate = allTrueSelfies.length > 0 || allPortraitSelfies.length > 0;
  const needsToFetchMissingSelfie = Boolean(
    state.smartKeepSelfie && !lockedSelfieId && hasAnySelfieCandidate
  );

  let picked = null;
  let swappedSelfieResult = false;

  if (isLockedSelfieSlot || needsToFetchMissingSelfie) {
    if (allTrueSelfies.length > 0) {
      let unseenTrue = allTrueSelfies.filter((c) => !spot._recentSelfieSwapIds.has(c.id));
      if (unseenTrue.length === 0) {
        spot._recentSelfieSwapIds = new Set(activeItems.filter(isSelfieLikePhoto).map((m) => m.id));
        unseenTrue = allTrueSelfies;
      }
      picked = pickRandomItem(unseenTrue);
      swappedSelfieResult = true;
    } else if (allPortraitSelfies.length > 0) {
      let unseenPortraits = allPortraitSelfies.filter((c) => !spot._recentSelfieSwapIds.has(c.id));
      if (unseenPortraits.length === 0) {
        spot._recentSelfieSwapIds = new Set(activeItems.filter(isSelfieLikePhoto).map((m) => m.id));
        unseenPortraits = allPortraitSelfies;
      }
      const topCount = Math.min(unseenPortraits.length, Math.max(6, Math.ceil(unseenPortraits.length * 0.75)));
      picked = pickRandomItem(unseenPortraits.slice(0, topCount));
      swappedSelfieResult = true;
    } else if (isLockedSelfieSlot) {
      // Strictly keep the 1 locked selfie intact when "保留 1 張自拍" is checked and no other selfie exists
      showToast('已勾選「保留 1 張自拍」，此景點沒有其他自拍可換（取消勾選即可換成特色照片）', 4000);
      return;
    }
  }

  if (!picked) {
    // Scenic / distinctive photo swap (also used for selfie slots when "保留 1 張自拍" is unchecked!)
    const nonSelfieAll = allCandidates.filter((c) => !isSelfieLikePhoto(c));
    const nonTrueSelfieAll = allCandidates.filter((c) => !isTrueSelfiePhoto(c));
    const scenicSource =
      nonSelfieAll.length > 0 ? nonSelfieAll : nonTrueSelfieAll.length > 0 ? nonTrueSelfieAll : allCandidates;
    let unseenScenic = scenicSource.filter((c) => !spot._recentScenicSwapIds.has(c.id));
    if (unseenScenic.length === 0) {
      spot._recentScenicSwapIds = new Set(activeItems.filter((m) => !isSelfieLikePhoto(m)).map((m) => m.id));
      unseenScenic = scenicSource;
    }
    const ranked = [...unseenScenic].sort((a, b) => (b.cityscapeScore ?? 0) - (a.cityscapeScore ?? 0));
    const topTierCount = Math.min(ranked.length, Math.max(5, Math.ceil(ranked.length * 0.65)));
    picked = pickRandomItem(ranked.slice(0, topTierCount));
  }
  if (!picked) return;

  // Hydrate browser-local blob URL if needed
  if (picked.sourceKind === 'browser-local' && picked._fileObj && !picked.fullUrl) {
    picked.fullUrl = URL.createObjectURL(picked._fileObj);
    if (!picked.isHeicClientOnly) picked.thumbUrl = picked.fullUrl;
  }
  state.mediaById.set(picked.id, picked);

  // Swap picked photo into the exact clicked slot, and move previous photo into candidatePool
  const nextMediaIds = spot.mediaIds.filter((id) => id !== picked.id);
  nextMediaIds[slotIdx] = picked.id;
  spot.mediaIds = nextMediaIds;

  spot.candidatePool = (spot.candidatePool || []).filter((c) => c.id !== picked.id && c.id !== mediaId);
  if (currentMedia && !state.excludedMediaIds.has(currentMedia.id)) {
    spot.candidatePool.push(currentMedia);
  }
  if (swappedSelfieResult) {
    spot._recentSelfieSwapIds.add(picked.id);
  } else {
    spot._recentScenicSwapIds.add(picked.id);
  }

  // Remove old swapped-out item from active state.mediaById if no other spot uses it
  releaseUnusedMediaFromState([mediaId], false);

  persistOverrides();
  renderAll();
  const nextCandidates = getSwapCandidatesForSpot(spot);
  if (swappedSelfieResult) {
    const remSelfies = nextCandidates.filter(isSelfieLikePhoto).length;
    showToast(
      `已隨機換成自拍照片「${picked.name}」（${picked.roleReason || '自拍／人像'}・尚有 ${remSelfies} 張自拍候選）`
    );
  } else {
    const remScenic = nextCandidates.filter((c) => !isSelfieLikePhoto(c)).length || nextCandidates.length;
    showToast(
      `已隨機換成特色照片「${picked.name}」（${picked.roleReason || '特色風景'}・尚有 ${remScenic} 張候選）`
    );
  }
}

function rerollAllPhotosInSelectedSpot() {
  const spot = state.spots.find((s) => s.id === state.selectedSpotId);
  if (!spot) return;
  const totalCandidates = getSwapCandidatesForSpot(spot).length;
  if (totalCandidates === 0) {
    showToast('此景點沒有更多候選照片可重抽');
    return;
  }
  const { droppedIds } = curateSpotTwoRepresentativePhotos(spot, true, spot.slotLimit);
  releaseUnusedMediaFromState(droppedIds, false);
  persistOverrides();
  renderAll();
  const modeText = state.smartKeepSelfie ? '（保留 1 張自拍）' : '（純特色風景，不留自拍）';
  showToast(
    `已為「${spot.name}」重新隨機抽選照片${modeText}（尚有 ${getSwapCandidatesForSpot(spot).length} 張候選）`
  );
}

function releaseUnusedMediaFromState(candidateDropIds, revokeBlobs = true) {
  const stillReferenced = new Set();
  for (const s of state.spots) {
    for (const id of s.mediaIds) stillReferenced.add(id);
  }
  let removed = 0;
  for (const id of candidateDropIds) {
    if (stillReferenced.has(id)) continue;
    const m = state.mediaById.get(id);
    if (m) {
      if (revokeBlobs && m.sourceKind === 'browser-local') {
        if (m.fullUrl?.startsWith('blob:')) URL.revokeObjectURL(m.fullUrl);
        if (m.thumbUrl?.startsWith('blob:') && m.thumbUrl !== m.fullUrl) URL.revokeObjectURL(m.thumbUrl);
      }
      state.mediaById.delete(id);
      removed++;
    }
  }
  state.unlocatedIds = state.unlocatedIds.filter((id) => state.mediaById.has(id));
  return removed;
}

function applySmartTwoPhotoCurateAll(showNotice = true, options = {}) {
  const { render = true, pruneExtras = true } = options;
  let selfieSpots = 0;
  let curatedCount = 0;
  const allDropped = [];

  for (const spot of state.spots) {
    if (spot.mediaIds.length === 0) continue;
    const { hasSelfie, droppedIds } = curateSpotTwoRepresentativePhotos(spot, pruneExtras);
    if (hasSelfie) selfieSpots++;
    if (droppedIds.length > 0) allDropped.push(...droppedIds);
    curatedCount++;
  }

  // Drop empty spots that had zero photos (e.g. video-only spots pruned in strict 2-photo mode)
  if (pruneExtras) {
    state.spots = state.spots.filter((s) => s.isCustom || s.mediaIds.length > 0);
    if (state.selectedSpotId && !state.spots.some((s) => s.id === state.selectedSpotId)) {
      state.selectedSpotId = null;
    }
  }

  const droppedCount = pruneExtras ? releaseUnusedMediaFromState(allDropped, false) : 0;
  state.smartTwoPhotoActive = true;
  updateSmartCurateButtons();
  persistOverrides();
  if (render) {
    renderAll();
  }
  if (showNotice) {
    const n = state.smartPhotoTarget;
    const detail =
      !state.smartKeepSelfie || n <= 1
        ? `全數隨機 ${n} 張特色照`
        : `隨機 ${n - 1} 張特色照 ＋ 1 張自拍`;
    const dropMsg = droppedCount > 0 ? `，已略過 ${droppedCount} 筆冗餘來源` : '';
    const selfieMsg = state.smartKeepSelfie ? `，含 ${selfieSpots} 處自拍／人像` : '';
    showToast(`已為 ${curatedCount} 個景點精選最多 ${n} 張（${detail}${selfieMsg}${dropMsg}）`, 4500);
  }
  return { curatedCount, selfieSpots, droppedCount };
}

function updateSmartCurateButtons() {
  const n = state.smartPhotoTarget;
  const keepSelfie = state.smartKeepSelfie;
  const railBtn = $('btn-smart-curate-rail');
  const railLabel = $('smart-curate-rail-label');
  if (railBtn) {
    railBtn.classList.toggle('active', state.smartTwoPhotoActive);
    railBtn.setAttribute('aria-pressed', String(state.smartTwoPhotoActive));
  }
  if (railLabel) {
    const compactMobile = window.innerWidth <= 720;
    if (compactMobile) {
      railLabel.textContent =
        !keepSelfie || n <= 1 ? `隨機精選 ${n} 張` : `隨機精選 ${n} 張（含自拍）`;
    } else {
      railLabel.textContent =
        !keepSelfie || n <= 1
          ? `每景點隨機精選 ${n} 張（純特色）`
          : `每景點隨機精選 ${n} 張（特色 + 1 自拍）`;
    }
  }
  const heading = $('smart-rule-heading');
  if (heading) heading.textContent = getSmartSummaryPhrase(n, keepSelfie);
  const valEl = $('smart-count-val');
  if (valEl) valEl.textContent = String(n);
  if ($('btn-smart-count-dec')) $('btn-smart-count-dec').disabled = n <= 1;
  if ($('btn-smart-count-inc')) $('btn-smart-count-inc').disabled = n >= 12;
  if ($('chk-smart-keep-selfie')) $('chk-smart-keep-selfie').checked = keepSelfie;
  if ($('chk-drawer-keep-selfie')) $('chk-drawer-keep-selfie').checked = keepSelfie;
}

function renderSpotDrawer() {
  const drawer = $('spot-drawer');
  const spot = state.spots.find((s) => s.id === state.selectedSpotId);

  if (!spot || state.playback.active) {
    drawer.hidden = true;
    updateRightPanelShellClass();
    return;
  }

  drawer.hidden = false;
  updateRightPanelShellClass();

  const nameInput = $('drawer-spot-name');
  if (document.activeElement !== nameInput) {
    nameInput.value = spot.name;
  }
  const regionSel = $('drawer-region-select');
  const regionWrap = $('drawer-region-wrap');
  if (regionSel && document.activeElement !== regionSel) {
    regionSel.innerHTML = buildCountryOptionsHtml(spot.region, { includeCustom: true });
    regionSel.value = spot.region;
  }
  if (regionWrap) {
    regionWrap.classList.toggle('is-fallback-region', FALLBACK_REGIONS.has(spot.region));
  }
  const customRegionRow = $('drawer-region-custom-row');
  if (customRegionRow && document.activeElement !== $('drawer-region-custom-input')) {
    customRegionRow.hidden = true;
  }
  $('drawer-coord').textContent = formatCoord(spot.lat, spot.lng);

  const active = getSpotActiveMedia(spot);
  const overflow = getSpotOverflowMedia(spot);
  const swapCandidates = getSwapCandidatesForSpot(spot);
  const swapCandidatesCount = swapCandidates.length;
  const selfieCandidatesCount = swapCandidates.filter(isSelfieLikePhoto).length;
  const scenicCandidatesCount = swapCandidates.filter((c) => !isSelfieLikePhoto(c)).length;
  const lockedSelfieId = getLockedSelfieMediaId(spot);
  const c = getSpotCounts(spot);
  const spotSourceDirs = collectSpotSourceDirs(spot);
  const offlineCandidatesCount = (spot.offlineCandidates || []).length;
  const activePhotos = active.filter((m) => m.type === 'photo');
  const hasUnlinkedBatchPhotos = activePhotos.some(
    (m) => !m.filePath && m.sourceKind === 'batch-embedded'
  );
  const hasDisconnectedDiskPhotos = activePhotos.some(
    (m) => Boolean(m.filePath) && m._diskAvailable === false
  );
  const isAlreadyConnectedToDisk =
    activePhotos.length > 0 &&
    !hasUnlinkedBatchPhotos &&
    !hasDisconnectedDiskPhotos &&
    offlineCandidatesCount === 0;
  const showRelinkBar =
    state.hasLocalServer &&
    ((swapCandidatesCount === 0 && c.photos > 0) || offlineCandidatesCount > 0 || hasUnlinkedBatchPhotos);

  const rerollRow = $('drawer-reroll-row');
  if (rerollRow) {
    rerollRow.hidden = swapCandidatesCount === 0 && !showRelinkBar;
  }
  const rerollSpotBtn = $('btn-drawer-reroll-spot');
  if (rerollSpotBtn) {
    rerollSpotBtn.hidden = swapCandidatesCount === 0;
    const lbl = $('drawer-reroll-label');
    if (lbl) {
      lbl.textContent =
        window.innerWidth <= 720
          ? `換一批 (${swapCandidatesCount})`
          : `隨機換一批 (${swapCandidatesCount})`;
    }
  }
  const drawerSelfieWrap = $('drawer-keep-selfie-wrap');
  if (drawerSelfieWrap) {
    drawerSelfieWrap.hidden = swapCandidatesCount === 0;
  }
  if ($('chk-drawer-keep-selfie')) {
    $('chk-drawer-keep-selfie').checked = state.smartKeepSelfie;
  }
  const relinkBar = $('drawer-relink-bar');
  const relinkStatusEl = $('drawer-relink-status');
  const relinkOrigBtn = $('btn-drawer-relink-orig');
  const relinkOrigLbl = $('drawer-relink-label');
  const relinkPickBtn = $('btn-drawer-relink-pick');
  const relinkPickLbl = $('drawer-relink-pick-label');
  if (relinkBar) {
    relinkBar.hidden = !showRelinkBar;
  }
  if (showRelinkBar && relinkOrigBtn && relinkOrigLbl) {
    const primaryDir = spotSourceDirs[0] || '';
    if (swapCandidatesCount === 0 && isAlreadyConnectedToDisk) {
      // Original disk folder IS connected, and every photo at this location is already displayed
      relinkOrigBtn.hidden = true;
      if (relinkStatusEl) {
        relinkStatusEl.hidden = false;
        relinkStatusEl.textContent =
          window.innerWidth <= 720
            ? `已連原路徑・共 ${activePhotos.length} 張已全展示`
            : `已連原路徑・此景點 ${activePhotos.length} 張照片已全數展示（無更多同地點照片）`;
        relinkStatusEl.title = primaryDir ? `目前連結路徑：${primaryDir}` : '此景點照片已全數展示';
      }
      if (relinkPickBtn) relinkPickBtn.hidden = false;
      if (relinkPickLbl) relinkPickLbl.textContent = '換資料夾';
    } else {
      relinkOrigBtn.hidden = false;
      if (relinkStatusEl) relinkStatusEl.hidden = true;
      if (relinkPickLbl) relinkPickLbl.textContent = '選資料夾';

      if (swapCandidatesCount > 0 && offlineCandidatesCount > 0) {
        relinkOrigLbl.textContent = `補連原路徑 (+${offlineCandidatesCount} 候選)`;
        relinkOrigBtn.title = primaryDir
          ? `原路徑尚未連線：${primaryDir}（點擊重新連線或改選資料夾）`
          : '連接原資料夾以補回離線候選照片';
        if (relinkPickBtn) relinkPickBtn.hidden = false;
      } else if (swapCandidatesCount > 0 && hasUnlinkedBatchPhotos) {
        relinkOrigLbl.textContent = '連接原資料夾（載入更多換圖）';
        relinkOrigBtn.title = '此景點含尚未連結原檔的匯入照片，連接原本的照片資料夾即可補齊全部「換一張」候選';
        if (relinkPickBtn) relinkPickBtn.hidden = true;
      } else if (primaryDir) {
        relinkOrigLbl.textContent =
          offlineCandidatesCount > 0
            ? `重新連接原路徑（${offlineCandidatesCount} 張候選）`
            : '重新連接原路徑（啟用換一張）';
        relinkOrigBtn.title = `嘗試重新連回原路徑：${primaryDir}（若已移動或改掛載可改選資料夾）`;
        if (relinkPickBtn) relinkPickBtn.hidden = false;
      } else {
        relinkOrigLbl.textContent = '連接原資料夾（啟用換一張）';
        relinkOrigBtn.title = '挑選原本存放這批照片的資料夾，即可立即啟用「換一張」與「隨機換一批」';
        if (relinkPickBtn) relinkPickBtn.hidden = true;
      }
    }
  }
  const manualRelinkRow = $('drawer-relink-manual-row');
  if (manualRelinkRow && document.activeElement !== $('drawer-relink-path-input')) {
    manualRelinkRow.hidden = true;
  }

  const dates = active.map((m) => m.dateTaken).filter(Boolean).sort();
  if (dates.length > 0) {
    const first = formatDateShort(dates[0]);
    const last = formatDateShort(dates[dates.length - 1]);
    $('drawer-date-range').textContent = first === last ? `拍攝日期：${first}` : `拍攝期間：${first} — ${last}`;
  } else {
    $('drawer-date-range').textContent = '自訂景點（可放入照片與影片）';
  }

  // Simplified Quota header
  const detailParts = [];
  if (c.photos > 0) detailParts.push(`${c.photos} 照片`);
  if (c.videos > 0) detailParts.push(`${c.videos} 影片`);
  const detailSuffix = detailParts.length > 0 ? `（${detailParts.join('・')}）` : '（空位待放）';

  $('drawer-quota-status').textContent = `已放 ${c.filled} / ${spot.slotLimit} 格${detailSuffix}`;
  $('drawer-slot-value').textContent = String(spot.slotLimit);
  $('btn-slot-dec').disabled = spot.slotLimit <= 1;
  $('btn-slot-inc').disabled = spot.slotLimit >= 12;

  // Render EXACTLY spot.slotLimit interactive slots
  const grid = $('drawer-slot-grid');
  grid.classList.toggle('single-slot', spot.slotLimit === 1);

  const cells = [];
  for (let i = 0; i < spot.slotLimit; i++) {
    const m = active[i];
    if (m) {
      const slotLabel = i === 0 ? '01 封面' : String(i + 1).padStart(2, '0');
      const isVideo = m.type === 'video';
      const roleMeta = getRoleBadgeMeta(m);
      const roleBadgeHtml = roleMeta
        ? `<span class="slot-role-pill ${roleMeta.cls}" title="${escapeHtml(roleMeta.title)}">${roleMeta.label}</span>`
        : '';
      const primaryThumb = getDisplayThumbSrc(m);
      const rawFallbackThumb = m.embeddedThumb && m.embeddedThumb !== primaryThumb ? m.embeddedThumb : '';
      const fallbackThumb = sanitizeEmbeddedImageUrl(rawFallbackThumb) || '';
      const fbAttr = fallbackThumb ? `data-fallback-src="${escapeHtml(fallbackThumb)}"` : '';
      const mediaThumb = primaryThumb
        ? `<img src="${escapeHtml(primaryThumb)}" alt="${escapeHtml(m.name)}" loading="lazy" data-hide-on-error="1" data-show-sibling-on-error="1" ${fbAttr} />
           <div class="slot-media-fallback" hidden>
             <i data-lucide="${isVideo ? 'film' : 'image'}"></i>
             <span>${escapeHtml(m.ext)} 本機來源（GPS 已定位）</span>
           </div>`
        : `<div class="slot-media-fallback">
             <i data-lucide="${isVideo ? 'film' : 'image'}"></i>
             <span>${m.isHeicClientOnly ? '正在本機解碼 HEIC 縮圖...' : `${escapeHtml(m.ext)} 本機檔案`}</span>
           </div>`;

      const videoOverlay = isVideo
        ? `
          <div class="slot-play-center">
            <span class="slot-play-disc"><i data-lucide="play"></i></span>
          </div>
          <span class="slot-video-badge">
            <i data-lucide="film"></i>
            <span>${formatDuration(m.duration)}</span>
          </span>
        `
        : '';

      const isLockedSelfieSlot = Boolean(lockedSelfieId && m.id === lockedSelfieId);
      const willFetchMissingSelfie = Boolean(
        state.smartKeepSelfie && !lockedSelfieId && selfieCandidatesCount > 0
      );
      const isSelfieSwapMode = isLockedSelfieSlot || willFetchMissingSelfie;
      const swapBtnLabel = isLockedSelfieSlot ? '換自拍' : willFetchMissingSelfie ? '找自拍' : '換一張';
      const swapBtnIcon = isLockedSelfieSlot ? 'lock' : willFetchMissingSelfie ? 'sparkles' : 'shuffle';
      const swapBtnTitle = isLockedSelfieSlot
        ? selfieCandidatesCount > 0
          ? `已勾選保留 1 張自拍：鎖定此格換另一張自拍（尚有 ${selfieCandidatesCount} 張自拍候選）`
          : '已勾選保留 1 張自拍：此景點無其他自拍可換（取消勾選可改換特色照片）'
        : willFetchMissingSelfie
          ? `已勾選保留 1 張自拍，目前尚未放入自拍：點擊立即找出 1 張自拍照片（尚有 ${selfieCandidatesCount} 張自拍候選）`
          : `隨機換一張此景點的其他特色照片（尚有 ${scenicCandidatesCount || swapCandidatesCount} 張候選）`;

      const swapBtnHtml =
        swapCandidatesCount > 0 && !isVideo
          ? `<button type="button" class="slot-swap-btn ${isSelfieSwapMode ? 'is-selfie-swap' : ''}" data-reroll-media="${escapeHtml(m.id)}" title="${escapeHtml(swapBtnTitle)}">
               <i data-lucide="${swapBtnIcon}"></i>
               <span>${swapBtnLabel}</span>
             </button>`
          : '';

      cells.push(`
        <article class="slot-cell" data-slot-index="${i}">
          <div class="slot-media-frame" data-open-lightbox="${escapeHtml(m.id)}" title="點擊放大檢視或播放">
            ${mediaThumb}
            <span class="slot-index-pill">${slotLabel}</span>
            ${roleBadgeHtml}
            ${swapBtnHtml}
            ${videoOverlay}
          </div>
          <div class="slot-caption-bar">
            <div class="slot-caption-text">
              <div class="slot-filename" title="${escapeHtml(m.name)}">${escapeHtml(m.name)}</div>
              <div class="slot-time">${formatDateTime(m.dateTaken)}</div>
            </div>
            <div class="slot-actions">
              ${
                i > 0
                  ? `<button type="button" class="mini-act-btn" data-move-left="${escapeHtml(m.id)}" title="往前移一格"><i data-lucide="chevron-left"></i></button>`
                  : ''
              }
              ${
                i < active.length - 1
                  ? `<button type="button" class="mini-act-btn" data-move-right="${escapeHtml(m.id)}" title="往後移一格"><i data-lucide="chevron-right"></i></button>`
                  : ''
              }
              <button type="button" class="mini-act-btn remove-btn" data-unlink-media="${escapeHtml(m.id)}" title="移出此格"><i data-lucide="x"></i></button>
            </div>
          </div>
        </article>
      `);
    } else {
      cells.push(`
        <button type="button" class="slot-empty" data-fill-slot="${i}">
          <span class="slot-empty-icons">
            <i data-lucide="image-plus"></i>
            <i data-lucide="film"></i>
          </span>
          <span class="slot-empty-title">放入照片或影片</span>
          <span class="slot-empty-sub">第 ${i + 1} 格・零上傳抓取</span>
        </button>
      `);
    }
  }
  grid.innerHTML = cells.join('');

  // Overflow media pool (hidden in smart 2-photo pruned mode; capped at 18 tiles defensively so DOM never stalls)
  const overflowSection = $('drawer-overflow-section');
  if (overflow.length > 0 && !state.smartTwoPhotoActive) {
    overflowSection.hidden = false;
    const shownOverflow = overflow.slice(0, 18);
    const moreHint = overflow.length > 18 ? `（顯示前 18 筆）` : '';
    $('drawer-overflow-title').textContent = `未排入展示格的來源 (${overflow.length})${moreHint}`;
    $('drawer-overflow-list').innerHTML = shownOverflow
      .map((m) => {
        const thumb = buildResilientThumbImg(m, m.name);
        return `
          <button type="button" class="overflow-tile" data-promote-media="${escapeHtml(m.id)}" title="點擊換入展示格：${escapeHtml(m.name)}">
            ${thumb}
            <span class="overflow-swap-label">換入展示</span>
          </button>
        `;
      })
      .join('');
  } else {
    overflowSection.hidden = true;
  }

  // Note & Footer
  const noteEl = $('drawer-spot-note');
  if (document.activeElement !== noteEl) {
    noteEl.value = spot.note || '';
  }

  $('btn-drawer-play').disabled = active.length === 0;
  $('btn-drawer-delete-spot').hidden = false;
}

// ---------------------------------------------------------------------------
// Spot Selection, Camera Flying & Customization Actions
// ---------------------------------------------------------------------------

function selectSpot(spotId, flyTo = true) {
  if (state.playback.active) {
    stopCountryPlayback(false);
  }
  state.selectedSpotId = spotId;
  const spot = state.spots.find((s) => s.id === spotId);
  renderMapMarkersAndRoutes();
  renderSpotRail();
  renderSpotDrawer();
  refreshIcons();

  if (spot && flyTo) {
    const targetZoom = Math.max(map.getZoom(), 9);
    // Visually center the spot inside the open corridor between left rail and right drawer
    const leftBlocked = $('spot-rail').classList.contains('collapsed') ? 0 : 320;
    const rightBlocked = window.innerWidth > 720 ? 416 : 0;
    const offsetX = (rightBlocked - leftBlocked) / 2;
    const projected = map.project([spot.lat, spot.lng], targetZoom);
    const shifted = L.point(projected.x + offsetX, projected.y + 20);
    const targetLatLng = map.unproject(shifted, targetZoom);
    map.flyTo(targetLatLng, targetZoom, { duration: 0.72 });
  }
}

function fitBoundsForRegion(regionKey) {
  if (state.playback.active && state.playback.country !== regionKey) {
    stopCountryPlayback(false);
  }
  state.activeRegion = regionKey;
  if (regionKey !== 'ALL' && state.selectedSpotId) {
    const sel = state.spots.find((s) => s.id === state.selectedSpotId);
    if (!sel || sel.region !== regionKey) {
      state.selectedSpotId = null;
    }
  }
  const visible = getFilteredSpots();
  renderAll();

  if (visible.length === 0) return;
  if (visible.length === 1) {
    map.flyTo([visible[0].lat, visible[0].lng], 11, { duration: 0.75 });
    return;
  }

  const bounds = L.latLngBounds(visible.map((s) => [s.lat, s.lng]));
  const leftPad = $('spot-rail').classList.contains('collapsed') ? 90 : 360;
  const rightPad = state.selectedSpotId || state.playback.active ? 450 : 120;
  map.once('moveend', () => {
    renderMapMarkersAndRoutes();
    refreshIcons();
  });
  map.flyToBounds(bounds, {
    paddingTopLeft: [leftPad, 125],
    paddingBottomRight: [rightPad, 105],
    maxZoom: 11,
    duration: 0.85,
  });
}

// ---------------------------------------------------------------------------
// 1-Click Country Footprint Route Autoplay (Enlarged Photo Cycling 1s Each + Animated Trail)
// ---------------------------------------------------------------------------

function isPlayablePhotoItem(m) {
  return Boolean(
    m &&
      m.type === 'photo' &&
      !m.loadFailed &&
      (m.thumbUrl || m.embeddedThumb || m.fullUrl || m.isHeicClientOnly)
  );
}

// Collect ALL playable photos in a spot's active slots so playback cycles through every photo (1s each).
// Spots with NO photos return [] and are strictly excluded from the playback list.
function getPlayablePhotosForSpot(spot) {
  const activePhotos = getSpotActiveMedia(spot).filter(isPlayablePhotoItem);
  if (activePhotos.length > 0) return activePhotos;
  const fallbackAll = spot.mediaIds
    .map((id) => state.mediaById.get(id))
    .filter(isPlayablePhotoItem);
  return fallbackAll.slice(0, spot.slotLimit || 1);
}

function pickPlayablePhotoForSpot(spot) {
  const list = getPlayablePhotosForSpot(spot);
  return list[0] || null;
}

function getJourneyPanelRightSpace() {
  return 0; // Map stays 100% wide open on the right during route travel (photos enlarge to full-screen Lightbox!)
}

function preloadUpcomingPlaybackPhoto() {
  const pb = state.playback;
  if (!pb.active || pb.stops.length === 0) return;

  // Preload & warm-decode the next 2 upcoming full-screen Lightbox photos so 1s transitions never flash
  const upcoming = [];
  let sIdx = pb.index;
  let pIdx = pb.photoIndex;
  for (let step = 0; step < 2; step++) {
    const curStop = pb.stops[sIdx];
    if (!curStop) break;
    if (pIdx + 1 < curStop.photos.length) {
      pIdx++;
    } else if (sIdx + 1 < pb.stops.length) {
      sIdx++;
      pIdx = 0;
    } else {
      break;
    }
    const nextMedia = pb.stops[sIdx]?.photos?.[pIdx];
    if (nextMedia) upcoming.push(nextMedia);
  }

  for (const nextMedia of upcoming) {
    const src = getDisplayFullSrc(nextMedia);
    if (src) {
      const pre = new Image();
      pre.src = src;
      if (typeof pre.decode === 'function') {
        pre.decode().catch(() => {});
      }
    }
  }
}

function cancelPlaybackTimers() {
  if (state.playback.rafId) {
    cancelAnimationFrame(state.playback.rafId);
    state.playback.rafId = null;
  }
  if (state.playback.legRafId) {
    cancelAnimationFrame(state.playback.legRafId);
    state.playback.legRafId = null;
  }
  if (state.playback.travelTimer) {
    clearTimeout(state.playback.travelTimer);
    state.playback.travelTimer = null;
  }
}

function formatDwellSeconds(ms) {
  const sec = Math.round((ms / 1000) * 10) / 10;
  return Number.isInteger(sec) ? String(sec) : sec.toFixed(1);
}

function syncDwellInputs() {
  const secStr = formatDwellSeconds(state.playback.dwellMs);
  const jlbDlg = $('journey-lightbox');
  if (jlbDlg) {
    jlbDlg.style.setProperty('--jlb-dwell', `${Math.max(0.35, state.playback.dwellMs / 1000)}s`);
  }
  for (const id of ['input-jlb-dwell-sec', 'input-lb-dwell-sec', 'input-dock-dwell-sec']) {
    const el = $(id);
    if (el && document.activeElement !== el) {
      el.value = secStr;
    }
  }
  const speedBadge = $('jlb-speed-badge');
  if (speedBadge) {
    speedBadge.textContent = `各張放大輪播 ${secStr} 秒`;
  }
}

function setPlaybackDwellSeconds(rawSeconds) {
  const parsed = parseFloat(rawSeconds);
  if (!Number.isFinite(parsed)) return;
  const clamped = Math.min(15, Math.max(0.3, Math.round(parsed * 10) / 10));
  state.playback.dwellMs = Math.round(clamped * 1000);
  try {
    localStorage.setItem('footprint_playback_dwell_v2', String(clamped));
  } catch {
    // ignore
  }
  syncDwellInputs();

  if (state.playback.active) {
    const pb = state.playback;
    if (!pb.completed && pb.phase === 'lightbox') {
      const current = pb.stops[pb.index];
      const secLabel = formatDwellSeconds(pb.dwellMs);
      if (current) {
        $('journey-step-counter').textContent = `第 ${pb.index + 1} / ${pb.stops.length} 站「${current.spot.name}」・燈箱播放 ${pb.photoIndex + 1} / ${current.photos.length}（各 ${secLabel} 秒）`;
      }
      if (!pb.paused) {
        schedulePlaybackProgress();
      }
    }
  }
  if (state.lightbox.autoplay && $('lightbox-dialog')?.open) {
    scheduleCinemaLightboxAutoplay();
  }
}

function closeJourneyLightbox() {
  const dlg = $('journey-lightbox');
  if (dlg && dlg.open) dlg.close();
}

function renderJourneyLightbox() {
  const dlg = $('journey-lightbox');
  const pb = state.playback;
  if (!pb.active || pb.phase !== 'lightbox' || pb.stops.length === 0) {
    closeJourneyLightbox();
    return;
  }

  const current = pb.stops[pb.index];
  const { spot, photos } = current;
  const safeIdx = Math.max(0, Math.min(photos.length - 1, pb.photoIndex));
  const media = photos[safeIdx];
  if (!media) {
    closeJourneyLightbox();
    return;
  }

  const secLabel = formatDwellSeconds(pb.dwellMs);
  syncDwellInputs();
  $('jlb-spot-name').textContent = spot.name;
  $('jlb-step-pill').textContent = `第 ${pb.index + 1} / ${pb.stops.length} 站・照片 ${safeIdx + 1} / ${photos.length}`;

  const counterPill = $('jlb-photo-counter');
  if (photos.length > 1) {
    counterPill.hidden = false;
    counterPill.textContent = `${safeIdx + 1} / ${photos.length}`;
  } else {
    counterPill.hidden = true;
  }

  const imgEl = $('jlb-photo-img');
  const src = getDisplayFullSrc(media);
  const offlineFb = getOfflineFullFallback(media);

  if (src) {
    imgEl.classList.remove('is-zooming');
    imgEl.classList.add('is-swapping');
    imgEl.onload = () => {
      imgEl.classList.remove('is-swapping');
      void imgEl.offsetWidth;
      if (!pb.paused && !pb.completed) imgEl.classList.add('is-zooming');
    };
    imgEl.onerror = () => {
      if (offlineFb && imgEl.src !== offlineFb) {
        imgEl.src = offlineFb;
      }
    };
    imgEl.src = src;
    imgEl.alt = `${spot.name} — ${media.name}`;
    if (imgEl.complete && imgEl.naturalWidth > 0) {
      imgEl.classList.remove('is-swapping');
      void imgEl.offsetWidth;
      if (!pb.paused && !pb.completed) imgEl.classList.add('is-zooming');
    }
    setTimeout(() => imgEl.classList.remove('is-swapping'), 110);
  } else if (media.isHeicClientOnly) {
    ensureBrowserMediaThumb(media).then((url) => {
      if (url && state.playback.active && state.playback.phase === 'lightbox') renderJourneyLightbox();
    });
  }

  // Multi-photo filmstrip inside Lightbox
  const strip = $('jlb-filmstrip');
  if (photos.length > 1) {
    strip.hidden = false;
    strip.innerHTML = photos
      .map((p, idx) => {
        const cls = idx === safeIdx ? 'is-active' : idx < safeIdx ? 'is-done' : '';
        return `
          <button type="button" class="jlb-thumb ${cls}" data-jlb-photo="${idx}" title="跳至第 ${idx + 1} 張">
            ${buildResilientThumbImg(p, p.name)}
          </button>
        `;
      })
      .join('');
  } else {
    strip.hidden = true;
  }

  // Lightbox metadata bar & pause/resume button
  $('jlb-filename').textContent = media.name;
  $('jlb-datetime').textContent = formatDateTime(media.dateTaken);
  $('jlb-coord').textContent = formatCoord(spot.lat, spot.lng);
  $('jlb-speed-badge').textContent = `各張放大輪播 ${secLabel} 秒`;

  const toggleBtn = $('btn-jlb-toggle');
  if (pb.paused) {
    toggleBtn.innerHTML = `<i data-lucide="play"></i><span>繼續</span>`;
  } else {
    toggleBtn.innerHTML = `<i data-lucide="pause"></i><span>暫停</span>`;
  }

  const nextStopBtn = $('btn-jlb-next-stop');
  if (nextStopBtn) {
    nextStopBtn.hidden = pb.index >= pb.stops.length - 1;
  }

  if (!dlg.open) {
    dlg.showModal();
  }
  preloadUpcomingPlaybackPhoto();
  refreshIcons();
}

function drawCompletedPlaybackRoutes(upToIndex) {
  playbackLayer.clearLayers();
  const stops = state.playback.stops;
  if (stops.length < 2 || upToIndex <= 0) return;

  for (let i = 0; i < Math.min(upToIndex, stops.length - 1); i++) {
    const p1 = [stops[i].spot.lat, stops[i].spot.lng];
    const p2 = [stops[i + 1].spot.lat, stops[i + 1].spot.lng];
    const arcPts = buildCurvedArc(p1, p2, 32);
    L.polyline(arcPts, {
      color: '#C84B31',
      weight: 3.2,
      opacity: 0.88,
      lineCap: 'round',
      interactive: false,
    }).addTo(playbackLayer);
  }
}

function animatePlaybackLeg(fromStop, toStop) {
  if (!fromStop || !toStop) return;
  const arcPts = buildCurvedArc(
    [fromStop.spot.lat, fromStop.spot.lng],
    [toStop.spot.lat, toStop.spot.lng],
    36
  );

  const animatedLine = L.polyline([arcPts[0]], {
    color: '#C84B31',
    weight: 3.5,
    opacity: 0.96,
    lineCap: 'round',
    interactive: false,
  }).addTo(playbackLayer);

  const travelerDot = L.circleMarker(arcPts[0], {
    radius: 6.5,
    color: '#FAF8F4',
    weight: 2.5,
    fillColor: '#C84B31',
    fillOpacity: 1,
    interactive: false,
  }).addTo(playbackLayer);

  const duration = 560;
  const start = performance.now();

  const tick = (now) => {
    if (!state.playback.active) return;
    const rawT = Math.max(0, Math.min(1, (now - start) / duration));
    // Exponential ease-out
    const eased = rawT === 1 ? 1 : 1 - Math.pow(2, -9 * rawT);
    const exactIdx = eased * (arcPts.length - 1);
    const whole = Math.max(0, Math.min(arcPts.length - 1, Math.floor(exactIdx)));
    const frac = exactIdx - whole;

    const currentSlice = arcPts.slice(0, whole + 1);
    if (whole < arcPts.length - 1) {
      const a = arcPts[whole];
      const b = arcPts[whole + 1];
      currentSlice.push([a[0] + (b[0] - a[0]) * frac, a[1] + (b[1] - a[1]) * frac]);
    }

    animatedLine.setLatLngs(currentSlice);
    travelerDot.setLatLng(currentSlice[currentSlice.length - 1]);

    if (rawT < 1) {
      state.playback.legRafId = requestAnimationFrame(tick);
    } else {
      state.playback.legRafId = null;
      playbackLayer.removeLayer(travelerDot);
    }
  };

  state.playback.legRafId = requestAnimationFrame(tick);
}

function renderJourneyPlayer() {
  const panel = $('journey-player');
  const pb = state.playback;

  if (!pb.active || pb.stops.length === 0) {
    panel.hidden = true;
    closeJourneyLightbox();
    updateRightPanelShellClass();
    return;
  }

  panel.hidden = false;
  updateRightPanelShellClass();

  const current = pb.stops[pb.index];
  const { spot, photos } = current;
  const totalPhotosAll = pb.stops.reduce((sum, st) => sum + st.photos.length, 0);
  const secLabel = (pb.dwellMs / 1000).toFixed(pb.dwellMs % 1000 === 0 ? 0 : 1);

  $('journey-country-title').textContent = `${pb.country}足跡路線`;
  if (pb.completed) {
    $('journey-step-counter').textContent = `已完成 ${pb.country} ${pb.stops.length} 站・共 ${totalPhotosAll} 張燈箱輪播`;
  } else if (pb.phase === 'lightbox') {
    $('journey-step-counter').textContent = `第 ${pb.index + 1} / ${pb.stops.length} 站「${spot.name}」・燈箱播放 ${pb.photoIndex + 1} / ${photos.length}（各 ${secLabel} 秒）`;
  } else {
    $('journey-step-counter').textContent = `第 ${pb.index + 1} / ${pb.stops.length} 站・正沿路線前往「${spot.name}」...`;
  }

  // Stop chips strip
  $('journey-stops-strip').innerHTML = pb.stops
    .map((st, idx) => {
      const cls =
        idx === pb.index ? 'is-current' : idx < pb.index || pb.completed ? 'is-visited' : '';
      return `
        <button type="button" class="journey-stop-chip ${cls}" data-journey-jump="${idx}">
          <span class="stop-num">${idx + 1}</span>
          <span>${escapeHtml(st.spot.name)}</span>
        </button>
      `;
    })
    .join('');

  // Transport button state
  const toggleBtn = $('btn-journey-toggle');
  if (pb.completed) {
    toggleBtn.innerHTML = `<i data-lucide="rotate-ccw"></i><span>再播一次</span>`;
    toggleBtn.dataset.state = 'completed';
  } else if (pb.paused) {
    toggleBtn.innerHTML = `<i data-lucide="play"></i><span>繼續</span>`;
    toggleBtn.dataset.state = 'paused';
  } else {
    toggleBtn.innerHTML = `<i data-lucide="pause"></i><span>暫停</span>`;
    toggleBtn.dataset.state = 'playing';
  }

  $('btn-journey-prev').disabled = pb.index <= 0;
  $('btn-journey-next').disabled = pb.index >= pb.stops.length - 1;

  // Country quick switch footer (ONLY countries that have playable photo spots)
  const regions = Array.from(
    new Set(state.spots.filter((s) => Boolean(pickPlayablePhotoForSpot(s))).map((s) => s.region))
  );
  $('journey-country-pills').innerHTML = regions
    .map(
      (reg) => `
      <button type="button" class="journey-country-pill ${reg === pb.country ? 'active' : ''}" data-play-country="${escapeHtml(reg)}">
        ${escapeHtml(reg)}
      </button>
    `
    )
    .join('');

  if (pb.phase === 'lightbox') {
    renderJourneyLightbox();
  } else {
    closeJourneyLightbox();
  }

  refreshIcons();
}

function enterLightboxPhaseForCurrentStop() {
  const pb = state.playback;
  if (!pb.active || pb.paused || pb.completed) return;
  pb.phase = 'lightbox';
  pb.elapsedBeforePause = 0;
  $('jlb-progress-bar').style.width = '0%';
  renderJourneyPlayer();
  schedulePlaybackProgress();
}

function schedulePlaybackProgress() {
  cancelAnimationFrame(state.playback.rafId);
  const pb = state.playback;
  if (!pb.active || pb.paused || pb.completed || pb.phase !== 'lightbox') return;

  pb.stepStartedAt = performance.now() - pb.elapsedBeforePause;

  const loop = (now) => {
    if (!pb.active || pb.paused || pb.completed || pb.phase !== 'lightbox') return;
    const elapsed = Math.max(0, now - pb.stepStartedAt);
    const pct = Math.min(100, (elapsed / pb.dwellMs) * 100);
    $('jlb-progress-bar').style.width = `${pct}%`;

    if (elapsed >= pb.dwellMs) {
      const currentStop = pb.stops[pb.index];
      // Cycle through ALL photos of the current spot inside the full-screen Lightbox (1s each!)
      if (currentStop && pb.photoIndex < currentStop.photos.length - 1) {
        pb.photoIndex++;
        pb.elapsedBeforePause = 0;
        $('jlb-progress-bar').style.width = '0%';
        renderJourneyPlayer();
        schedulePlaybackProgress();
        return;
      }

      // Close Lightbox cleanly so the user watches the glowing red route travel to the next spot!
      closeJourneyLightbox();

      if (pb.index < pb.stops.length - 1) {
        goToPlaybackStep(pb.index + 1, true, 0);
      } else {
        // Grand finale: close Lightbox & zoom out to showcase the complete country footprint route!
        pb.phase = 'completed';
        pb.completed = true;
        pb.paused = true;
        pb.elapsedBeforePause = pb.dwellMs;
        setJourneyDockTucked(false);
        drawCompletedPlaybackRoutes(pb.stops.length - 1);
        renderJourneyPlayer();
        renderRegionBar();

        const bounds = L.latLngBounds(pb.stops.map((st) => [st.spot.lat, st.spot.lng]));
        const leftPad = $('spot-rail').classList.contains('collapsed') ? 90 : 350;
        map.flyToBounds(bounds, {
          paddingTopLeft: [leftPad, 115],
          paddingBottomRight: [100, 145],
          maxZoom: 10,
          duration: 0.9,
        });
        const totalP = pb.stops.reduce((s, st) => s + st.photos.length, 0);
        showToast(`已完成${pb.country} ${pb.stops.length} 站・共 ${totalP} 張燈箱輪播`);
      }
      return;
    }

    pb.rafId = requestAnimationFrame(loop);
  };

  pb.rafId = requestAnimationFrame(loop);
}

function computeCountryPlayZoom(stops) {
  // Zoom in to city / district detail (11–13) so map place names & individual spot labels are crystal clear!
  if (!stops || stops.length <= 1) return 12;
  const bounds = L.latLngBounds(stops.map((st) => [st.spot.lat, st.spot.lng]));
  const leftBlocked = $('spot-rail').classList.contains('collapsed') ? 60 : 340;
  const fitZ = map.getBoundsZoom(bounds, false, L.point(leftBlocked + 160, 260));
  return Math.max(11, Math.min(13, Math.floor(fitZ) + 4));
}

function goToPlaybackStep(nextIdx, animateFromPrevious = true, startPhotoIdx = 0) {
  const pb = state.playback;
  if (!pb.active || nextIdx < 0 || nextIdx >= pb.stops.length) return;

  const prevIdx = pb.index;
  cancelPlaybackTimers();
  closeJourneyLightbox();

  pb.index = nextIdx;
  pb.photoIndex = Math.max(0, Math.min(pb.stops[nextIdx].photos.length - 1, startPhotoIdx));
  pb.phase = 'traveling';
  pb.completed = false;
  pb.elapsedBeforePause = 0;

  const currentSpot = pb.stops[nextIdx].spot;
  renderMapMarkersAndRoutes();
  renderSpotRail();
  renderJourneyPlayer();
  preloadUpcomingPlaybackPhoto();

  // Compute stable playback zoom on the full-width map
  const targetZoom = pb.playZoom || computeCountryPlayZoom(pb.stops);
  const leftBlocked = $('spot-rail').classList.contains('collapsed') ? 0 : 320;
  const offsetX = -leftBlocked / 2;
  const projected = map.project([currentSpot.lat, currentSpot.lng], targetZoom);
  const shifted = L.point(projected.x + offsetX, projected.y + 30);
  const targetLatLng = map.unproject(shifted, targetZoom);

  const MAP_SPOT_DWELL_MS = 1500; // Dwell a full 1.5s on the arrived spot name before opening Lightbox
  const PAN_DURATION_SEC = 0.72;
  const shouldAnimateLeg = animateFromPrevious && nextIdx > 0 && nextIdx === prevIdx + 1;

  const startLightboxAfterDwell = (travelMs = 0) => {
    if (pb.paused) return;
    pb.travelTimer = setTimeout(() => {
      pb.travelTimer = null;
      enterLightboxPhaseForCurrentStop();
    }, travelMs + MAP_SPOT_DWELL_MS);
  };

  const runRouteDraw = (panTravelMs = 0) => {
    if (!state.playback.active || state.playback.index !== nextIdx) return;
    if (shouldAnimateLeg) {
      drawCompletedPlaybackRoutes(nextIdx - 1);
      animatePlaybackLeg(pb.stops[nextIdx - 1], pb.stops[nextIdx]);
    } else {
      drawCompletedPlaybackRoutes(nextIdx);
    }
    startLightboxAfterDwell(panTravelMs);
  };

  const needsZoomChange = Math.abs(map.getZoom() - targetZoom) > 0.05;
  if (needsZoomChange) {
    drawCompletedPlaybackRoutes(shouldAnimateLeg ? nextIdx - 1 : nextIdx);
    map.once('moveend', () => runRouteDraw(0));
    map.flyTo(targetLatLng, targetZoom, { duration: 0.78 });
  } else {
    const moveDistPx = map
      .latLngToContainerPoint(targetLatLng)
      .distanceTo(map.latLngToContainerPoint(map.getCenter()));
    const panTravelMs = moveDistPx > 8 ? Math.round(PAN_DURATION_SEC * 1000) : 0;
    runRouteDraw(panTravelMs);
    if (panTravelMs > 0) {
      map.panTo(targetLatLng, { animate: true, duration: PAN_DURATION_SEC });
    }
  }
}

function setJourneyDockTucked(tucked) {
  const dock = $('journey-player');
  const peek = $('btn-journey-dock-peek');
  if (!dock) return;
  const shouldTuck = Boolean(tucked) && Boolean(state.playback.active);
  dock.classList.toggle('is-tucked', shouldTuck);
  if (peek) {
    peek.hidden = !shouldTuck || dock.hidden;
  }
}

function startCountryPlayback(countryName) {
  $('country-play-menu').hidden = true;
  const countrySpots = state.spots
    .filter((s) => s.region === countryName)
    .sort((a, b) => (a.firstDate || '').localeCompare(b.firstDate || ''));

  const playableStops = countrySpots
    .map((spot) => ({ spot, photos: getPlayablePhotosForSpot(spot) }))
    .filter((st) => st.photos.length > 0);

  if (playableStops.length === 0) {
    showToast(`「${countryName}」目前沒有包含照片的景點可播放`);
    return;
  }

  const skippedCount = countrySpots.length - playableStops.length;
  const totalPhotos = playableStops.reduce((sum, st) => sum + st.photos.length, 0);
  const wasAlreadyPlaying = Boolean(state.playback.active);
  cancelPlaybackTimers();
  closeJourneyLightbox();
  if (state.addSpotMode) setAddSpotMode(false);
  state.selectedSpotId = null;
  state.activeRegion = countryName;

  // Collapse all foreground UI panels (left rail, top HUD, bottom map controls) for uncluttered playback
  const railEl = $('spot-rail');
  if (!wasAlreadyPlaying && railEl) {
    state.playback.railWasCollapsedBeforePlay = railEl.classList.contains('collapsed');
  }
  if (railEl) {
    railEl.classList.add('collapsed');
    $('btn-toggle-rail')?.setAttribute('aria-expanded', 'false');
  }
  $('atlas-shell')?.classList.add('playback-immersive');

  state.playback = {
    ...state.playback,
    active: true,
    paused: false,
    completed: false,
    phase: 'traveling',
    country: countryName,
    stops: playableStops,
    playZoom: computeCountryPlayZoom(playableStops),
    index: 0,
    photoIndex: 0,
    elapsedBeforePause: 0,
  };

  renderSpotDrawer();
  renderRegionBar();
  goToPlaybackStep(0, false, 0);
  setJourneyDockTucked(true);
  const secLabel = (state.playback.dwellMs / 1000).toFixed(state.playback.dwellMs % 1000 === 0 ? 0 : 1);
  const skipHint = skippedCount > 0 ? `（已略過 ${skippedCount} 個無照片景點）` : '';
  showToast(
    `開始播放「${countryName}」足跡路線，抵達景點自動放大至燈箱（${playableStops.length} 站・共 ${totalPhotos} 張，各 ${secLabel} 秒${skipHint}）`
  );
}

function togglePlaybackPause() {
  const pb = state.playback;
  if (!pb.active) return;

  if (pb.completed) {
    pb.paused = false;
    goToPlaybackStep(0, false, 0);
    return;
  }

  if (pb.paused) {
    pb.paused = false;
    setJourneyDockTucked(true);
    renderJourneyPlayer();
    renderRegionBar();
    if (pb.phase === 'lightbox') {
      schedulePlaybackProgress();
    } else {
      enterLightboxPhaseForCurrentStop();
    }
  } else {
    pb.paused = true;
    setJourneyDockTucked(false);
    if (pb.travelTimer) {
      clearTimeout(pb.travelTimer);
      pb.travelTimer = null;
    }
    if (pb.phase === 'lightbox') {
      pb.elapsedBeforePause = Math.min(pb.dwellMs, Math.max(0, performance.now() - pb.stepStartedAt));
      cancelAnimationFrame(pb.rafId);
      pb.rafId = null;
    }
    renderJourneyPlayer();
    renderRegionBar();
  }
}

function stopCountryPlayback(rerender = true) {
  const wasPlaying = Boolean(state.playback.active);
  cancelPlaybackTimers();
  closeJourneyLightbox();
  state.playback.active = false;
  state.playback.paused = false;
  state.playback.completed = false;
  state.playback.phase = 'traveling';
  playbackLayer.clearLayers();
  $('journey-player').hidden = true;
  $('journey-player')?.classList.remove('is-tucked');
  if ($('btn-journey-dock-peek')) $('btn-journey-dock-peek').hidden = true;
  $('atlas-shell')?.classList.remove('playback-immersive');
  if (wasPlaying) {
    const railEl = $('spot-rail');
    if (railEl) {
      const restoreCollapsed = Boolean(state.playback.railWasCollapsedBeforePlay);
      railEl.classList.toggle('collapsed', restoreCollapsed);
      $('btn-toggle-rail')?.setAttribute('aria-expanded', String(!restoreCollapsed));
    }
  }
  updateRightPanelShellClass();
  if (rerender) {
    renderAll();
  }
}

function updateSelectedSpotSlotLimit(nextLimit) {
  const spot = state.spots.find((s) => s.id === state.selectedSpotId);
  if (!spot) return;
  const clamped = Math.min(12, Math.max(1, Number(nextLimit) || 1));
  if (clamped === spot.slotLimit) return;
  spot.slotLimit = clamped;
  persistOverrides();
  renderMapMarkersAndRoutes();
  renderSpotRail();
  renderSpotDrawer();
  refreshIcons();
}

function moveMediaInSelectedSpot(mediaId, delta) {
  const spot = state.spots.find((s) => s.id === state.selectedSpotId);
  if (!spot) return;
  const idx = spot.mediaIds.indexOf(mediaId);
  const nextIdx = idx + delta;
  if (idx < 0 || nextIdx < 0 || nextIdx >= spot.mediaIds.length) return;
  const copy = [...spot.mediaIds];
  const [moved] = copy.splice(idx, 1);
  copy.splice(nextIdx, 0, moved);
  spot.mediaIds = copy;
  persistOverrides();
  renderMapMarkersAndRoutes();
  renderSpotDrawer();
  refreshIcons();
}

function unlinkMediaFromSelectedSpot(mediaId) {
  const spot = state.spots.find((s) => s.id === state.selectedSpotId);
  if (!spot) return;

  // Permanently exclude removed photo/video so it disappears from BOTH active slots and hidden candidatePool
  state.excludedMediaIds.add(mediaId);
  spot.mediaIds = spot.mediaIds.filter((id) => id !== mediaId);
  spot.candidatePool = (spot.candidatePool || []).filter((c) => c.id !== mediaId);
  releaseUnusedMediaFromState([mediaId], true);

  let spotRemoved = false;
  if (spot.mediaIds.length === 0 && !spot.isCustom) {
    state.spots = state.spots.filter((s) => s.id !== spot.id);
    state.selectedSpotId = null;
    spotRemoved = true;
    if (
      state.activeRegion !== 'ALL' &&
      !state.spots.some((s) => s.region === state.activeRegion)
    ) {
      state.activeRegion = 'ALL';
    }
  }

  persistOverrides();
  renderAll();
  showToast(
    spotRemoved
      ? `已移除最後一張媒體，空景點「${spot.name}」已自動排除消失（硬碟原檔不受影響）`
      : '已排除並移除此照片／影片（硬碟原檔不受影響）'
  );
}

function promoteOverflowMedia(mediaId) {
  const spot = state.spots.find((s) => s.id === state.selectedSpotId);
  if (!spot) return;
  const idx = spot.mediaIds.indexOf(mediaId);
  if (idx < 0) return;
  const copy = [...spot.mediaIds];
  copy.splice(idx, 1);
  // Insert at the last active slot so it immediately appears on the map collage
  const insertAt = Math.max(0, Math.min(spot.slotLimit - 1, copy.length));
  copy.splice(insertAt, 0, mediaId);
  spot.mediaIds = copy;
  persistOverrides();
  renderMapMarkersAndRoutes();
  renderSpotDrawer();
  refreshIcons();
}

function assignMediaIdToSelectedSpot(mediaId) {
  const spot = state.spots.find((s) => s.id === state.selectedSpotId);
  if (!spot) {
    showToast('請先點選一個景點');
    return;
  }
  // Remove from other spots if already assigned there
  for (const s of state.spots) {
    if (s.id !== spot.id) {
      s.mediaIds = s.mediaIds.filter((id) => id !== mediaId);
    }
  }
  state.unlocatedIds = state.unlocatedIds.filter((id) => id !== mediaId);

  if (!spot.mediaIds.includes(mediaId)) {
    // Insert right into the next active slot position
    const activeCount = Math.min(spot.mediaIds.length, spot.slotLimit);
    spot.mediaIds.splice(activeCount, 0, mediaId);
    if (spot.mediaIds.length > spot.slotLimit) {
      spot.slotLimit = Math.min(12, spot.mediaIds.length);
    }
  }
  persistOverrides();
  renderAll();
  showToast(`已放入「${spot.name}」`);
}

function setAddSpotMode(active) {
  state.addSpotMode = active;
  $('atlas-shell').classList.toggle('add-spot-mode', active);
  $('add-spot-banner').hidden = !active;
  $('btn-add-spot-mode').classList.toggle('active-mode', active);
}

function createCustomSpotAt(lat, lng) {
  const guessed = guessPlaceInstant(lat, lng);
  const id = `custom-${Date.now()}`;
  const spot = {
    id,
    name: guessed.fromGazetteer ? `${guessed.name}（自訂）` : '自訂新景點',
    customName: false,
    needsGeocode: !guessed.fromGazetteer,
    region: guessed.region,
    lat: Math.round(lat * 1e6) / 1e6,
    lng: Math.round(lng * 1e6) / 1e6,
    slotLimit: 3,
    mediaIds: [],
    note: '',
    isCustom: true,
  };

  state.spots.push(spot);
  state.activeRegion = 'ALL';
  persistOverrides();
  selectSpot(id, true);
  enrichUnknownSpotNamesInBackground();
  showToast('已建立自訂景點，可直接調整格數並放入照片或影片');
}

function deleteSelectedCustomSpot() {
  if (state.selectedSpotId) {
    removeSpotById(state.selectedSpotId);
  }
}

// ---------------------------------------------------------------------------
// Zero-Upload GPS Grab Flows & Targeted Subfolder Browser
// ---------------------------------------------------------------------------

function updateScanButtonLabel() {
  const checkedCount = state.folderBrowser.selectedSubdirs.size;
  const manualVal = $('local-subdir-input')?.value.trim() || '';
  const manualCount = manualVal
    ? manualVal.split(',').map((s) => s.trim()).filter(Boolean).length
    : 0;
  const totalTargeted = checkedCount + manualCount;
  const labelEl = $('btn-scan-local-label');
  if (!labelEl) return;
  if (totalTargeted > 0) {
    labelEl.textContent = `掃描指定的 ${totalTargeted} 個子資料夾`;
  } else {
    labelEl.textContent = '掃描目前資料夾';
  }
}

async function loadMountedVolumes() {
  const listEl = $('volumes-list');
  if (!listEl) return;
  try {
    const res = await fetch('/api/volumes');
    const data = await res.json();
    if (!data.accessible || !Array.isArray(data.volumes)) {
      listEl.innerHTML = `
        <div class="volume-perm-note">
          目前本機服務尚未取得外接磁碟存取權限。請直接點擊下方「<strong>選取整個資料夾</strong>」選取外接硬碟資料夾（免系統權限、0 B 上傳）。
        </div>
      `;
      return;
    }

    const externalVols = data.volumes.filter((v) => !v.isSystem);
    const chips = externalVols.map((v) => {
      const lockedCls = v.accessible ? '' : 'is-locked';
      const iconName = v.accessible ? 'hard-drive' : 'lock';
      const statusSuffix = v.accessible ? '' : '（需權限）';
      return `
        <button
          type="button"
          class="volume-chip is-external ${lockedCls}"
          draggable="true"
          data-drag-path="${escapeHtml(v.fullPath)}"
          data-enter-volume="${escapeHtml(v.fullPath)}"
          data-vol-accessible="${v.accessible ? '1' : '0'}"
          title="點擊或拖曳至路徑欄：${escapeHtml(v.fullPath)}"
        >
          <i data-lucide="${iconName}"></i>
          <span>${escapeHtml(v.name)}${statusSuffix}</span>
        </button>
      `;
    });

    if (externalVols.length === 0) {
      chips.push(
        `<span class="volumes-hint">尚未偵測到外接硬碟，插入硬碟後按重新整理，或使用下方系統視窗按鈕直接選取資料夾。</span>`
      );
    }

    listEl.innerHTML = chips.join('');
    refreshIcons();
  } catch {
    listEl.innerHTML = `<span class="volumes-hint">請使用上方「快速選取資料夾（含行動硬碟）」按鈕直接選取外接硬碟。</span>`;
  }
}

async function loadFolderBrowser(dirPath = '') {
  const url = dirPath ? `/api/folders?dir=${encodeURIComponent(dirPath)}` : '/api/folders';
  const summaryEl = $('subfolder-summary');
  const listEl = $('subfolder-list');
  summaryEl.textContent = '正在讀取子資料夾...';

  try {
    const res = await fetch(url);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '無法讀取目錄');

    state.folderBrowser.currentDir = data.currentDir;
    state.folderBrowser.parentDir = data.parentDir;
    state.folderBrowser.rootMediaCount = data.rootMediaCount;
    state.folderBrowser.subfolders = data.subfolders || [];
    state.folderBrowser.selectedSubdirs = new Set();

    if (!state.workspaceDir) state.workspaceDir = data.workspaceDir;
    $('local-dir-input').value = data.currentDir;
    $('btn-folder-up').disabled = !data.parentDir;

    summaryEl.textContent = `目前層直屬媒體：${data.rootMediaCount} 筆・子資料夾：${data.subfolders.length} 個`;

    if (data.subfolders.length === 0) {
      listEl.innerHTML = `
        <div class="subfolder-empty">
          此資料夾下目前沒有子資料夾。您可點上方外接硬碟晶片、「上一層」切換目錄，或在下方輸入相對子資料夾路徑。
        </div>
      `;
    } else {
      listEl.innerHTML = data.subfolders
        .map(
          (sf) => `
          <div class="subfolder-row" draggable="true" data-drag-path="${escapeHtml(sf.fullPath)}" data-sf-row="${escapeHtml(sf.relPath)}">
            <label class="subfolder-check-label">
              <input type="checkbox" data-sf-check="${escapeHtml(sf.relPath)}" />
              <i data-lucide="folder"></i>
              <span class="subfolder-name" title="可拖曳至路徑欄換路徑：${escapeHtml(sf.fullPath)}">${escapeHtml(sf.name)}</span>
            </label>
            <span class="subfolder-row-right">
              <span class="subfolder-count">${sf.mediaCount}${sf.mediaCountCapped ? '+' : ''} 筆</span>
              <button type="button" class="mini-pill-btn" data-sf-enter="${escapeHtml(sf.fullPath)}" title="進入此子資料夾">
                <span>進入</span>
              </button>
            </span>
          </div>
        `
        )
        .join('');
    }
    updateScanButtonLabel();
    refreshIcons();
  } catch (err) {
    const isPerm = /EPERM|EACCES|operation not permitted/i.test(err.message || '');
    summaryEl.textContent = `無法讀取：${err.message}`;
    listEl.innerHTML = isPerm
      ? `
        <div class="volume-perm-note">
          系統權限限制了本機服務直接列舉此路徑。建議直接點擊下方「<strong>選取整個資料夾</strong>」零上傳讀取外接硬碟，或在系統隱私設定中允許存取可卸除式磁碟。
        </div>
      `
      : '';
  }
}

function setGrabScanProgress({ active, text = '', pct = null, sub = '', indeterminate = false }) {
  const box = $('grab-progress-box');
  const textEl = $('grab-progress-text');
  const pctEl = $('grab-progress-pct');
  const fillEl = $('grab-progress-fill');
  const subEl = $('grab-progress-sub');
  const scanBtn = $('btn-scan-local-dir');
  const telePill = $('btn-telemetry');
  const teleSummary = $('telemetry-summary');

  if (!active) {
    if (box) box.hidden = true;
    if (fillEl) fillEl.classList.remove('is-indeterminate');
    if (scanBtn) scanBtn.disabled = false;
    if (telePill) telePill.classList.remove('is-scanning');
    renderTelemetry();
    return;
  }

  if (box) box.hidden = false;
  if (textEl) textEl.textContent = text;
  if (pctEl) pctEl.textContent = indeterminate || pct === null ? '...' : `${pct}%`;
  if (fillEl) {
    fillEl.classList.toggle('is-indeterminate', Boolean(indeterminate));
    if (!indeterminate && pct !== null) {
      fillEl.style.width = `${Math.max(4, Math.min(100, pct))}%`;
    }
  }
  if (subEl && sub) subEl.textContent = sub;
  if (scanBtn) scanBtn.disabled = true;
  if (telePill) telePill.classList.add('is-scanning');
  if (teleSummary) teleSummary.textContent = text;
}

function streamLocalScan(url, onProgress) {
  return new Promise((resolve, reject) => {
    const es = new EventSource(url);
    let settled = false;

    es.addEventListener('progress', (ev) => {
      try {
        onProgress(JSON.parse(ev.data));
      } catch {
        // ignore parse glitch
      }
    });

    es.addEventListener('done', (ev) => {
      settled = true;
      es.close();
      try {
        resolve(JSON.parse(ev.data));
      } catch (err) {
        reject(err);
      }
    });

    es.addEventListener('scan_error', (ev) => {
      settled = true;
      es.close();
      try {
        const d = JSON.parse(ev.data);
        reject(new Error(d.error || '掃描失敗'));
      } catch {
        reject(new Error('掃描失敗'));
      }
    });

    es.onerror = () => {
      if (settled) return;
      settled = true;
      es.close();
      reject(new Error('與本機掃描串流連線中斷'));
    };
  });
}

async function scanLocalServerDirectory(dirPath = '', fitAfter = true, options = {}) {
  const { subdirs = [], recursive = false, replace = false, showProgress = true } = options;
  const params = new URLSearchParams();
  if (dirPath) params.set('dir', dirPath);
  if (subdirs.length > 0) params.set('subdirs', subdirs.map((s) => encodeURIComponent(s)).join(','));
  if (recursive) params.set('recursive', '1');

  const qs = params.toString();
  let data;

  if (showProgress && typeof window.EventSource === 'function') {
    setGrabScanProgress({
      active: true,
      text: '正在探索資料夾內的媒體檔案...',
      indeterminate: true,
      sub: '0 B 上傳・僅讀取 EXIF / QuickTime 標頭',
    });
    refreshIcons();

    try {
      const streamUrl = qs ? `/api/scan-stream?${qs}` : '/api/scan-stream';
      data = await streamLocalScan(streamUrl, (p) => {
        if (p.phase === 'discovering') {
          setGrabScanProgress({
            active: true,
            text: '正在探索資料夾與子資料夾...',
            indeterminate: true,
            sub: '0 B 上傳・準備讀取 GPS 標頭',
          });
        } else if (p.phase === 'scanning') {
          const pct = p.total > 0 ? Math.round((p.done / p.total) * 100) : 100;
          setGrabScanProgress({
            active: true,
            text: `讀取 GPS 標頭 ${p.done} / ${p.total}（抓到 ${p.gpsFound} 筆）`,
            pct,
            indeterminate: false,
            sub: `${p.currentFile ? `目前：${p.currentFile}・` : ''}已讀標頭 ${formatBytes(p.bytesRead)}・0 B 上傳`,
          });
        }
      });

      setGrabScanProgress({
        active: true,
        text: `完成！掃描 ${data.stats.totalFiles} 筆（${data.stats.gpsFoundCount} 筆含 GPS・${data.stats.elapsedMs} ms）`,
        pct: 100,
        indeterminate: false,
        sub: `僅讀標頭 ${formatBytes(data.stats.bytesRead)}・實際上傳 0 B`,
      });
      await new Promise((r) => setTimeout(r, 260));
    } finally {
      setGrabScanProgress({ active: false });
    }
  } else {
    const url = qs ? `/api/scan?${qs}` : '/api/scan';
    const res = await fetch(url);
    data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || '掃描失敗');
    }
  }

  if (!state.workspaceDir && !dirPath) {
    state.workspaceDir = data.directory;
  }
  $('local-dir-input').value = data.directory;

  if (replace) {
    stopCountryPlayback(false);
    state.mediaById.clear();
    state.selectedSpotId = null;
    state.activeRegion = 'ALL';
    state.smartTwoPhotoActive = false;
    state.importedBatches = [];
    state.importedBatchPaths.clear();
    state.importedBatchNames.clear();
    state.pendingAutoCheckBatches.clear();
    state.selectedDiskBatches.clear();
  }

  for (const item of data.items) {
    // Strictly skip files without GPS coordinates and excluded files
    if (item.lat === null || item.lng === null) continue;
    if (state.excludedMediaIds.has(item.id)) continue;
    state.mediaById.set(item.id, item);
  }

  state.stats = {
    totalFiles: state.mediaById.size,
    gpsFoundCount: data.stats.gpsFoundCount,
    bytesRead: data.stats.bytesRead,
    bytesUploaded: 0,
    elapsedMs: data.stats.elapsedMs,
  };

  // Cluster first; when smart auto-curate is ON and either batch is large (> 20) OR any spot exceeds smartPhotoTarget,
  // prune BEFORE rendering so the browser NEVER requests hundreds of discarded thumbnails!
  rebuildSpotsFromMedia(!replace, { silent: true });
  const anySpotExceeds = state.spots.some((s) => s.mediaIds.length > state.smartPhotoTarget);
  const shouldAutoPrune = state.smartTwoPhotoAuto && (data.items.length > 20 || anySpotExceeds);

  if (shouldAutoPrune) {
    applySmartTwoPhotoCurateAll(false, { render: true, pruneExtras: true });
  } else {
    updateSmartCurateButtons();
    renderAll();
    enrichUnknownSpotNamesInBackground();
  }

  if (fitAfter && state.spots.length > 0) {
    fitBoundsForRegion('ALL');
  }

  return data;
}

async function ingestBrowserFiles(fileList, assignToSelectedSpot = false, options = {}) {
  if (!fileList || fileList.length === 0) return;
  const { forceMerge = false, unexcludeExplicit = false } = options;

  setGrabScanProgress({
    active: true,
    text: `讀取 GPS 標頭 0 / ${fileList.length}...`,
    pct: 5,
    indeterminate: false,
    sub: '純本機標頭解析・0 B 上傳',
  });
  refreshIcons();

  let result;
  try {
    result = await grabFilesClientSide(fileList, (done, total) => {
      const pct = Math.round((done / total) * 100);
      setGrabScanProgress({
        active: true,
        text: `讀取 GPS 標頭 ${done} / ${total}`,
        pct,
        indeterminate: false,
        sub: '純本機標頭解析・0 B 上傳',
      });
    });

    setGrabScanProgress({
      active: true,
      text: `完成！抓取 ${result.stats.totalFiles} 筆（${result.stats.gpsFoundCount} 筆含 GPS・${result.stats.elapsedMs} ms）`,
      pct: 100,
      indeterminate: false,
      sub: `僅讀標頭 ${formatBytes(result.stats.bytesRead)}・實際上傳 0 B`,
    });
    await new Promise((r) => setTimeout(r, 240));
  } finally {
    setGrabScanProgress({ active: false });
  }

  if (result.items.length === 0) {
    showToast('未偵測到支援的照片或影片格式（JPG / HEIC / MOV / MP4）');
    return;
  }

  const targetSpot = assignToSelectedSpot
    ? state.spots.find((s) => s.id === state.selectedSpotId)
    : null;

  // If only built-in demo footprints are on the map, clear them automatically when the user adds their own real files
  if (!targetSpot && state.spots.length > 0 && state.spots.every((s) => s.isDemo)) {
    clearDemoFootprintsState();
  }

  // Replace current footprints ONLY when explicitly grabbing via Grab Dialog in replace mode (NEVER on full-map drop!)
  if (!targetSpot && !forceMerge && state.folderBrowser.scanMode === 'replace' && result.items.length >= 2) {
    stopCountryPlayback(false);
    state.mediaById.clear();
    state.selectedSpotId = null;
    state.activeRegion = 'ALL';
    state.smartTwoPhotoActive = false;
    state.importedBatches = [];
    state.importedBatchPaths.clear();
    state.importedBatchNames.clear();
    state.pendingAutoCheckBatches.clear();
    state.selectedDiskBatches.clear();
  }

  let skippedNoGps = 0;
  for (const item of result.items) {
    if (!targetSpot && !unexcludeExplicit && state.excludedMediaIds.has(item.id)) continue;
    if (item.lat === null || item.lng === null) {
      if (targetSpot) {
        // Only allow no-GPS file when explicitly placed into a chosen spot slot
        item.lat = targetSpot.lat;
        item.lng = targetSpot.lng;
      } else {
        // Strictly ignore unlocated (no-GPS) files on global scans and free blob memory
        if (item.fullUrl?.startsWith('blob:')) URL.revokeObjectURL(item.fullUrl);
        if (item.thumbUrl?.startsWith('blob:') && item.thumbUrl !== item.fullUrl) URL.revokeObjectURL(item.thumbUrl);
        skippedNoGps++;
        continue;
      }
    }
    state.excludedMediaIds.delete(item.id);
    state.mediaById.set(item.id, item);
  }

  state.stats = {
    totalFiles: state.mediaById.size,
    gpsFoundCount: Array.from(state.mediaById.values()).filter((m) => m.lat !== null).length,
    bytesRead: result.stats.bytesRead,
    bytesUploaded: 0,
    elapsedMs: result.stats.elapsedMs,
  };

  if (targetSpot) {
    for (const item of result.items) {
      if (!targetSpot.mediaIds.includes(item.id)) {
        const activeCount = Math.min(targetSpot.mediaIds.length, targetSpot.slotLimit);
        targetSpot.mediaIds.splice(activeCount, 0, item.id);
        if (targetSpot.mediaIds.length > targetSpot.slotLimit) {
          targetSpot.slotLimit = Math.min(12, targetSpot.mediaIds.length);
        }
      }
    }
    persistOverrides();
    renderAll();
    showToast(
      `已零上傳加入 ${result.items.length} 個來源至「${targetSpot.name}」（耗時 ${result.stats.elapsedMs} ms）`
    );
  } else {
    rebuildSpotsFromMedia(false, { silent: true });
    const anySpotExceeds = state.spots.some((s) => s.mediaIds.length > state.smartPhotoTarget);
    const shouldAutoPrune = state.smartTwoPhotoAuto && (result.items.length > 20 || anySpotExceeds);
    let curatedSuffix = '';
    if (shouldAutoPrune) {
      const resPrune = applySmartTwoPhotoCurateAll(false, { render: true, pruneExtras: true });
      curatedSuffix = `，已每景點隨機精選最多 ${state.smartPhotoTarget} 張（略過 ${resPrune.droppedCount} 筆冗餘）`;
    } else {
      updateSmartCurateButtons();
      renderAll();
      enrichUnknownSpotNamesInBackground();
    }
    const locatedNew = result.items.filter((i) => i.lat !== null && i.lng !== null);
    if (locatedNew.length > 0) {
      persistOverrides();
      fitBoundsForRegion('ALL');
    }
    if (locatedNew.length === 0 && skippedNoGps > 0) {
      showToast(
        `拖入的 ${skippedNoGps} 個檔案不含 GPS 座標，無法自動定位（若要手動放入，請先點開目標景點再拖入右側面板）`,
        5200
      );
    } else {
      const noGpsNote = skippedNoGps > 0 ? `，略過 ${skippedNoGps} 筆無 GPS` : '';
      showToast(
        `已極速讀取 ${result.items.length} 個來源（${result.stats.gpsFoundCount} 個含 GPS${noGpsNote}，${result.stats.elapsedMs} ms，0 B 上傳${curatedSuffix}）`,
        4800
      );
    }
  }
}

function mergeDroppedLocalDiskItems(items, stats, assignToSelectedSpot = false) {
  if (!items || items.length === 0) return;
  const targetSpot = assignToSelectedSpot
    ? state.spots.find((s) => s.id === state.selectedSpotId)
    : null;

  let addedGps = 0;
  let skippedNoGps = 0;
  for (const item of items) {
    if (item.lat === null || item.lng === null) {
      if (targetSpot) {
        item.lat = targetSpot.lat;
        item.lng = targetSpot.lng;
      } else {
        skippedNoGps++;
        continue;
      }
    }
    state.excludedMediaIds.delete(item.id);
    state.mediaById.set(item.id, item);
    addedGps++;
  }

  state.stats = {
    totalFiles: state.mediaById.size,
    gpsFoundCount: Array.from(state.mediaById.values()).filter((m) => m.lat !== null).length,
    bytesRead: stats?.bytesRead || state.stats.bytesRead,
    bytesUploaded: 0,
    elapsedMs: stats?.elapsedMs || 0,
  };

  if (targetSpot) {
    for (const item of items) {
      if (!targetSpot.mediaIds.includes(item.id)) {
        const activeCount = Math.min(targetSpot.mediaIds.length, targetSpot.slotLimit);
        targetSpot.mediaIds.splice(activeCount, 0, item.id);
        if (targetSpot.mediaIds.length > targetSpot.slotLimit) {
          targetSpot.slotLimit = Math.min(12, targetSpot.mediaIds.length);
        }
      }
    }
    persistOverrides();
    renderAll();
    showToast(`已讀取並放入 ${items.length} 筆照片／影片至「${targetSpot.name}」`);
    return;
  }

  rebuildSpotsFromMedia(true, { silent: true });
  const anySpotExceeds = state.spots.some((s) => s.mediaIds.length > state.smartPhotoTarget);
  if (state.smartTwoPhotoAuto && (items.length > 20 || anySpotExceeds)) {
    applySmartTwoPhotoCurateAll(false, { render: true, pruneExtras: true });
  } else {
    persistOverrides();
    updateSmartCurateButtons();
    renderAll();
    enrichUnknownSpotNamesInBackground();
  }
  if (addedGps > 0) {
    fitBoundsForRegion('ALL');
    const skipNote = skippedNoGps > 0 ? `（略過 ${skippedNoGps} 筆無 GPS）` : '';
    showToast(`已從拖放讀取 ${addedGps} 筆含 GPS 媒體並累加至全地圖${skipNote}（${stats?.elapsedMs || 0} ms）`, 4600);
  } else if (skippedNoGps > 0) {
    showToast(`拖入的 ${skippedNoGps} 個檔案不含 GPS 座標（若要手動放入，請點選景點後拖入右側面板）`, 5000);
  }
}

// ---------------------------------------------------------------------------
// Batch JSON Export (with 360px Offline Thumbnails) & Multi-JSON Cumulative Merge
// ---------------------------------------------------------------------------

function suggestDefaultBatchName() {
  const dir = $('local-dir-input')?.value.trim() || state.workspaceDir || '';
  const folderName = dir.split(/[\\/]/).filter(Boolean).pop() || '';
  const regions = Array.from(new Set(state.spots.map((s) => s.region))).slice(0, 3).join('_');
  const today = new Date().toISOString().slice(0, 10);
  return regions ? `${today}_${regions}` : `${today}_${folderName || '足跡批次'}`;
}

function renderImportedBatchesList() {
  const host = $('imported-batches-list');
  if (!host) return;
  if (state.importedBatches.length === 0) {
    host.hidden = true;
    return;
  }
  host.hidden = false;
  host.innerHTML = state.importedBatches
    .map(
      (b) => `
      <span class="batch-pill">
        <i data-lucide="check-circle-2"></i>
        <span>${escapeHtml(b.name)}（${b.spotCount} 景點・${b.mediaCount} 張）</span>
      </span>
    `
    )
    .join('');
  refreshIcons();
}

function extractParentDir(filePath) {
  if (!filePath || typeof filePath !== 'string') return '';
  const cleaned = filePath.replace(/[\\/]+$/, '');
  const idx = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'));
  if (idx <= 0) return '';
  return cleaned.slice(0, idx);
}

function collectSpotSourceDirs(spot) {
  if (!spot) return [];
  const dirs = new Set();
  for (const d of spot.sourceDirs || []) {
    if (d && typeof d === 'string') dirs.add(d);
  }
  for (const id of spot.mediaIds || []) {
    const m = state.mediaById.get(id);
    const p = extractParentDir(m?.filePath);
    if (p) dirs.add(p);
  }
  for (const cand of [...(spot.candidatePool || []), ...(spot.offlineCandidates || [])]) {
    const p = extractParentDir(cand?.filePath);
    if (p) dirs.add(p);
  }
  return Array.from(dirs);
}

function serializeCandidateMediaItem(m) {
  // Keep candidates ultra-lightweight (~220 B each) when filePath exists;
  // only preserve already-embedded offline data when no disk filePath exists.
  const keepEmbedded = !m.filePath && Boolean(m.embeddedThumb || m.embeddedFull);
  return {
    id: m.id,
    name: m.name,
    ext: m.ext,
    type: m.type || 'photo',
    filePath: m.filePath || null,
    subFolder: m.subFolder || '',
    size: m.size || 0,
    headerBytesRead: m.headerBytesRead || 0,
    lat: m.lat ?? null,
    lng: m.lng ?? null,
    dateTaken: m.dateTaken || '',
    camera: m.camera || '',
    duration: m.duration ?? null,
    photoRole: m.photoRole || (m.type === 'video' ? 'video' : 'cityscape'),
    selfieScore: m.selfieScore ?? 0,
    cityscapeScore: m.cityscapeScore ?? 0,
    roleReason: m.roleReason || '',
    ...(keepEmbedded
      ? {
          embeddedThumb: m.embeddedThumb || null,
          embeddedFull: m.embeddedFull || null,
        }
      : {}),
  };
}

function hydrateImportedCandidateItem(c) {
  if (!c || !c.id) return null;
  const diskAvailable = state.hasLocalServer && c._diskAvailable !== false && Boolean(c.filePath);
  const encodedPath = diskAvailable ? encodeURIComponent(c.filePath) : '';
  const liveThumb = encodedPath ? `/api/thumb?file=${encodedPath}&size=480` : '';
  const liveFull = encodedPath
    ? c.type === 'video'
      ? `/api/video?file=${encodedPath}`
      : `/api/full?file=${encodedPath}`
    : '';
  const safeEmbeddedThumb = sanitizeEmbeddedImageUrl(c.embeddedThumb);
  const safeEmbeddedFull = sanitizeEmbeddedImageUrl(c.embeddedFull);
  return {
    ...c,
    type: c.type || 'photo',
    sourceKind: diskAvailable ? 'batch-candidate-disk' : 'batch-candidate-offline',
    _diskAvailable: Boolean(c.filePath) ? diskAvailable : false,
    thumbUrl: liveThumb || safeEmbeddedThumb || safeEmbeddedFull || null,
    fullUrl: liveFull || safeEmbeddedFull || safeEmbeddedThumb || null,
    embeddedThumb: safeEmbeddedThumb,
    embeddedFull: safeEmbeddedFull,
  };
}

let isExportingBatch = false;

async function exportCurrentBatchJson() {
  if (isExportingBatch) return;
  isExportingBatch = true;
  const exportBtn = $('btn-export-batch-json');
  if (exportBtn) exportBtn.disabled = true;

  const t0 = performance.now();
  const embedThumbs = $('chk-batch-embed-thumbs')?.checked ?? true;
  const featuredOnly = $('chk-batch-featured-only')?.checked ?? true;
  const rawName = $('batch-name-input')?.value.trim() || suggestDefaultBatchName();
  const safeFileName = rawName.replace(/[\\/:*?"<>|]+/g, '_');

  const statusEl = $('batch-export-status');
  if (statusEl) {
    statusEl.hidden = false;
    statusEl.textContent = '正在整理本批景點、原檔候選路徑與輕量縮圖...';
  }

  try {
    const exportSpots = [];
    const exportMediaMap = new Map();
    const exportCandidateMap = new Map();
    const allSourceDirsSet = new Set();

    for (const spot of state.spots) {
      const ids = featuredOnly ? spot.mediaIds.slice(0, spot.slotLimit) : [...spot.mediaIds];
      if (ids.length === 0 && !spot.isCustom) continue;

      const activeSet = new Set(ids);
      const spotCandidateIds = [];
      const seenCand = new Set();

      // Always preserve lightweight swap candidates (overflow + candidatePool + offlineCandidates) so "換一張" works after import!
      const rawCandidates = [
        ...spot.mediaIds.slice(spot.slotLimit).map((id) => state.mediaById.get(id)).filter(Boolean),
        ...(spot.candidatePool || []),
        ...(spot.offlineCandidates || []),
      ];
      for (const cand of rawCandidates) {
        if (!cand || !cand.id || cand.type !== 'photo') continue;
        if (activeSet.has(cand.id) || state.excludedMediaIds.has(cand.id) || seenCand.has(cand.id)) continue;
        // Only export candidates that have a disk filePath OR embedded preview
        if (!cand.filePath && !cand.embeddedThumb && !cand.embeddedFull) continue;
        seenCand.add(cand.id);
        spotCandidateIds.push(cand.id);
        if (!exportCandidateMap.has(cand.id)) {
          exportCandidateMap.set(cand.id, cand);
        }
      }

      const spotDirs = collectSpotSourceDirs(spot);
      for (const d of spotDirs) allSourceDirsSet.add(d);

      exportSpots.push({
        id: spot.id,
        name: spot.name,
        customName: Boolean(spot.customName),
        customRegion: Boolean(spot.customRegion),
        region: spot.region,
        lat: spot.lat,
        lng: spot.lng,
        slotLimit: spot.slotLimit,
        mediaIds: ids,
        candidateIds: spotCandidateIds,
        sourceDirs: spotDirs,
        note: spot.note || '',
        firstDate: spot.firstDate || '',
        lastDate: spot.lastDate || '',
        isCustom: Boolean(spot.isCustom),
      });
      for (const id of ids) {
        const m = state.mediaById.get(id);
        if (m && !exportMediaMap.has(id)) {
          exportMediaMap.set(id, m);
        }
      }
    }

    const mediaList = Array.from(exportMediaMap.values());
    const serializedMedia = new Array(mediaList.length);
    let completed = 0;
    let nextIdx = 0;
    const WORKER_COUNT = embedThumbs ? Math.min(4, Math.max(1, mediaList.length)) : 1;

    await Promise.all(
      Array.from({ length: WORKER_COUNT }, async () => {
        while (nextIdx < mediaList.length) {
          const i = nextIdx++;
          const m = mediaList[i];
          let embeddedThumb = m.embeddedThumb || null;
          let embeddedFull = m.embeddedFull || null;
          if (embedThumbs) {
            const pair = await createEmbeddedPairDataUrls(m, {
              thumbMaxDim: 360,
              thumbQuality: 0.72,
              fullMaxDim: 1280,
              fullQuality: 0.76,
            });
            embeddedThumb = pair.embeddedThumb;
            embeddedFull = pair.embeddedFull;
          }
          serializedMedia[i] = {
            id: m.id,
            name: m.name,
            ext: m.ext,
            type: m.type,
            filePath: m.filePath || null,
            subFolder: m.subFolder || '',
            size: m.size || 0,
            headerBytesRead: m.headerBytesRead || 0,
            lat: m.lat,
            lng: m.lng,
            dateTaken: m.dateTaken || '',
            camera: m.camera || '',
            duration: m.duration ?? null,
            photoRole: m.photoRole || (m.type === 'video' ? 'video' : 'cityscape'),
            selfieScore: m.selfieScore ?? 0,
            cityscapeScore: m.cityscapeScore ?? 0,
            roleReason: m.roleReason || '',
            embeddedThumb,
            embeddedFull,
          };
          completed++;
          if (embedThumbs && statusEl) {
            statusEl.textContent = `正在並行壓縮離線縮圖與全螢幕燈箱大圖 ${completed} / ${mediaList.length}...`;
          }
        }
      })
    );

    // Exclude any candidate already serialized inside payload.media
    const serializedCandidates = Array.from(exportCandidateMap.values())
      .filter((c) => !exportMediaMap.has(c.id))
      .map(serializeCandidateMediaItem);

    const hasAnyDiskBackedMedia =
      mediaList.some((m) => Boolean(m.filePath)) || serializedCandidates.some((c) => Boolean(c.filePath));
    if (allSourceDirsSet.size === 0 && hasAnyDiskBackedMedia) {
      const inputDir = $('local-dir-input')?.value.trim() || state.workspaceDir || '';
      if (inputDir) allSourceDirsSet.add(inputDir);
    }
    const sourceDirectories = Array.from(allSourceDirsSet);

    const payload = {
      schemaVersion: 2,
      batchName: rawName,
      exportedAt: new Date().toISOString(),
      sourceDirectory: sourceDirectories[0] || '',
      sourceDirectories,
      spots: exportSpots,
      media: serializedMedia,
      candidateMedia: serializedCandidates,
    };

    const jsonStr = JSON.stringify(payload);
    const fileName = `足跡批次_${safeFileName}.json`;
    const blob = new Blob([jsonStr], { type: 'application/json;charset=utf-8' });

    // 1. When local server is running, also save directly to ./footprint-batches/ on disk
    let savedDiskNote = '';
    if (state.hasLocalServer) {
      try {
        const saveRes = await fetch('/api/batches/save', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fileName, content: jsonStr }),
        });
        const saveData = await saveRes.json();
        if (saveRes.ok && saveData.ok) {
          savedDiskNote = `・已存至專案批次庫`;
        }
      } catch {
        // ignore if offline
      }
    }

    // 2. Also trigger standard browser file download
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.click();
    URL.revokeObjectURL(url);

    const elapsedSec = ((performance.now() - t0) / 1000).toFixed(1);
    const candNote =
      serializedCandidates.length > 0 ? `・含 ${serializedCandidates.length} 張原檔候選路徑` : '';
    if (statusEl) {
      statusEl.textContent = `已匯出「${fileName}」（${exportSpots.length} 景點・${serializedMedia.length} 筆媒體${candNote}・${formatBytes(blob.size)}・${elapsedSec} s${savedDiskNote}）`;
    }
    showToast(`已匯出本批 JSON（${exportSpots.length} 景點${candNote}・${formatBytes(blob.size)}・${elapsedSec} s）`, 4200);

    // Immediately refresh the Step 2 in-app checklist when running with local server
    if (state.hasLocalServer) {
      loadDiskBatchJsonList($('batch-dir-input')?.value.trim() || '');
    }
  } finally {
    isExportingBatch = false;
    if (exportBtn) exportBtn.disabled = false;
  }
}

let batchDeleteConfirmTimer = null;

function resetDeleteCheckedConfirm() {
  const delBtn = $('btn-delete-checked-batches');
  const delLbl = $('btn-delete-checked-label');
  if (delBtn) {
    delBtn.classList.remove('is-confirming');
    delete delBtn.dataset.confirmArmed;
  }
  if (delLbl) {
    const count = state.selectedDiskBatches.size;
    delLbl.textContent = count > 0 ? `刪除已勾選 (${count})` : '刪除已勾選';
  }
}

function updateCheckedBatchImportButton() {
  const count = state.selectedDiskBatches.size;
  const total = state.diskBatchFiles.length;
  const btn = $('btn-import-checked-batches');
  const lbl = $('btn-import-checked-label');
  const delBtn = $('btn-delete-checked-batches');
  const selAllBtn = $('btn-batch-select-all');
  if (btn) btn.disabled = count === 0;
  if (delBtn) delBtn.disabled = count === 0;
  if (lbl) {
    const verb = state.batchImportMode === 'replace' ? '清空載入' : '累加匯入';
    lbl.textContent = `${verb}已勾選 JSON (${count})`;
  }
  resetDeleteCheckedConfirm();
  if (selAllBtn) {
    selAllBtn.textContent = total > 0 && count === total ? '取消全選' : '全選';
  }
}

async function deleteBatchJsonPaths(paths = []) {
  if (!paths || paths.length === 0) return false;
  const importStatus = $('batch-import-status');
  if (importStatus) {
    importStatus.hidden = false;
    importStatus.textContent = `正在刪除 ${paths.length} 份本機批次 JSON 檔案...`;
  }
  try {
    const res = await fetch('/api/batches/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '刪除失敗');

    const deletedList = data.deleted || [];
    const failedList = data.failed || [];
    for (const d of deletedList) {
      state.selectedDiskBatches.delete(d.fullPath);
      state.importedBatchPaths.delete(d.fullPath);
      state.importedBatchNames.delete(d.name);
      state.pendingAutoCheckBatches.delete(d.fullPath);
      state.pendingAutoCheckBatches.delete(d.name);
    }

    if (deletedList.length > 0) {
      const msg =
        deletedList.length === 1
          ? `已刪除「${deletedList[0].name}」`
          : `已刪除 ${deletedList.length} 份批次 JSON 檔案`;
      if (importStatus) importStatus.textContent = msg;
      showToast(msg, 3600);
    } else if (failedList.length > 0) {
      const errMsg = `無法刪除：${failedList[0].error || '檔案受保護或不存在'}`;
      if (importStatus) importStatus.textContent = errMsg;
      showToast(errMsg, 4000);
    }

    await loadDiskBatchJsonList($('batch-dir-input')?.value.trim() || '');
    return deletedList.length > 0;
  } catch (err) {
    showToast(`刪除批次 JSON 失敗：${err.message}`);
    return false;
  }
}

let isPickingNativeBatch = false;

async function pickBatchJsonFilesViaNativeFinder() {
  if (!state.hasLocalServer) {
    $('input-import-batch-json').value = '';
    $('input-import-batch-json').click();
    return;
  }
  if (isPickingNativeBatch) return;
  isPickingNativeBatch = true;
  const btn = $('btn-pick-batch-json');
  const importStatus = $('batch-import-status');
  if (btn) btn.disabled = true;
  if (importStatus) {
    importStatus.hidden = false;
    importStatus.textContent = '正在開啟系統選檔視窗（可按住 Command / Ctrl 複選多份 JSON）...';
  }

  try {
    const dir = $('batch-dir-input')?.value.trim() || '';
    const res = await fetch('/api/batches/pick-native', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dir }),
    });
    const data = await res.json();

    if (data.fallbackToBrowser) {
      // Non-macOS fallback to standard browser <input type="file">
      if (importStatus) importStatus.hidden = true;
      $('input-import-batch-json').value = '';
      $('input-import-batch-json').click();
      return;
    }

    if (data.cancelled || !data.files || data.files.length === 0) {
      if (importStatus) importStatus.textContent = '已取消選檔。';
      return;
    }

    const ok = mergeParsedBatchEntries(data.files, state.batchImportMode);
    if (ok) {
      loadDiskBatchJsonList($('batch-dir-input')?.value.trim() || '');
      $('batch-dialog').close();
    }
  } catch (err) {
    // Graceful fallback if local server unreachable
    $('input-import-batch-json').value = '';
    $('input-import-batch-json').click();
    showToast(`無法開啟系統選檔視窗：${err.message}`);
  } finally {
    isPickingNativeBatch = false;
    if (btn) btn.disabled = false;
  }
}

function isDiskBatchFileImported(f) {
  if (!f) return false;
  if (f.fullPath && state.importedBatchPaths.has(f.fullPath)) return true;
  if (f.name && state.importedBatchNames.has(f.name)) return true;
  if (f.batchName && state.importedBatchNames.has(f.batchName)) return true;
  return false;
}

function consumePendingAutoCheckForFile(f) {
  if (!f || state.pendingAutoCheckBatches.size === 0) return false;
  let matched = false;
  if (f.fullPath && state.pendingAutoCheckBatches.has(f.fullPath)) {
    state.pendingAutoCheckBatches.delete(f.fullPath);
    matched = true;
  }
  if (f.name && state.pendingAutoCheckBatches.has(f.name)) {
    state.pendingAutoCheckBatches.delete(f.name);
    matched = true;
  }
  if (f.batchName && state.pendingAutoCheckBatches.has(f.batchName)) {
    state.pendingAutoCheckBatches.delete(f.batchName);
    matched = true;
  }
  return matched;
}

async function loadDiskBatchJsonList(customDir = '') {
  const listEl = $('batch-disk-list');
  if (!listEl) return;
  listEl.innerHTML = `<div class="subfolder-empty">正在搜尋本機批次 JSON 檔案...</div>`;

  try {
    const url = customDir
      ? `/api/batches/list?dir=${encodeURIComponent(customDir)}`
      : '/api/batches/list';
    const res = await fetch(url);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '讀取失敗');

    state.diskBatchFiles = data.files || [];
    // Keep only selections that still exist in the list
    const validPaths = new Set(state.diskBatchFiles.map((f) => f.fullPath));
    for (const p of Array.from(state.selectedDiskBatches)) {
      if (!validPaths.has(p)) state.selectedDiskBatches.delete(p);
    }
    // Auto-check any JSON that was just imported (via checklist, Finder, or full-map drag & drop)
    for (const f of state.diskBatchFiles) {
      if (consumePendingAutoCheckForFile(f)) {
        state.selectedDiskBatches.add(f.fullPath);
      }
    }

    if (state.diskBatchFiles.length === 0) {
      listEl.innerHTML = `
        <div class="subfolder-empty">
          目前在「專案批次庫 / 下載項目 / 桌面」尚未找到足跡批次 JSON。請先按上方「匯出本批 JSON」，或在上方欄位輸入存放 JSON 的資料夾路徑後按「列出 JSON」。
        </div>
      `;
    } else {
      listEl.innerHTML = state.diskBatchFiles
        .map((f) => {
          const imported = isDiskBatchFileImported(f);
          const checked = state.selectedDiskBatches.has(f.fullPath);
          const importedPill = imported
            ? `<span class="batch-imported-tag" title="此份 JSON 目前已匯入地圖">已匯入</span>`
            : '';
          const countPill =
            f.spotCount !== null && f.spotCount !== undefined
              ? `<span class="batch-count-tag">${f.spotCount} 景點・${f.mediaCount ?? 0} 媒體</span>`
              : '';
          return `
            <div class="batch-disk-row ${checked ? 'is-checked' : ''} ${imported ? 'is-imported' : ''}" data-disk-row="${escapeHtml(f.fullPath)}" title="${escapeHtml(f.fullPath)}">
              <label class="batch-disk-main">
                <span class="batch-disk-left">
                  <input type="checkbox" data-batch-disk-path="${escapeHtml(f.fullPath)}" ${checked ? 'checked' : ''} />
                  <span class="batch-disk-name">${escapeHtml(f.name)}</span>
                  ${importedPill}
                </span>
                <span class="batch-disk-meta">
                  ${countPill}
                  <span class="batch-folder-tag">${escapeHtml(f.folderTag)}</span>
                  <span>${formatBytes(f.size)}</span>
                </span>
              </label>
              <button
                type="button"
                class="batch-del-btn"
                data-delete-batch-path="${escapeHtml(f.fullPath)}"
                data-delete-batch-name="${escapeHtml(f.name)}"
                title="刪除這份 JSON 檔案（按兩下確認）"
                aria-label="刪除 ${escapeHtml(f.name)}"
              >
                <i data-lucide="trash-2"></i>
              </button>
            </div>
          `;
        })
        .join('');
    }
    updateCheckedBatchImportButton();
    refreshIcons();
  } catch (err) {
    listEl.innerHTML = `<div class="subfolder-empty">無法列出 JSON：${escapeHtml(err.message)}</div>`;
  }
}

let isRelinkingOriginalDir = false;

async function relinkSpotsFromDirectories(
  directories = [],
  { targetSpotIds = null, silentIfZero = false, unexcludeMatched = false } = {}
) {
  const dirs = Array.from(new Set((directories || []).map((d) => String(d || '').trim()).filter(Boolean)));
  if (dirs.length === 0 || state.spots.length === 0) {
    return { matchedCandidateCount: 0, matchedSpotCount: 0, relinkedActiveCount: 0, scannedDirs: [] };
  }

  const targetSpots =
    targetSpotIds && targetSpotIds.size > 0
      ? state.spots.filter((s) => targetSpotIds.has(s.id))
      : state.spots;
  if (targetSpots.length === 0) {
    return { matchedCandidateCount: 0, matchedSpotCount: 0, relinkedActiveCount: 0, scannedDirs: [] };
  }

  const targetMediaIds = new Set();
  for (const s of targetSpots) {
    for (const id of s.mediaIds || []) targetMediaIds.add(id);
  }
  const existingMedia = Array.from(targetMediaIds)
    .map((id) => state.mediaById.get(id))
    .filter(Boolean)
    .map((m) => ({
      id: m.id,
      name: m.name,
      size: m.size || 0,
      filePath: m.filePath || null,
      lat: m.lat ?? null,
      lng: m.lng ?? null,
    }));

  const res = await fetch('/api/relink-candidates', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      directories: dirs,
      spots: targetSpots.map((s) => ({
        id: s.id,
        name: s.name,
        region: s.region,
        lat: s.lat,
        lng: s.lng,
        activeMediaIds: s.mediaIds || [],
      })),
      existingMedia,
      radiusKm: state.clusterRadiusKm,
    }),
  });
  const data = await res.json();
  if (!res.ok || !data.ok) {
    throw new Error(data.error || '無法連接原資料夾');
  }

  // 1. Upgrade active media items with recovered disk filePath (while preserving offline embedded fallbacks!)
  const relinkedActiveById = data.relinkedActiveById || {};
  let activeUpgraded = 0;
  for (const [mid, patch] of Object.entries(relinkedActiveById)) {
    const existing = state.mediaById.get(mid);
    if (!existing) continue;
    existing.filePath = patch.filePath;
    if (patch.subFolder) existing.subFolder = patch.subFolder;
    existing.thumbUrl = patch.thumbUrl || existing.thumbUrl;
    existing.fullUrl = patch.fullUrl || existing.fullUrl;
    if (patch.photoRole) existing.photoRole = patch.photoRole;
    if (typeof patch.selfieScore === 'number') existing.selfieScore = patch.selfieScore;
    if (typeof patch.cityscapeScore === 'number') existing.cityscapeScore = patch.cityscapeScore;
    if (patch.roleReason) existing.roleReason = patch.roleReason;
    existing._diskAvailable = true;
    existing.sourceKind = 'batch-with-disk';
    activeUpgraded++;
  }

  // 2. Attach matched disk candidates to each spot's candidatePool (deduplicated by id, filePath, and name+size)
  const matchedBySpotId = data.matchedBySpotId || {};
  let addedCandidatesTotal = 0;
  let updatedSpotsCount = 0;

  for (const spot of state.spots) {
    const incoming = matchedBySpotId[spot.id];
    const hasLinkedActive = (spot.mediaIds || []).some((id) => Boolean(relinkedActiveById[id]));
    if ((!incoming || incoming.length === 0) && !hasLinkedActive) continue;

    spot.candidatePool = spot.candidatePool || [];
    const existingIds = new Set([...(spot.mediaIds || []), ...spot.candidatePool.map((c) => c.id)]);
    const existingPaths = new Set();
    const existingNameSizes = new Set();
    for (const id of spot.mediaIds || []) {
      const m = state.mediaById.get(id);
      if (m?.filePath) existingPaths.add(m.filePath);
      if (m?.name && m?.size) existingNameSizes.add(`${m.name.toLowerCase()}:${m.size}`);
    }
    for (const c of spot.candidatePool) {
      if (c?.filePath) existingPaths.add(c.filePath);
      if (c?.name && c?.size) existingNameSizes.add(`${c.name.toLowerCase()}:${c.size}`);
    }

    let spotAdded = 0;
    for (const cand of incoming || []) {
      if (!cand || !cand.id) continue;
      if (unexcludeMatched) {
        state.excludedMediaIds.delete(cand.id);
      } else if (state.excludedMediaIds.has(cand.id)) {
        continue;
      }
      const nsKey = cand.name && cand.size ? `${cand.name.toLowerCase()}:${cand.size}` : '';
      if (
        existingIds.has(cand.id) ||
        (cand.filePath && existingPaths.has(cand.filePath)) ||
        (nsKey && existingNameSizes.has(nsKey))
      ) {
        continue;
      }
      spot.candidatePool.push(cand);
      existingIds.add(cand.id);
      if (cand.filePath) existingPaths.add(cand.filePath);
      if (nsKey) existingNameSizes.add(nsKey);
      spotAdded++;
    }

    // Clear any offline candidates that are now live on disk
    if (Array.isArray(spot.offlineCandidates) && spot.offlineCandidates.length > 0) {
      spot.offlineCandidates = spot.offlineCandidates.filter(
        (oc) => !existingIds.has(oc.id) && !(oc.filePath && existingPaths.has(oc.filePath))
      );
    }

    if (spotAdded > 0 || hasLinkedActive) {
      const nextDirs = new Set(spot.sourceDirs || []);
      for (const sd of data.scannedDirs || []) nextDirs.add(sd);
      spot.sourceDirs = Array.from(nextDirs);
      updatedSpotsCount++;
      addedCandidatesTotal += spotAdded;
    }
  }

  for (const sd of data.scannedDirs || []) {
    if (!state.relinkedSourceDirs.includes(sd)) state.relinkedSourceDirs.push(sd);
    try {
      localStorage.setItem('footprint_last_relink_dir_v1', sd);
    } catch {
      // ignore
    }
  }

  if (addedCandidatesTotal > 0 || activeUpgraded > 0) {
    persistOverrides();
    renderAll();
    const folderLabel = (data.scannedDirs?.[0] || dirs[0]).split(/[\\/]/).filter(Boolean).pop() || '原資料夾';
    showToast(
      `已連回「${folderLabel}」：為 ${updatedSpotsCount} 個景點補回 ${addedCandidatesTotal} 張「換一張」候選照片（可重匯 JSON 保存路徑）`,
      5200
    );
  } else if (!silentIfZero) {
    if (!data.scannedDirs || data.scannedDirs.length === 0) {
      showToast('原資料夾路徑目前不存在或尚未掛載，請選擇照片資料夾', 4000);
    } else {
      showToast('在此資料夾中找不到與目前景點同地點的其他照片，請確認是否選對資料夾', 4400);
    }
  }

  return {
    matchedCandidateCount: addedCandidatesTotal,
    matchedSpotCount: updatedSpotsCount,
    relinkedActiveCount: activeUpgraded,
    scannedDirs: data.scannedDirs || [],
  };
}

async function promptRelinkOriginalFolder(spot, { forcePicker = false } = {}) {
  if (isRelinkingOriginalDir) return;
  isRelinkingOriginalDir = true;
  const origBtn = $('btn-drawer-relink-orig');
  const origLbl = $('drawer-relink-label');
  const prevLabel = origLbl?.textContent || '';
  if (origBtn) origBtn.disabled = true;
  if (origLbl) origLbl.textContent = '正在連接原資料夾...';

  try {
    const knownDirs = collectSpotSourceDirs(spot);
    if (!forcePicker && knownDirs.length > 0) {
      const autoRes = await relinkSpotsFromDirectories(knownDirs, {
        silentIfZero: true,
        unexcludeMatched: true,
      });
      if (autoRes.matchedCandidateCount > 0 || autoRes.relinkedActiveCount > 0) {
        return;
      }
      // Remembered path wasn't mounted or had 0 extra candidates -> fall through to native folder picker
      showToast('原路徑未掛載或查無更多候選，請於系統視窗挑選原照片資料夾...', 3000);
    }

    let defaultDir = knownDirs[0] || state.relinkedSourceDirs[state.relinkedSourceDirs.length - 1] || '';
    if (!defaultDir) {
      try {
        defaultDir = localStorage.getItem('footprint_last_relink_dir_v1') || '';
      } catch {
        // ignore
      }
    }

    const pickRes = await fetch('/api/pick-folder-native', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dir: defaultDir }),
    });
    const pickData = await pickRes.json();

    if (pickData.fallbackToBrowser) {
      const manualRow = $('drawer-relink-manual-row');
      const manualInput = $('drawer-relink-path-input');
      if (manualRow && manualInput) {
        manualRow.hidden = false;
        manualInput.value = defaultDir;
        manualInput.focus();
      }
      return;
    }

    if (pickData.cancelled || !pickData.path) {
      return;
    }

    if (origLbl) origLbl.textContent = '正在比對原照片 GPS...';
    await relinkSpotsFromDirectories([pickData.path], { silentIfZero: false, unexcludeMatched: true });
  } catch (err) {
    showToast(`連接原資料夾失敗：${err.message}`, 4200);
  } finally {
    isRelinkingOriginalDir = false;
    if (origBtn) origBtn.disabled = false;
    if (origLbl && origLbl.textContent.startsWith('正在')) {
      origLbl.textContent = prevLabel;
    }
    renderSpotDrawer();
    refreshIcons();
  }
}

function mergeParsedBatchEntries(parsedEntries, mode = 'merge') {
  const importStatus = $('batch-import-status');
  if (!parsedEntries || parsedEntries.length === 0) {
    showToast('沒有可匯入的足跡 JSON 資料');
    return false;
  }

  if (mode === 'merge' && state.spots.length > 0 && state.spots.every((s) => s.isDemo)) {
    clearDemoFootprintsState();
  }

  if (mode === 'replace') {
    stopCountryPlayback(false);
    state.mediaById.clear();
    state.spots = [];
    state.unlocatedIds = [];
    state.selectedSpotId = null;
    state.activeRegion = 'ALL';
    state.importedBatches = [];
    state.importedBatchPaths.clear();
    state.importedBatchNames.clear();
    state.pendingAutoCheckBatches.clear();
    state.selectedDiskBatches.clear();
    state.savedOverrides = { spotsById: {}, customSpots: [], excludedMediaIds: [] };
    state.excludedMediaIds.clear();
  }

  let addedMediaTotal = 0;
  let addedSpotsTotal = 0;
  let restoredCandidatesTotal = 0;
  let validFileCount = 0;
  const autoRelinkDirs = new Set();
  const autoRelinkSpotIds = new Set();

  for (const entry of parsedEntries) {
    const { name, data: parsed, error } = entry;
    if (error || !parsed || !Array.isArray(parsed.spots)) {
      showToast(`${name} 不是有效的足跡 JSON 格式`);
      continue;
    }

    // Support both v2 (top-level parsed.media + spot.mediaIds) and legacy v1 (nested spot.media)
    const mediaArr = Array.isArray(parsed.media) ? [...parsed.media] : [];
    if (mediaArr.length === 0) {
      for (const sp of parsed.spots) {
        if (Array.isArray(sp.media)) {
          sp.mediaIds = sp.mediaIds || [];
          for (let i = 0; i < sp.media.length; i++) {
            const legacy = sp.media[i];
            const lid = legacy.id || `legacy-${sp.id}-${i}-${legacy.name || 'item'}`;
            sp.mediaIds.push(lid);
            mediaArr.push({ ...legacy, id: lid });
          }
        }
      }
    }

    const availableDirsSet = new Set(Array.isArray(parsed._availableSourceDirs) ? parsed._availableSourceDirs : []);
    const hasExplicitSourceDirs = Array.isArray(parsed.sourceDirectories) && parsed.sourceDirectories.length > 0;
    const hasAnyDiskFilePath =
      mediaArr.some((m) => Boolean(m?.filePath)) ||
      (Array.isArray(parsed.candidateMedia) && parsed.candidateMedia.some((c) => Boolean(c?.filePath)));

    const entrySourceDirs = [];
    if (hasExplicitSourceDirs) {
      for (const d of parsed.sourceDirectories) {
        if (d && !entrySourceDirs.includes(d)) entrySourceDirs.push(d);
      }
    } else if (hasAnyDiskFilePath && parsed.sourceDirectory) {
      entrySourceDirs.push(parsed.sourceDirectory);
    }

    let batchMediaCount = 0;
    for (const m of mediaArr) {
      if (!m || !m.id) continue;
      // Explicitly importing a batch JSON should always restore its media even if previously removed from map
      state.excludedMediaIds.delete(m.id);
      if (!state.mediaById.has(m.id)) {
        // If server verified the external drive is currently unmounted (_diskAvailable === false),
        // jump straight to embedded offline 360px / 1280px images with ZERO failed HTTP 404 requests!
        const diskAvailable = state.hasLocalServer && m._diskAvailable !== false && Boolean(m.filePath);
        const encodedPath = diskAvailable ? encodeURIComponent(m.filePath) : '';
        const liveThumb = encodedPath ? `/api/thumb?file=${encodedPath}&size=480` : '';
        const liveFull = encodedPath
          ? m.type === 'video'
            ? `/api/video?file=${encodedPath}`
            : `/api/full?file=${encodedPath}`
          : '';

        const safeEmbeddedThumb = sanitizeEmbeddedImageUrl(m.embeddedThumb);
        const safeEmbeddedFull = sanitizeEmbeddedImageUrl(m.embeddedFull);
        state.mediaById.set(m.id, {
          ...m,
          _diskAvailable: Boolean(m.filePath) ? diskAvailable : false,
          sourceKind: diskAvailable ? 'batch-with-disk' : 'batch-embedded',
          thumbUrl: liveThumb || safeEmbeddedThumb || safeEmbeddedFull || null,
          fullUrl: liveFull || safeEmbeddedFull || safeEmbeddedThumb || null,
          embeddedThumb: safeEmbeddedThumb,
          embeddedFull: safeEmbeddedFull,
        });
        addedMediaTotal++;
      }
      batchMediaCount++;
    }

    // Build lookup map of lightweight swap candidates stored in payload.candidateMedia
    const candidateById = new Map();
    if (Array.isArray(parsed.candidateMedia)) {
      for (const rawCand of parsed.candidateMedia) {
        const hydrated = hydrateImportedCandidateItem(rawCand);
        if (hydrated) candidateById.set(hydrated.id, hydrated);
      }
    }

    let batchSpotCount = 0;
    for (const sp of parsed.spots) {
      if (!sp || typeof sp.lat !== 'number' || typeof sp.lng !== 'number') continue;
      const validIds = (sp.mediaIds || []).filter((id) => state.mediaById.has(id));
      if (validIds.length === 0 && !sp.isCustom) continue;

      // Gather restored swap candidates for this spot (live on disk / embedded vs offline unmounted)
      const incomingRawCands = [];
      for (const cid of sp.candidateIds || []) {
        const found = candidateById.get(cid) || state.mediaById.get(cid);
        if (found) incomingRawCands.push(found);
      }
      for (const inlineCand of sp.candidatePool || []) {
        const hydrated = hydrateImportedCandidateItem(inlineCand);
        if (hydrated) incomingRawCands.push(hydrated);
      }

      const liveCandidates = [];
      const offlineCandidates = [];
      const seenCandIds = new Set(validIds);
      for (const cand of incomingRawCands) {
        if (!cand || !cand.id || seenCandIds.has(cand.id)) continue;
        state.excludedMediaIds.delete(cand.id);
        seenCandIds.add(cand.id);
        if (isDisplayableSwapCandidate(cand)) {
          liveCandidates.push(cand);
        } else if (cand.filePath) {
          offlineCandidates.push(cand);
        }
      }

      // Derive original disk folder paths for this spot
      const spotDirsSet = new Set();
      for (const d of sp.sourceDirs || []) {
        if (d && typeof d === 'string') spotDirsSet.add(d);
      }
      for (const id of validIds) {
        const p = extractParentDir(state.mediaById.get(id)?.filePath);
        if (p) spotDirsSet.add(p);
      }
      for (const cand of [...liveCandidates, ...offlineCandidates]) {
        const p = extractParentDir(cand?.filePath);
        if (p) spotDirsSet.add(p);
      }
      if (spotDirsSet.size === 0) {
        for (const d of entrySourceDirs) spotDirsSet.add(d);
      }
      const spotDirs = Array.from(spotDirsSet);

      let existing =
        state.spots.find((s) => s.id === sp.id) ||
        state.spots.find(
          (s) =>
            !s.isCustom &&
            sp.name &&
            s.name === sp.name &&
            haversineKm(s.lat, s.lng, sp.lat, sp.lng) <= 2
        );

      let targetSpot;
      if (existing) {
        targetSpot = existing;
        existing.candidatePool = existing.candidatePool || [];
        existing.offlineCandidates = existing.offlineCandidates || [];
        const existingPoolIds = new Set([
          ...existing.mediaIds,
          ...existing.candidatePool.map((c) => c.id),
        ]);
        for (const mid of validIds) {
          if (existing.mediaIds.includes(mid)) continue;
          if (existing.mediaIds.length < existing.slotLimit) {
            existing.mediaIds.push(mid);
          } else {
            // Keep merged extras beyond slotLimit as swap candidates so "換一張" stays rich!
            const extraMedia = state.mediaById.get(mid);
            if (extraMedia && !existingPoolIds.has(mid)) {
              existing.candidatePool.push(extraMedia);
              existingPoolIds.add(mid);
              restoredCandidatesTotal++;
            }
          }
        }
        for (const cand of liveCandidates) {
          if (!existingPoolIds.has(cand.id)) {
            existing.candidatePool.push(cand);
            existingPoolIds.add(cand.id);
            restoredCandidatesTotal++;
          }
        }
        const existingOffIds = new Set([...existingPoolIds, ...existing.offlineCandidates.map((c) => c.id)]);
        for (const oc of offlineCandidates) {
          if (!existingOffIds.has(oc.id)) {
            existing.offlineCandidates.push(oc);
            existingOffIds.add(oc.id);
          }
        }
        if (spotDirs.length > 0) {
          existing.sourceDirs = Array.from(new Set([...(existing.sourceDirs || []), ...spotDirs]));
        }
        if (sp.note && !existing.note) existing.note = sp.note;
      } else {
        targetSpot = {
          id: sp.id,
          name: sp.name || '匯入景點',
          customName: Boolean(sp.customName || sp.name),
          customRegion: Boolean(sp.customRegion || (sp.region && !FALLBACK_REGIONS.has(sp.region))),
          needsGeocode: false,
          region: sp.region || '探索足跡',
          lat: sp.lat,
          lng: sp.lng,
          slotLimit: Math.min(12, Math.max(1, sp.slotLimit || validIds.length || 2)),
          mediaIds: validIds,
          candidatePool: liveCandidates,
          offlineCandidates,
          sourceDirs: spotDirs,
          note: sp.note || '',
          firstDate: sp.firstDate || '',
          lastDate: sp.lastDate || '',
          isCustom: Boolean(sp.isCustom),
        };
        state.spots.push(targetSpot);
        addedSpotsTotal++;
        restoredCandidatesTotal += liveCandidates.length;
      }

      // If this spot currently has 0 swap candidates, check if its original disk folder is mounted for instant auto-relink!
      if (getSwapCandidatesForSpot(targetSpot).length === 0 && spotDirs.length > 0) {
        const mountedDirs = spotDirs.filter(
          (d) =>
            availableDirsSet.has(d) ||
            (targetSpot.mediaIds || []).some((id) => {
              const m = state.mediaById.get(id);
              return m?._diskAvailable && extractParentDir(m.filePath) === d;
            })
        );
        if (mountedDirs.length > 0) {
          autoRelinkSpotIds.add(targetSpot.id);
          for (const md of mountedDirs) autoRelinkDirs.add(md);
        }
      }

      batchSpotCount++;
    }

    if (batchSpotCount > 0 || batchMediaCount > 0) {
      validFileCount++;
      const bName = parsed.batchName || name.replace(/\.json$/i, '');
      // Track imported JSON identity & auto-check it in the Step 2 checklist so the user clearly sees what is imported
      if (entry.fullPath) {
        state.importedBatchPaths.add(entry.fullPath);
        state.selectedDiskBatches.add(entry.fullPath);
        state.pendingAutoCheckBatches.add(entry.fullPath);
      }
      if (name) {
        state.importedBatchNames.add(name);
        state.pendingAutoCheckBatches.add(name);
      }
      if (bName) {
        state.importedBatchNames.add(bName);
        state.pendingAutoCheckBatches.add(bName);
      }
      // Immediately check any already-loaded matching row in state.diskBatchFiles
      for (const df of state.diskBatchFiles) {
        if (
          (entry.fullPath && df.fullPath === entry.fullPath) ||
          (name && df.name === name) ||
          (bName && df.batchName === bName)
        ) {
          state.selectedDiskBatches.add(df.fullPath);
          state.importedBatchPaths.add(df.fullPath);
        }
      }
      const existingPill = state.importedBatches.find((b) => b.name === bName);
      if (existingPill) {
        existingPill.spotCount = batchSpotCount;
        existingPill.mediaCount = batchMediaCount;
      } else {
        state.importedBatches.push({
          name: bName,
          spotCount: batchSpotCount,
          mediaCount: batchMediaCount,
        });
      }
    }
  }

  state.spots.sort((a, b) => (a.firstDate || '').localeCompare(b.firstDate || ''));
  state.stats.totalFiles = state.mediaById.size;
  state.stats.gpsFoundCount = Array.from(state.mediaById.values()).filter((m) => m.lat !== null).length;

  persistOverrides();
  renderImportedBatchesList();
  fitBoundsForRegion('ALL');

  const candSummary =
    restoredCandidatesTotal > 0 ? `・已載入 ${restoredCandidatesTotal} 張候選可換圖` : '';
  const summary = `已${mode === 'merge' ? '累加合併' : '載入'} ${validFileCount} 份足跡 JSON（新增 ${addedSpotsTotal} 景點・${addedMediaTotal} 筆媒體${candSummary}，全地圖共 ${state.spots.length} 景點）`;
  if (importStatus) {
    importStatus.hidden = false;
    importStatus.textContent = summary;
  }
  showToast(summary, 4800);

  // Automatically reconnect back to verified mounted original folder(s) when local server is running
  if (state.hasLocalServer && autoRelinkDirs.size > 0 && autoRelinkSpotIds.size > 0) {
    relinkSpotsFromDirectories(Array.from(autoRelinkDirs), {
      targetSpotIds: autoRelinkSpotIds,
      silentIfZero: true,
      unexcludeMatched: true,
    }).catch(() => {});
  }

  return validFileCount > 0;
}

async function importSelectedDiskBatches() {
  const selectedPaths = Array.from(state.selectedDiskBatches);
  if (selectedPaths.length === 0) {
    showToast('請先勾選至少 1 份批次 JSON 檔案');
    return false;
  }
  // In merge mode, if user kept previously imported JSONs checked and added new ones, only fetch the newly checked JSONs for speed!
  const paths =
    state.batchImportMode === 'merge'
      ? (() => {
          const fresh = selectedPaths.filter((p) => {
            const meta = state.diskBatchFiles.find((f) => f.fullPath === p);
            return meta ? !isDiskBatchFileImported(meta) : !state.importedBatchPaths.has(p);
          });
          return fresh.length > 0 ? fresh : selectedPaths;
        })()
      : selectedPaths;

  const importStatus = $('batch-import-status');
  if (importStatus) {
    importStatus.hidden = false;
    importStatus.textContent = `正在讀取並合併 ${paths.length} 份本機足跡 JSON...`;
  }
  try {
    const res = await fetch('/api/batches/read', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '讀取失敗');
    const ok = mergeParsedBatchEntries(data.files || [], state.batchImportMode);
    if (ok) {
      // Keep imported JSONs checked so the user can immediately tell which JSONs are already imported!
      updateCheckedBatchImportButton();
      $('batch-dialog').close();
    }
    return ok;
  } catch (err) {
    showToast(`讀取批次 JSON 失敗：${err.message}`);
    return false;
  }
}

async function importBatchJsonFiles(fileList, mode = 'merge') {
  const files = Array.from(fileList || []).filter((f) => f.name.toLowerCase().endsWith('.json'));
  const importStatus = $('batch-import-status');
  if (files.length === 0) {
    showToast('請選擇 .json 格式的足跡批次檔案');
    return false;
  }
  if (importStatus) {
    importStatus.hidden = false;
    importStatus.textContent = `正在讀取並合併 ${files.length} 份足跡 JSON...`;
  }
  const entries = [];
  const filePathsToCheck = new Set();
  const dirsToCheck = new Set();
  for (const file of files) {
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      entries.push({ name: file.name, data: parsed });
      if (parsed && typeof parsed === 'object') {
        for (const m of parsed.media || []) {
          if (m?.filePath) filePathsToCheck.add(m.filePath);
        }
        for (const c of parsed.candidateMedia || []) {
          if (c?.filePath) filePathsToCheck.add(c.filePath);
        }
        for (const sp of parsed.spots || []) {
          for (const c of sp?.candidatePool || []) {
            if (c?.filePath) filePathsToCheck.add(c.filePath);
          }
          for (const d of sp?.sourceDirs || []) {
            if (d) dirsToCheck.add(d);
          }
        }
        for (const d of parsed.sourceDirectories || []) {
          if (d) dirsToCheck.add(d);
        }
        if (parsed.sourceDirectory) dirsToCheck.add(parsed.sourceDirectory);
      }
    } catch (err) {
      entries.push({ name: file.name, error: err.message });
    }
  }

  // Ask local server which original paths & source folders are mounted (only when local server is available)
  if (state.hasLocalServer && (filePathsToCheck.size > 0 || dirsToCheck.size > 0)) {
    try {
      const chkRes = await fetch('/api/batches/check-paths', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filePaths: Array.from(filePathsToCheck),
          directories: Array.from(dirsToCheck),
        }),
      });
      if (chkRes.ok) {
        const chk = await chkRes.json();
        const availFiles = chk.availableFiles || {};
        const availDirs = Array.isArray(chk.availableDirs) ? chk.availableDirs : [];
        for (const entry of entries) {
          const d = entry.data;
          if (!d || typeof d !== 'object') continue;
          for (const m of d.media || []) {
            if (m?.filePath && m.filePath in availFiles) m._diskAvailable = availFiles[m.filePath];
          }
          for (const c of d.candidateMedia || []) {
            if (c?.filePath && c.filePath in availFiles) c._diskAvailable = availFiles[c.filePath];
          }
          for (const sp of d.spots || []) {
            for (const c of sp?.candidatePool || []) {
              if (c?.filePath && c.filePath in availFiles) c._diskAvailable = availFiles[c.filePath];
            }
          }
          d._availableSourceDirs = availDirs;
        }
      }
    } catch {
      // offline fallback
    }
  }

  return mergeParsedBatchEntries(entries, mode);
}

// ---------------------------------------------------------------------------
// Assign Slot Dialog
// ---------------------------------------------------------------------------

function openAssignDialog() {
  const spot = state.spots.find((s) => s.id === state.selectedSpotId);
  if (!spot) return;

  $('assign-dialog-title').textContent = `放入照片或影片到「${spot.name}」`;

  // Offer unlocated items + overflow items + items from other spots
  const candidates = Array.from(state.mediaById.values()).filter(
    (m) => !spot.mediaIds.slice(0, spot.slotLimit).includes(m.id)
  );

  const poolWrap = $('assign-pool-wrap');
  const poolGrid = $('assign-pool-grid');

  if (candidates.length === 0) {
    poolWrap.hidden = true;
  } else {
    poolWrap.hidden = false;
    $('assign-pool-heading').textContent = `或從已抓取的來源指派 (${candidates.length})`;
    poolGrid.innerHTML = candidates
      .map((m) => {
        const thumb = m.thumbUrl
          ? `<img src="${escapeHtml(m.thumbUrl)}" alt="${escapeHtml(m.name)}" />`
          : `<div class="slot-media-fallback"><span>${escapeHtml(m.ext)}</span></div>`;
        return `
          <button type="button" class="assign-pool-item" data-pick-pool-media="${escapeHtml(m.id)}">
            ${thumb}
            <span class="assign-pool-caption">${escapeHtml(m.name)}</span>
          </button>
        `;
      })
      .join('');
  }

  $('assign-dialog').showModal();
  refreshIcons();
}

// ---------------------------------------------------------------------------
// Cinema Lightbox (Full-Res Photo & H.264 Range-Streamed Video Player)
// ---------------------------------------------------------------------------

function stopCinemaLightboxAutoplay() {
  if (state.lightbox.timer) {
    clearTimeout(state.lightbox.timer);
    state.lightbox.timer = null;
  }
  state.lightbox.autoplay = false;
  updateCinemaAutoplayButton();
}

function updateCinemaAutoplayButton() {
  const btn = $('btn-lb-autoplay');
  if (!btn) return;
  const hasMulti = state.lightbox.mediaIds.length > 1;
  btn.hidden = !hasMulti;
  const dwellWrap = $('lb-dwell-control');
  if (dwellWrap) dwellWrap.hidden = !hasMulti;
  btn.classList.toggle('is-playing', state.lightbox.autoplay);
  const compactMobile = window.innerWidth <= 720;
  if (state.lightbox.autoplay) {
    btn.innerHTML = `<i data-lucide="pause"></i><span>${compactMobile ? '暫停' : '暫停輪播'}</span>`;
  } else {
    btn.innerHTML = `<i data-lucide="play"></i><span>${compactMobile ? '輪播' : '自動輪播'}</span>`;
  }
  refreshIcons();
}

function scheduleCinemaLightboxAutoplay() {
  if (state.lightbox.timer) {
    clearTimeout(state.lightbox.timer);
    state.lightbox.timer = null;
  }
  if (!state.lightbox.autoplay || !$('lightbox-dialog')?.open || state.lightbox.mediaIds.length <= 1) {
    return;
  }
  const currentId = state.lightbox.mediaIds[state.lightbox.index];
  const currentMedia = state.mediaById.get(currentId);
  // Pause auto-advance while viewing a video so it doesn't cut off playback
  if (currentMedia?.type === 'video') return;
  state.lightbox.timer = setTimeout(() => {
    if (!state.lightbox.autoplay || !$('lightbox-dialog')?.open) return;
    stepLightbox(1);
    scheduleCinemaLightboxAutoplay();
  }, state.playback.dwellMs);
}

function openLightbox(spotId, startMediaId = null) {
  const spot = state.spots.find((s) => s.id === spotId);
  if (!spot) return;
  const active = getSpotActiveMedia(spot);
  if (active.length === 0) return;

  stopCinemaLightboxAutoplay();
  const mediaIds = active.map((m) => m.id);
  const startIdx = startMediaId ? Math.max(0, mediaIds.indexOf(startMediaId)) : 0;

  state.lightbox = { spotId, mediaIds, index: startIdx, autoplay: false, timer: null };
  syncDwellInputs();
  renderLightboxContent();
  updateCinemaAutoplayButton();
  $('lightbox-dialog').showModal();
  refreshIcons();
}

function renderLightboxContent() {
  const { spotId, mediaIds, index } = state.lightbox;
  const spot = state.spots.find((s) => s.id === spotId);
  const m = state.mediaById.get(mediaIds[index]);
  if (!spot || !m) return;

  $('lb-spot-name').textContent = spot.name;
  $('lb-counter').textContent = `${index + 1} / ${mediaIds.length}`;
  $('lb-filename').textContent = m.name;
  $('lb-datetime').textContent = formatDateTime(m.dateTaken);
  $('lb-coord').textContent = formatCoord(m.lat ?? spot.lat, m.lng ?? spot.lng);
  $('lb-camera').textContent = m.camera || m.ext;
  $('lb-source-badge').textContent = `僅讀標頭 ${formatBytes(m.headerBytesRead)}・0 B 上傳`;

  $('lb-prev').hidden = mediaIds.length <= 1;
  $('lb-next').hidden = mediaIds.length <= 1;

  const host = $('lb-media-host');
  if (m.type === 'video') {
    host.innerHTML = `
      <video
        src="${escapeHtml(m.fullUrl || '')}"
        poster="${getDisplayThumbSrc(m) ? escapeHtml(getDisplayThumbSrc(m)) : ''}"
        controls
        autoplay
        playsinline
      ></video>
    `;
  } else if (m.isHeicClientOnly) {
    const quickSrc = getDisplayThumbSrc(m);
    host.innerHTML = quickSrc
      ? `<img src="${escapeHtml(quickSrc)}" alt="${escapeHtml(m.name)}" />`
      : `<div class="slot-media-fallback"><span>正在本機解碼 HEIC 高解析預覽...</span></div>`;
    ensureBrowserHeicFull(m).then((hiResUrl) => {
      if (hiResUrl && $('lightbox-dialog').open && state.lightbox.mediaIds[state.lightbox.index] === m.id) {
        host.innerHTML = `<img src="${escapeHtml(hiResUrl)}" alt="${escapeHtml(m.name)}" />`;
      }
    });
  } else {
    const primary = getDisplayFullSrc(m);
    const rawFb = getOfflineFullFallback(m);
    const fb = rawFb && rawFb !== primary ? sanitizeEmbeddedImageUrl(rawFb) || '' : '';
    const fbAttr = fb ? `data-fallback-src="${escapeHtml(fb)}"` : '';
    host.innerHTML = `<img src="${escapeHtml(primary)}" alt="${escapeHtml(m.name)}" ${fbAttr} />`;
  }
}

function stepLightbox(delta) {
  const { mediaIds, index } = state.lightbox;
  if (mediaIds.length <= 1) return;
  state.lightbox.index = (index + delta + mediaIds.length) % mediaIds.length;
  renderLightboxContent();
}

function closeLightbox() {
  stopCinemaLightboxAutoplay();
  const dlg = $('lightbox-dialog');
  const video = dlg.querySelector('video');
  if (video) {
    video.pause();
    video.removeAttribute('src');
    video.load();
  }
  if (dlg.open) dlg.close();
}

// ---------------------------------------------------------------------------
// Event Wiring
// ---------------------------------------------------------------------------

function bindEvents() {
  // Safe capture-phase image error fallback handler (zero inline onerror JS — prevents DOM XSS from untrusted JSONs)
  document.addEventListener(
    'error',
    (e) => {
      const img = e.target;
      if (!(img instanceof HTMLImageElement)) return;
      const fb = img.dataset.fallbackSrc;
      if (fb && !img.dataset.fbUsed) {
        img.dataset.fbUsed = '1';
        img.src = fb;
        return;
      }
      if (img.dataset.hideOnError === '1') {
        img.style.display = 'none';
      }
      if (img.dataset.showSiblingOnError === '1' && img.nextElementSibling) {
        img.nextElementSibling.hidden = false;
      }
    },
    true
  );

  // Toggle / close left spot rail
  $('btn-toggle-rail').addEventListener('click', () => {
    const rail = $('spot-rail');
    const collapsed = rail.classList.toggle('collapsed');
    $('btn-toggle-rail').setAttribute('aria-expanded', String(!collapsed));
  });

  $('btn-close-rail')?.addEventListener('click', () => {
    const rail = $('spot-rail');
    if (rail && !rail.classList.contains('collapsed')) {
      rail.classList.add('collapsed');
      $('btn-toggle-rail')?.setAttribute('aria-expanded', 'false');
    }
  });

  // Open Batch JSON Export & Cumulative Import Dialog
  const openBatchDialog = () => {
    $('batch-name-input').value = suggestDefaultBatchName();
    if ($('batch-export-status')) $('batch-export-status').hidden = true;
    if ($('batch-import-status')) $('batch-import-status').hidden = true;
    renderImportedBatchesList();
    $('batch-dialog').showModal();
    if (state.hasLocalServer) {
      loadDiskBatchJsonList($('batch-dir-input')?.value.trim() || '');
    }
    refreshIcons();
  };

  $('btn-open-batch').addEventListener('click', openBatchDialog);

  $('btn-export-batch-json').addEventListener('click', () => {
    exportCurrentBatchJson();
  });

  $('btn-batch-scan-dir').addEventListener('click', () => {
    loadDiskBatchJsonList($('batch-dir-input').value.trim());
  });

  $('batch-dir-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      loadDiskBatchJsonList($('batch-dir-input').value.trim());
    }
  });

  $('btn-batch-select-all').addEventListener('click', () => {
    if (state.diskBatchFiles.length === 0) return;
    const allSelected = state.selectedDiskBatches.size === state.diskBatchFiles.length;
    state.selectedDiskBatches.clear();
    if (!allSelected) {
      for (const f of state.diskBatchFiles) state.selectedDiskBatches.add(f.fullPath);
    }
    document.querySelectorAll('#batch-disk-list [data-batch-disk-path]').forEach((chk) => {
      const isChk = state.selectedDiskBatches.has(chk.dataset.batchDiskPath);
      chk.checked = isChk;
      chk.closest('.batch-disk-row')?.classList.toggle('is-checked', isChk);
    });
    updateCheckedBatchImportButton();
  });

  $('batch-disk-list').addEventListener('change', (e) => {
    const chk = e.target.closest('[data-batch-disk-path]');
    if (!chk) return;
    const fullPath = chk.dataset.batchDiskPath;
    const row = chk.closest('.batch-disk-row');
    if (chk.checked) {
      state.selectedDiskBatches.add(fullPath);
      row?.classList.add('is-checked');
    } else {
      state.selectedDiskBatches.delete(fullPath);
      row?.classList.remove('is-checked');
    }
    updateCheckedBatchImportButton();
  });

  // Per-row 2-step inline delete (works reliably in both built-in WebView and external browsers — no blocked window.confirm!)
  $('batch-disk-list').addEventListener('click', (e) => {
    const delBtn = e.target.closest('[data-delete-batch-path]');
    if (!delBtn) return;
    e.preventDefault();
    e.stopPropagation();

    const targetPath = delBtn.dataset.deleteBatchPath;
    if (delBtn.dataset.confirmArmed === '1') {
      delBtn.disabled = true;
      deleteBatchJsonPaths([targetPath]);
      return;
    }

    // Disarm any other row's confirm button first
    document.querySelectorAll('#batch-disk-list .batch-del-btn.is-confirming').forEach((other) => {
      other.classList.remove('is-confirming');
      delete other.dataset.confirmArmed;
      other.innerHTML = `<i data-lucide="trash-2"></i>`;
    });

    delBtn.dataset.confirmArmed = '1';
    delBtn.classList.add('is-confirming');
    delBtn.textContent = '確認刪除';
    refreshIcons();

    setTimeout(() => {
      if (delBtn.isConnected && delBtn.dataset.confirmArmed === '1') {
        delBtn.classList.remove('is-confirming');
        delete delBtn.dataset.confirmArmed;
        delBtn.innerHTML = `<i data-lucide="trash-2"></i>`;
        refreshIcons();
      }
    }, 4000);
  });

  $('btn-import-checked-batches').addEventListener('click', () => {
    importSelectedDiskBatches();
  });

  $('btn-delete-checked-batches').addEventListener('click', () => {
    const paths = Array.from(state.selectedDiskBatches);
    if (paths.length === 0) return;
    const delBtn = $('btn-delete-checked-batches');
    const delLbl = $('btn-delete-checked-label');
    if (delBtn.dataset.confirmArmed === '1') {
      clearTimeout(batchDeleteConfirmTimer);
      resetDeleteCheckedConfirm();
      deleteBatchJsonPaths(paths);
      return;
    }
    delBtn.dataset.confirmArmed = '1';
    delBtn.classList.add('is-confirming');
    if (delLbl) delLbl.textContent = `確定刪除 ${paths.length} 份？`;
    clearTimeout(batchDeleteConfirmTimer);
    batchDeleteConfirmTimer = setTimeout(resetDeleteCheckedConfirm, 4000);
  });

  $('btn-pick-batch-json').addEventListener('click', () => {
    pickBatchJsonFilesViaNativeFinder();
  });

  $('batch-import-mode').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-import-mode]');
    if (!btn) return;
    state.batchImportMode = btn.dataset.importMode;
    document.querySelectorAll('#batch-import-mode button').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
    updateCheckedBatchImportButton();
  });

  // Fallback browser file input (non-macOS or offline)
  $('input-import-batch-json').addEventListener('click', (e) => {
    e.target.value = '';
  });

  $('input-import-batch-json').addEventListener('change', async (e) => {
    const selected = e.target.files;
    if (!selected || selected.length === 0) return;
    const ok = await importBatchJsonFiles(selected, state.batchImportMode);
    if (ok) $('batch-dialog').close();
  });

  // Allow dragging & dropping multiple .json files directly onto the Batch Import Card inside #batch-dialog!
  const batchImportCard = $('batch-import-card');
  if (batchImportCard) {
    let batchDragDepth = 0;
    batchImportCard.addEventListener('dragenter', (e) => {
      e.preventDefault();
      e.stopPropagation();
      batchDragDepth++;
      batchImportCard.classList.add('is-drag-over');
    });
    batchImportCard.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    });
    batchImportCard.addEventListener('dragleave', (e) => {
      e.preventDefault();
      e.stopPropagation();
      batchDragDepth = Math.max(0, batchDragDepth - 1);
      if (batchDragDepth === 0) batchImportCard.classList.remove('is-drag-over');
    });
    batchImportCard.addEventListener('drop', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      batchDragDepth = 0;
      batchImportCard.classList.remove('is-drag-over');
      const ok = await importBatchJsonFiles(e.dataTransfer?.files, state.batchImportMode);
      if (ok) $('batch-dialog').close();
    });
  }

  // Open Grab GPS dialog & refresh mounted external drives + local subfolder picker when local server is running
  const openGrabDialog = () => {
    $('grab-dialog').showModal();
    if (state.hasLocalServer) {
      loadMountedVolumes();
      loadFolderBrowser($('local-dir-input').value.trim() || state.workspaceDir);
    }
    refreshIcons();
  };
  $('btn-open-grab').addEventListener('click', openGrabDialog);
  $('btn-telemetry').addEventListener('click', openGrabDialog);

  // Smart Customizable Representative Photo Picker (Default 5: Random Distinctive + 1 Selfie)
  $('btn-smart-curate-rail').addEventListener('click', () => {
    applySmartTwoPhotoCurateAll(true);
  });

  $('chk-smart-two-photos').addEventListener('change', (e) => {
    state.smartTwoPhotoAuto = e.target.checked;
  });

  $('chk-smart-keep-selfie').addEventListener('change', (e) => {
    setSmartKeepSelfie(e.target.checked);
  });

  $('chk-drawer-keep-selfie').addEventListener('change', (e) => {
    setSmartKeepSelfie(e.target.checked);
  });

  $('btn-smart-count-dec').addEventListener('click', () => {
    setSmartPhotoTarget(state.smartPhotoTarget - 1);
  });

  $('btn-smart-count-inc').addEventListener('click', () => {
    setSmartPhotoTarget(state.smartPhotoTarget + 1);
  });

  $('btn-apply-smart-now').addEventListener('click', () => {
    applySmartTwoPhotoCurateAll(true);
    $('grab-dialog').close();
  });

  // External Hard Drives (/Volumes) quick chips
  $('volumes-list').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-enter-volume]');
    if (!chip) return;
    if (chip.dataset.volAccessible === '0') {
      showToast('此外接硬碟需系統存取權限，將開啟系統選檔視窗零上傳直讀');
      $('btn-pick-dir-browser').click();
      return;
    }
    loadFolderBrowser(chip.dataset.enterVolume);
  });

  // 1-Click Country Route Autoplay (Top bar button + menu + left rail + player footer)
  $('btn-play-country-route').addEventListener('click', (e) => {
    e.stopPropagation();
    const menu = $('country-play-menu');
    if (state.activeRegion !== 'ALL' && !state.playback.active) {
      startCountryPlayback(state.activeRegion);
      return;
    }
    menu.hidden = !menu.hidden;
    refreshIcons();
  });

  $('country-play-options').addEventListener('click', (e) => {
    const opt = e.target.closest('[data-play-country]');
    if (!opt) return;
    startCountryPlayback(opt.dataset.playCountry);
  });

  document.addEventListener('click', (e) => {
    const menu = $('country-play-menu');
    if (!menu.hidden && !e.target.closest('.country-play-wrap')) {
      menu.hidden = true;
    }
  });

  // Journey Player Controls
  $('btn-close-journey').addEventListener('click', () => stopCountryPlayback(true));
  $('btn-journey-tuck')?.addEventListener('click', () => setJourneyDockTucked(true));
  $('btn-journey-dock-peek')?.addEventListener('click', () => {
    setJourneyDockTucked(false);
    refreshIcons();
  });
  $('btn-journey-toggle').addEventListener('click', () => togglePlaybackPause());
  $('btn-journey-prev').addEventListener('click', () => {
    if (state.playback.index > 0) goToPlaybackStep(state.playback.index - 1, false);
  });
  $('btn-journey-next').addEventListener('click', () => {
    if (state.playback.index < state.playback.stops.length - 1) {
      goToPlaybackStep(state.playback.index + 1, true);
    }
  });
  $('btn-journey-replay').addEventListener('click', () => {
    if (state.playback.active) {
      state.playback.paused = false;
      goToPlaybackStep(0, false);
    }
  });

  $('journey-stops-strip').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-journey-jump]');
    if (!chip) return;
    goToPlaybackStep(Number(chip.dataset.journeyJump), false);
  });

  // Synced Custom Lightbox Seconds-Per-Photo Controls (Route Lightbox + Cinema Lightbox + Bottom Dock)
  const wireDwellControl = (decId, incId, inputId) => {
    $(decId)?.addEventListener('click', (e) => {
      e.stopPropagation();
      const curSec = state.playback.dwellMs / 1000;
      const step = curSec <= 1 ? 0.2 : 0.5;
      setPlaybackDwellSeconds(curSec - step);
    });
    $(incId)?.addEventListener('click', (e) => {
      e.stopPropagation();
      const curSec = state.playback.dwellMs / 1000;
      const step = curSec < 1 ? 0.2 : 0.5;
      setPlaybackDwellSeconds(curSec + step);
    });
    $(inputId)?.addEventListener('change', (e) => {
      setPlaybackDwellSeconds(e.target.value);
      e.target.value = formatDwellSeconds(state.playback.dwellMs);
    });
    $(inputId)?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        setPlaybackDwellSeconds(e.target.value);
        e.target.value = formatDwellSeconds(state.playback.dwellMs);
        e.target.blur();
      }
    });
  };
  wireDwellControl('btn-jlb-dwell-dec', 'btn-jlb-dwell-inc', 'input-jlb-dwell-sec');
  wireDwellControl('btn-lb-dwell-dec', 'btn-lb-dwell-inc', 'input-lb-dwell-sec');
  wireDwellControl('btn-dock-dwell-dec', 'btn-dock-dwell-inc', 'input-dock-dwell-sec');

  $('btn-lb-autoplay')?.addEventListener('click', () => {
    if (state.lightbox.mediaIds.length <= 1) return;
    if (state.lightbox.autoplay) {
      stopCinemaLightboxAutoplay();
    } else {
      state.lightbox.autoplay = true;
      updateCinemaAutoplayButton();
      scheduleCinemaLightboxAutoplay();
    }
  });

  $('journey-country-pills').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-play-country]');
    if (!btn) return;
    startCountryPlayback(btn.dataset.playCountry);
  });

  // Full-Screen Route Lightbox Controls
  $('btn-jlb-toggle').addEventListener('click', () => togglePlaybackPause());
  $('btn-jlb-next-stop').addEventListener('click', () => {
    if (state.playback.index < state.playback.stops.length - 1) {
      state.playback.paused = false;
      goToPlaybackStep(state.playback.index + 1, true, 0);
    }
  });
  $('btn-jlb-close').addEventListener('click', () => stopCountryPlayback(true));

  $('jlb-filmstrip').addEventListener('click', (e) => {
    const thumb = e.target.closest('[data-jlb-photo]');
    if (!thumb || !state.playback.active) return;
    state.playback.photoIndex = Number(thumb.dataset.jlbPhoto);
    state.playback.elapsedBeforePause = 0;
    state.playback.completed = false;
    $('jlb-progress-bar').style.width = '0%';
    renderJourneyLightbox();
    if (!state.playback.paused) schedulePlaybackProgress();
  });

  $('journey-lightbox').addEventListener('cancel', (e) => {
    e.preventDefault();
    stopCountryPlayback(true);
  });

  $('journey-lightbox').addEventListener('click', (e) => {
    if (e.target === $('journey-lightbox') || e.target.classList.contains('jlb-stage') || e.target.classList.contains('jlb-viewport')) {
      stopCountryPlayback(true);
    }
  });

  // Add custom spot mode
  $('btn-add-spot-mode').addEventListener('click', () => {
    setAddSpotMode(!state.addSpotMode);
  });

  $('btn-cancel-add-spot').addEventListener('click', () => {
    setAddSpotMode(false);
  });

  // Region quick-jump bar
  $('region-bar').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-region]');
    if (!btn) return;
    fitBoundsForRegion(btn.dataset.region);
  });

  // Filter chips in left rail
  document.querySelectorAll('.rail-filter-row .chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.filterMode = btn.dataset.filter;
      document.querySelectorAll('.rail-filter-row .chip').forEach((b) => {
        const isAct = b === btn;
        b.classList.toggle('active', isAct);
        b.setAttribute('aria-selected', String(isAct));
      });
      renderAll();
    });
  });

  // Instant Spot / Country Search in Left Rail
  let searchDebounceTimer = null;
  const searchInput = $('spot-search-input');
  const clearSearchBtn = $('btn-clear-spot-search');
  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      state.spotSearchQuery = e.target.value;
      if (clearSearchBtn) clearSearchBtn.hidden = !state.spotSearchQuery;
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = setTimeout(() => {
        renderMapMarkersAndRoutes();
        renderSpotRail();
        refreshIcons();
      }, 90);
    });
  }
  if (clearSearchBtn) {
    clearSearchBtn.addEventListener('click', () => {
      state.spotSearchQuery = '';
      if (searchInput) {
        searchInput.value = '';
        searchInput.focus();
      }
      clearSearchBtn.hidden = true;
      renderMapMarkersAndRoutes();
      renderSpotRail();
      refreshIcons();
    });
  }

  // Cluster radius control
  $('cluster-segmented').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-radius]');
    if (!btn) return;
    state.clusterRadiusKm = parseFloat(btn.dataset.radius);
    document.querySelectorAll('#cluster-segmented button').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
    rebuildSpotsFromMedia(true);
    showToast(`景點合併距離已調整為 ${btn.textContent}`);
  });

  // Spot list row click, keyboard activation, bulk region-group move, & drag-to-merge spot/country!
  const spotListEl = $('spot-list');
  spotListEl.addEventListener('click', (e) => {
    if (e.target.closest('[data-load-demo-spots]')) {
      loadBuiltInDemoFootprints({ silent: false });
      return;
    }
    if (e.target.closest('[data-move-region-group]')) return;
    const removeCountryBtn = e.target.closest('[data-remove-country]');
    if (removeCountryBtn) {
      e.stopPropagation();
      const targetRegion = removeCountryBtn.dataset.removeCountry;
      if (removeCountryBtn.dataset.confirmArmed === '1') {
        removeRegionGroup(targetRegion);
        return;
      }
      spotListEl.querySelectorAll('.rail-remove-country-btn.is-confirming').forEach((other) => {
        other.classList.remove('is-confirming');
        delete other.dataset.confirmArmed;
        other.innerHTML = `<i data-lucide="trash-2"></i>`;
      });
      removeCountryBtn.dataset.confirmArmed = '1';
      removeCountryBtn.classList.add('is-confirming');
      removeCountryBtn.textContent = '確認移除';
      refreshIcons();
      setTimeout(() => {
        if (removeCountryBtn.isConnected && removeCountryBtn.dataset.confirmArmed === '1') {
          removeCountryBtn.classList.remove('is-confirming');
          delete removeCountryBtn.dataset.confirmArmed;
          removeCountryBtn.innerHTML = `<i data-lucide="trash-2"></i>`;
          refreshIcons();
        }
      }, 4000);
      return;
    }
    const removeSpotBtn = e.target.closest('[data-remove-spot]');
    if (removeSpotBtn) {
      e.stopPropagation();
      const targetSpotId = removeSpotBtn.dataset.removeSpot;
      if (removeSpotBtn.dataset.confirmArmed === '1') {
        removeSpotById(targetSpotId);
        return;
      }
      spotListEl.querySelectorAll('.spot-row-remove-btn.is-confirming, .rail-remove-country-btn.is-confirming').forEach((other) => {
        other.classList.remove('is-confirming');
        delete other.dataset.confirmArmed;
        other.innerHTML = `<i data-lucide="trash-2"></i>`;
      });
      removeSpotBtn.dataset.confirmArmed = '1';
      removeSpotBtn.classList.add('is-confirming');
      removeSpotBtn.textContent = '確認';
      refreshIcons();
      setTimeout(() => {
        if (removeSpotBtn.isConnected && removeSpotBtn.dataset.confirmArmed === '1') {
          removeSpotBtn.classList.remove('is-confirming');
          delete removeSpotBtn.dataset.confirmArmed;
          removeSpotBtn.innerHTML = `<i data-lucide="trash-2"></i>`;
          refreshIcons();
        }
      }, 4000);
      return;
    }
    const playBtn = e.target.closest('[data-play-country]');
    if (playBtn) {
      e.stopPropagation();
      startCountryPlayback(playBtn.dataset.playCountry);
      return;
    }
    const row = e.target.closest('[data-select-spot]');
    if (!row) return;
    if (window.innerWidth <= 720) {
      const rail = $('spot-rail');
      if (rail && !rail.classList.contains('collapsed')) {
        rail.classList.add('collapsed');
        $('btn-toggle-rail')?.setAttribute('aria-expanded', 'false');
      }
    }
    selectSpot(row.dataset.selectSpot, true);
  });

  spotListEl.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const row = e.target.closest('.spot-row[data-select-spot]');
    if (!row) return;
    e.preventDefault();
    selectSpot(row.dataset.selectSpot, true);
  });

  spotListEl.addEventListener('change', (e) => {
    const sel = e.target.closest('[data-move-region-group]');
    if (!sel) return;
    const fromRegion = sel.dataset.moveRegionGroup;
    const toRegion = sel.value;
    if (toRegion) {
      reassignRegionGroup(fromRegion, toRegion);
    }
  });

  let draggingSpotId = null;
  const clearSpotDragTargets = () => {
    spotListEl.querySelectorAll('.is-drop-target').forEach((el) => el.classList.remove('is-drop-target'));
    spotListEl.querySelectorAll('.is-merge-target').forEach((el) => el.classList.remove('is-merge-target'));
  };

  spotListEl.addEventListener('dragstart', (e) => {
    const row = e.target.closest('.spot-row[data-select-spot]');
    if (!row) return;
    draggingSpotId = row.dataset.selectSpot;
    row.classList.add('is-dragging');
    if (e.dataTransfer) {
      e.dataTransfer.setData('application/x-footprint-spot-id', draggingSpotId);
      e.dataTransfer.setData('text/plain', draggingSpotId);
      e.dataTransfer.effectAllowed = 'move';
    }
  });

  spotListEl.addEventListener('dragend', () => {
    draggingSpotId = null;
    spotListEl.querySelectorAll('.is-dragging').forEach((el) => el.classList.remove('is-dragging'));
    clearSpotDragTargets();
  });

  spotListEl.addEventListener('dragover', (e) => {
    if (!draggingSpotId) return;
    const heading = e.target.closest('.rail-group-heading[data-drop-region]');
    const targetRow = e.target.closest('.spot-row[data-select-spot]');
    if (!heading && !targetRow) return;

    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';

    clearSpotDragTargets();
    if (heading) {
      const draggedSpot = state.spots.find((s) => s.id === draggingSpotId);
      if (draggedSpot && draggedSpot.region !== heading.dataset.dropRegion) {
        heading.classList.add('is-drop-target');
      }
    } else if (targetRow && targetRow.dataset.selectSpot !== draggingSpotId) {
      targetRow.classList.add('is-merge-target');
    }
  });

  spotListEl.addEventListener('dragleave', (e) => {
    if (!draggingSpotId) return;
    if (!spotListEl.contains(e.relatedTarget)) {
      clearSpotDragTargets();
    }
  });

  spotListEl.addEventListener('drop', (e) => {
    const srcId = draggingSpotId || e.dataTransfer?.getData('application/x-footprint-spot-id');
    if (!srcId) return;
    e.preventDefault();
    e.stopPropagation();

    const heading = e.target.closest('.rail-group-heading[data-drop-region]');
    const targetRow = e.target.closest('.spot-row[data-select-spot]');
    clearSpotDragTargets();
    draggingSpotId = null;

    if (heading) {
      assignSpotRegion(srcId, heading.dataset.dropRegion);
    } else if (targetRow && targetRow.dataset.selectSpot !== srcId) {
      mergeSpotIntoTargetSpot(srcId, targetRow.dataset.selectSpot);
    }
  });

  // Right Spot Drawer: Country / Region Selector + Custom Country Input
  $('drawer-region-select')?.addEventListener('change', (e) => {
    const spot = state.spots.find((s) => s.id === state.selectedSpotId);
    if (!spot) return;
    const val = e.target.value;
    if (val === '__custom__') {
      const row = $('drawer-region-custom-row');
      const input = $('drawer-region-custom-input');
      if (row) row.hidden = false;
      if (input) {
        input.value = FALLBACK_REGIONS.has(spot.region) ? '' : spot.region;
        input.focus();
        input.select();
      }
      return;
    }
    if (val) {
      assignSpotRegion(spot.id, val);
    }
  });

  const applyCustomRegion = () => {
    const spot = state.spots.find((s) => s.id === state.selectedSpotId);
    const input = $('drawer-region-custom-input');
    const row = $('drawer-region-custom-row');
    if (!spot || !input) return;
    const customVal = input.value.trim();
    if (!customVal) {
      showToast('請輸入國家或地區名稱');
      input.focus();
      return;
    }
    if (row) row.hidden = true;
    assignSpotRegion(spot.id, customVal);
  };

  $('btn-apply-custom-region')?.addEventListener('click', applyCustomRegion);
  $('btn-cancel-custom-region')?.addEventListener('click', () => {
    const row = $('drawer-region-custom-row');
    if (row) row.hidden = true;
    renderSpotDrawer();
  });
  $('drawer-region-custom-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      applyCustomRegion();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      const row = $('drawer-region-custom-row');
      if (row) row.hidden = true;
      renderSpotDrawer();
    }
  });

  // Unlocated tray intentionally removed — no listener needed

  // Drawer interactions
  $('btn-close-drawer').addEventListener('click', () => {
    state.selectedSpotId = null;
    renderMapMarkersAndRoutes();
    renderSpotRail();
    renderSpotDrawer();
  });

  let spotNameRenderTimer = null;
  $('drawer-spot-name').addEventListener('input', (e) => {
    const spot = state.spots.find((s) => s.id === state.selectedSpotId);
    if (!spot) return;
    const val = e.target.value.trim();
    if (val) {
      spot.name = val;
      spot.customName = true;
      persistOverrides();
      // Patch visible titles in place immediately for zero-flicker 60fps typing
      const safeId = CSS.escape ? CSS.escape(spot.id) : spot.id.replace(/"/g, '\\"');
      document
        .querySelectorAll(`[data-select-spot="${safeId}"] .spot-row-name, [data-spot-id="${safeId}"] .collage-spot-title, [data-spot-id="${safeId}"] .compact-label`)
        .forEach((el) => {
          el.textContent = val;
        });
      clearTimeout(spotNameRenderTimer);
      spotNameRenderTimer = setTimeout(() => {
        renderMapMarkersAndRoutes();
        renderSpotRail();
        refreshIcons();
      }, 180);
    }
  });

  $('drawer-spot-note').addEventListener('input', (e) => {
    const spot = state.spots.find((s) => s.id === state.selectedSpotId);
    if (!spot) return;
    spot.note = e.target.value;
    persistOverrides();
  });

  $('btn-slot-dec').addEventListener('click', () => {
    const spot = state.spots.find((s) => s.id === state.selectedSpotId);
    if (spot) updateSelectedSpotSlotLimit(spot.slotLimit - 1);
  });

  $('btn-slot-inc').addEventListener('click', () => {
    const spot = state.spots.find((s) => s.id === state.selectedSpotId);
    if (spot) updateSelectedSpotSlotLimit(spot.slotLimit + 1);
  });

  $('btn-drawer-reroll-spot').addEventListener('click', () => {
    rerollAllPhotosInSelectedSpot();
  });

  $('btn-drawer-relink-orig')?.addEventListener('click', () => {
    const spot = state.spots.find((s) => s.id === state.selectedSpotId);
    if (spot) promptRelinkOriginalFolder(spot, { forcePicker: false });
  });

  $('btn-drawer-relink-pick')?.addEventListener('click', () => {
    const spot = state.spots.find((s) => s.id === state.selectedSpotId);
    if (spot) promptRelinkOriginalFolder(spot, { forcePicker: true });
  });

  $('btn-drawer-relink-manual-apply')?.addEventListener('click', async () => {
    const input = $('drawer-relink-path-input');
    const dir = input?.value.trim() || '';
    if (!dir) {
      showToast('請輸入原照片資料夾路徑');
      return;
    }
    if ($('drawer-relink-manual-row')) $('drawer-relink-manual-row').hidden = true;
    try {
      await relinkSpotsFromDirectories([dir], { silentIfZero: false, unexcludeMatched: true });
    } catch (err) {
      showToast(`連接原資料夾失敗：${err.message}`);
    }
  });

  $('btn-drawer-relink-manual-cancel')?.addEventListener('click', () => {
    if ($('drawer-relink-manual-row')) $('drawer-relink-manual-row').hidden = true;
  });

  $('drawer-relink-path-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      $('btn-drawer-relink-manual-apply')?.click();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      if ($('drawer-relink-manual-row')) $('drawer-relink-manual-row').hidden = true;
    }
  });

  // Drawer slot grid actions (reroll single photo, open lightbox, reorder, unlink, fill empty slot)
  $('drawer-slot-grid').addEventListener('click', (e) => {
    const reroll = e.target.closest('[data-reroll-media]');
    if (reroll) {
      e.stopPropagation();
      rerollSingleSlotInSelectedSpot(reroll.dataset.rerollMedia);
      return;
    }
    const moveLeft = e.target.closest('[data-move-left]');
    if (moveLeft) {
      moveMediaInSelectedSpot(moveLeft.dataset.moveLeft, -1);
      return;
    }
    const moveRight = e.target.closest('[data-move-right]');
    if (moveRight) {
      moveMediaInSelectedSpot(moveRight.dataset.moveRight, 1);
      return;
    }
    const unlink = e.target.closest('[data-unlink-media]');
    if (unlink) {
      unlinkMediaFromSelectedSpot(unlink.dataset.unlinkMedia);
      return;
    }
    const openLb = e.target.closest('[data-open-lightbox]');
    if (openLb) {
      openLightbox(state.selectedSpotId, openLb.dataset.openLightbox);
      return;
    }
    const fillEmpty = e.target.closest('[data-fill-slot]');
    if (fillEmpty) {
      openAssignDialog();
    }
  });

  // Overflow media promote
  $('drawer-overflow-list').addEventListener('click', (e) => {
    const tile = e.target.closest('[data-promote-media]');
    if (!tile) return;
    promoteOverflowMedia(tile.dataset.promoteMedia);
  });

  // Drawer footer buttons (native <label> for zero-block file picking)
  $('input-files-drawer').addEventListener('click', (e) => {
    e.target.value = '';
  });
  $('input-files-drawer').addEventListener('change', async (e) => {
    await ingestBrowserFiles(e.target.files, true);
  });

  $('btn-drawer-play').addEventListener('click', () => {
    if (state.selectedSpotId) openLightbox(state.selectedSpotId);
  });

  $('btn-drawer-delete-spot').addEventListener('click', () => {
    deleteSelectedCustomSpot();
  });

  // Bottom-left map controls
  document.querySelectorAll('.map-style-bar .style-btn').forEach((btn) => {
    btn.addEventListener('click', () => setBasemap(btn.dataset.basemap));
  });

  $('btn-toggle-pin-style').addEventListener('click', () => {
    state.pinStyle = state.pinStyle === 'collage' ? 'compact' : 'collage';
    const isCollage = state.pinStyle === 'collage';
    const btn = $('btn-toggle-pin-style');
    btn.classList.toggle('active', isCollage);
    btn.innerHTML = `<i data-lucide="${isCollage ? 'layout-grid' : 'map-pin'}"></i><span id="pin-style-label"><span class="label-full">${isCollage ? '拼貼足跡' : '精簡標記'}</span><span class="label-short">${isCollage ? '拼貼' : '標記'}</span></span>`;
    renderMapMarkersAndRoutes();
    refreshIcons();
  });

  $('btn-toggle-routes').addEventListener('click', () => {
    state.showRoutes = !state.showRoutes;
    const btn = $('btn-toggle-routes');
    btn.classList.toggle('active', state.showRoutes);
    btn.setAttribute('aria-pressed', String(state.showRoutes));
    btn.innerHTML = `<i data-lucide="${state.showRoutes ? 'check-square' : 'square'}"></i><span>足跡路線</span>`;
    renderMapMarkersAndRoutes();
    refreshIcons();
  });

  $('btn-fit-all').addEventListener('click', () => {
    fitBoundsForRegion(state.activeRegion);
  });

  // Grab Dialog actions — folder picker also resolves exact local disk path when available
  $('btn-pick-dir-browser').addEventListener('click', async () => {
    if (typeof window.showDirectoryPicker === 'function') {
      try {
        const handle = await window.showDirectoryPicker({ mode: 'read' });

        if (state.hasLocalServer) {
          // First collect a few immediate child names to resolve exact disk path when mounted locally
          const sampleChildren = [];
          for await (const [name] of handle.entries()) {
            if (!name.startsWith('.')) {
              sampleChildren.push(name);
              if (sampleChildren.length >= 8) break;
            }
          }

          try {
            const res = await fetch('/api/resolve-folder', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                folderName: handle.name,
                sampleChildren,
                hintDir: $('local-dir-input').value.trim() || state.folderBrowser.currentDir,
              }),
            });
            const resolved = await res.json();
            if (res.ok && resolved.resolvedPath) {
              $('local-dir-input').value = resolved.resolvedPath;
              $('local-subdir-input').value = '';
              loadFolderBrowser(resolved.resolvedPath);
              const replace = state.folderBrowser.scanMode === 'replace';
              const data = await scanLocalServerDirectory(resolved.resolvedPath, true, {
                recursive: true,
                replace,
              });
              $('grab-dialog').close();
              showToast(
                `已切換並掃描「${handle.name}」：${data.stats.totalFiles} 個來源（${data.stats.gpsFoundCount} 個含 GPS，${data.stats.elapsedMs} ms，0 B 上傳）`,
                4500
              );
              return;
            }
          } catch {
            // fall back seamlessly to pure browser zero-upload scan
          }
        }

        setGrabScanProgress({
          active: true,
          text: `正在列舉「${handle.name}」內的檔案清單...`,
          indeterminate: true,
          sub: '0 B 上傳・準備讀取 GPS 標頭',
        });
        refreshIcons();
        const files = await collectFilesFromDirectoryHandle(handle);
        await ingestBrowserFiles(files, false);
        $('grab-dialog').close();
      } catch (err) {
        setGrabScanProgress({ active: false });
        if (err?.name !== 'AbortError') showToast(`資料夾讀取失敗：${err.message}`);
      }
    } else {
      $('input-folder-fallback').value = '';
      $('input-folder-fallback').click();
    }
  });

  $('btn-pick-files-browser').addEventListener('click', () => {
    $('input-files-global').value = '';
    $('input-files-global').click();
  });

  $('input-files-global').addEventListener('change', async (e) => {
    await ingestBrowserFiles(e.target.files, false);
    $('grab-dialog').close();
  });

  $('input-folder-fallback').addEventListener('change', async (e) => {
    await ingestBrowserFiles(e.target.files, false);
    $('grab-dialog').close();
  });

  $('input-files-spot').addEventListener('change', async (e) => {
    const assignDlg = $('assign-dialog');
    if (assignDlg.open) assignDlg.close();
    await ingestBrowserFiles(e.target.files, true);
  });

  // Targeted Subfolder Browser Events
  $('btn-browse-dir').addEventListener('click', () => {
    loadFolderBrowser($('local-dir-input').value.trim());
  });

  $('btn-folder-refresh').addEventListener('click', () => {
    loadMountedVolumes();
    loadFolderBrowser($('local-dir-input').value.trim());
  });

  $('btn-folder-up').addEventListener('click', () => {
    if (state.folderBrowser.parentDir) {
      loadFolderBrowser(state.folderBrowser.parentDir);
    }
  });

  $('btn-folder-home').addEventListener('click', () => {
    loadFolderBrowser(state.workspaceDir);
  });

  $('local-dir-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      loadFolderBrowser($('local-dir-input').value.trim());
    }
  });

  $('subfolder-list').addEventListener('change', (e) => {
    const chk = e.target.closest('[data-sf-check]');
    if (!chk) return;
    const rel = chk.dataset.sfCheck;
    const row = chk.closest('.subfolder-row');
    if (chk.checked) {
      state.folderBrowser.selectedSubdirs.add(rel);
      row?.classList.add('is-checked');
    } else {
      state.folderBrowser.selectedSubdirs.delete(rel);
      row?.classList.remove('is-checked');
    }
    updateScanButtonLabel();
  });

  $('subfolder-list').addEventListener('click', (e) => {
    const enterBtn = e.target.closest('[data-sf-enter]');
    if (!enterBtn) return;
    loadFolderBrowser(enterBtn.dataset.sfEnter);
  });

  $('local-subdir-input').addEventListener('input', () => {
    updateScanButtonLabel();
  });

  $('chk-scan-recursive').addEventListener('change', (e) => {
    state.folderBrowser.recursive = e.target.checked;
  });

  $('scan-mode-segmented').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-mode]');
    if (!btn) return;
    state.folderBrowser.scanMode = btn.dataset.mode;
    document.querySelectorAll('#scan-mode-segmented button').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
  });

  $('btn-scan-local-dir').addEventListener('click', async () => {
    const dir = $('local-dir-input').value.trim();
    const manualSubs = $('local-subdir-input')
      .value.split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const subdirs = Array.from(new Set([...state.folderBrowser.selectedSubdirs, ...manualSubs]));
    const replace = state.folderBrowser.scanMode === 'replace';
    const recursive = state.folderBrowser.recursive;

    try {
      const data = await scanLocalServerDirectory(dir, true, { subdirs, recursive, replace });
      $('grab-dialog').close();
      const targetDesc = subdirs.length > 0 ? `子資料夾（${subdirs.join('、')}）` : '指定目錄';
      const smartNote =
        state.smartTwoPhotoAuto && (data.items.length > 20 || state.spots.some((s) => s.slotLimit === state.smartPhotoTarget && state.smartTwoPhotoActive))
          ? `，並已每景點隨機精選最多 ${state.smartPhotoTarget} 張（特色 + 1 自拍）`
          : '';
      showToast(
        `${targetDesc}掃描完成：${data.stats.totalFiles} 個來源（${data.stats.gpsFoundCount} 個含 GPS，耗時 ${data.stats.elapsedMs} ms，0 B 上傳${smartNote}）`,
        4500
      );
    } catch (err) {
      showToast(err.message);
    }
  });

  $('btn-rescan-workspace').addEventListener('click', async () => {
    try {
      $('local-subdir-input').value = '';
      const data = await scanLocalServerDirectory('', true, { replace: true });
      $('grab-dialog').close();
      showToast(`已還原掃描預設專案目錄：${data.stats.totalFiles} 個來源・${data.stats.elapsedMs} ms`);
    } catch (err) {
      showToast(err.message);
    }
  });

  $('btn-reset-layout').addEventListener('click', async () => {
    localStorage.removeItem(STORAGE_KEY);
    state.excludedMediaIds.clear();
    state.savedOverrides = { spotsById: {}, customSpots: [], excludedMediaIds: [] };
    state.spots = [];
    if (state.hasLocalServer) {
      await fetch('/api/state', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ spotsById: {}, customSpots: [], excludedMediaIds: [] }),
      }).catch(() => {});
    }
    try {
      await scanLocalServerDirectory('', true, { replace: true });
    } catch {
      rebuildSpotsFromMedia(false);
    }
    $('grab-dialog').close();
    showToast('已重設所有景點格數、名稱與已排除的照片清單');
  });

  // Assign dialog actions
  $('btn-assign-pick-local').addEventListener('click', () => {
    $('input-files-spot').value = '';
    $('input-files-spot').click();
  });

  $('assign-pool-grid').addEventListener('click', (e) => {
    const item = e.target.closest('[data-pick-pool-media]');
    if (!item) return;
    $('assign-dialog').close();
    assignMediaIdToSelectedSpot(item.dataset.pickPoolMedia);
  });

  // Dialog close buttons & light-dismiss backdrop fallback
  document.querySelectorAll('[data-close-dialog]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetId = btn.dataset.closeDialog;
      if (targetId === 'lightbox-dialog') closeLightbox();
      else $(targetId)?.close();
    });
  });

  document.querySelectorAll('dialog').forEach((dlg) => {
    dlg.addEventListener('click', (e) => {
      if (e.target === dlg) {
        if (dlg.id === 'lightbox-dialog') closeLightbox();
        else dlg.close();
      }
    });
  });

  $('lightbox-dialog').addEventListener('close', () => {
    stopCinemaLightboxAutoplay();
  });

  // Lightbox nav & keyboard shortcuts
  $('lb-prev').addEventListener('click', () => stepLightbox(-1));
  $('lb-next').addEventListener('click', () => stepLightbox(1));

  document.addEventListener('keydown', (e) => {
    const tag = e.target?.tagName;
    const isTyping = tag === 'INPUT' || tag === 'TEXTAREA' || e.target?.isContentEditable;

    if ($('lightbox-dialog').open) {
      if (e.key === 'Escape') closeLightbox();
      else if (!isTyping && e.key === 'ArrowLeft') stepLightbox(-1);
      else if (!isTyping && e.key === 'ArrowRight') stepLightbox(1);
      else if (!isTyping && e.key === ' ') {
        const video = $('lightbox-dialog').querySelector('video');
        if (video) {
          e.preventDefault();
          if (video.paused) video.play().catch(() => {});
          else video.pause();
        }
      }
      return;
    }

    if (state.playback.active && !isTyping) {
      if (e.key === ' ') {
        e.preventDefault();
        togglePlaybackPause();
        return;
      }
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        const pb = state.playback;
        const curStop = pb.stops[pb.index];
        if (pb.phase === 'lightbox' && curStop && pb.photoIndex < curStop.photos.length - 1) {
          pb.photoIndex++;
          pb.elapsedBeforePause = 0;
          $('jlb-progress-bar').style.width = '0%';
          renderJourneyPlayer();
          if (!pb.paused) schedulePlaybackProgress();
        } else if (pb.index < pb.stops.length - 1) {
          goToPlaybackStep(pb.index + 1, true, 0);
        }
        return;
      }
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        const pb = state.playback;
        if (pb.phase === 'lightbox' && pb.photoIndex > 0) {
          pb.photoIndex--;
          pb.elapsedBeforePause = 0;
          $('jlb-progress-bar').style.width = '0%';
          renderJourneyPlayer();
          if (!pb.paused) schedulePlaybackProgress();
        } else if (pb.index > 0) {
          goToPlaybackStep(pb.index - 1, false, 0);
        }
        return;
      }
      if (e.key === 'Escape') {
        stopCountryPlayback(true);
        return;
      }
    }

    if (e.key === 'Escape' && state.addSpotMode) {
      setAddSpotMode(false);
    }
  });

  // Drag-to-switch-path helpers (Finder folder drop, text/URI path drop, or internal UI drag)
  function cleanDroppedPathText(raw) {
    if (!raw) return '';
    const firstLine = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('#'));
    if (!firstLine) return '';
    let p = firstLine.replace(/^['"]|['"]$/g, '');
    if (p.startsWith('file://')) {
      try {
        p = decodeURIComponent(new URL(p).pathname);
      } catch {
        p = decodeURIComponent(p.replace(/^file:\/\//, ''));
      }
    }
    // Unescape macOS Terminal backslash-escaped spaces & symbols (e.g. /Volumes/My\ Drive)
    p = p.replace(/\\([ ()&'"])/g, '$1');
    return p.startsWith('/') ? p : '';
  }

  function readDirectoryEntrySampleNames(dirEntry, limit = 8) {
    return new Promise((resolve) => {
      try {
        const reader = dirEntry.createReader();
        reader.readEntries(
          (entries) => resolve(entries.slice(0, limit).map((en) => en.name)),
          () => resolve([])
        );
      } catch {
        resolve([]);
      }
    });
  }

  function collectFilesFromWebkitEntry(entry, out = [], depth = 0) {
    return new Promise((resolve) => {
      if (!entry || depth > 5) {
        resolve(out);
        return;
      }
      if (entry.isFile) {
        entry.file(
          (file) => {
            out.push(file);
            resolve(out);
          },
          () => resolve(out)
        );
      } else if (entry.isDirectory) {
        const reader = entry.createReader();
        const readAll = () => {
          reader.readEntries(
            async (batch) => {
              if (!batch || batch.length === 0) {
                resolve(out);
                return;
              }
              for (const child of batch) {
                if (child.name.startsWith('.')) continue;
                await collectFilesFromWebkitEntry(child, out, depth + 1);
              }
              readAll();
            },
            () => resolve(out)
          );
        };
        readAll();
      } else {
        resolve(out);
      }
    });
  }

  async function applyResolvedPathToTarget(resolvedPath, droppedOnSubdirInput = false) {
    const baseDir = ($('local-dir-input').value.trim() || state.folderBrowser.currentDir || '').replace(/\/+$/, '');
    if (droppedOnSubdirInput && baseDir && resolvedPath.startsWith(`${baseDir}/`)) {
      const rel = resolvedPath.slice(baseDir.length + 1);
      const curVal = $('local-subdir-input').value.trim();
      const parts = curVal ? curVal.split(',').map((s) => s.trim()).filter(Boolean) : [];
      if (!parts.includes(rel)) parts.push(rel);
      $('local-subdir-input').value = parts.join(', ');
      updateScanButtonLabel();
      showToast(`已指定子資料夾：${rel}`);
      return;
    }
    $('local-dir-input').value = resolvedPath;
    $('local-subdir-input').value = '';
    await loadFolderBrowser(resolvedPath);
    showToast(`已切換來源路徑：${resolvedPath}`);
  }

  async function handleFolderDropOnPathBox(e, droppedOnSubdirInput = false) {
    e.preventDefault();
    e.stopPropagation();

    const dt = e.dataTransfer;
    if (!dt) return;

    // 1. Internal UI drag (from subfolder list or external drive chip)
    const internalPath = dt.getData('application/x-footprint-path');
    if (internalPath) {
      await applyResolvedPathToTarget(internalPath, droppedOnSubdirInput);
      return;
    }

    // 2. Text / URI path drop (from Terminal, VS Code, Finder proxy URI)
    const rawText = dt.getData('text/uri-list') || dt.getData('text/plain');
    const textPath = cleanDroppedPathText(rawText);
    if (textPath) {
      await applyResolvedPathToTarget(textPath, droppedOnSubdirInput);
      return;
    }

    // 3. macOS Finder folder drop via DataTransferItem.webkitGetAsEntry()
    const items = Array.from(dt.items || []);
    let droppedDirEntry = null;
    for (const item of items) {
      if (typeof item.webkitGetAsEntry === 'function') {
        const entry = item.webkitGetAsEntry();
        if (entry && entry.isDirectory) {
          droppedDirEntry = entry;
          break;
        }
      }
    }

    if (droppedDirEntry) {
      $('subfolder-summary').textContent = `正在比對「${droppedDirEntry.name}」的實際本機路徑...`;
      const sampleChildren = await readDirectoryEntrySampleNames(droppedDirEntry, 8);
      try {
        const res = await fetch('/api/resolve-folder', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            folderName: droppedDirEntry.name,
            sampleChildren,
            hintDir: $('local-dir-input').value.trim() || state.folderBrowser.currentDir,
          }),
        });
        const data = await res.json();
        if (res.ok && data.resolvedPath) {
          await applyResolvedPathToTarget(data.resolvedPath, droppedOnSubdirInput);
          return;
        }
      } catch {
        // fall through to direct browser zero-upload scan of dropped folder
      }

      // Fallback if folder is outside searchable roots: immediately scan dropped folder zero-upload
      setGrabScanProgress({
        active: true,
        text: `正在直接讀取「${droppedDirEntry.name}」內的檔案...`,
        indeterminate: true,
        sub: '無法自動比對磁碟絕對路徑，已切換為瀏覽器零上傳直讀',
      });
      refreshIcons();
      const files = await collectFilesFromWebkitEntry(droppedDirEntry);
      await ingestBrowserFiles(files, false);
      $('grab-dialog').close();
      return;
    }

    // 4. Dropped individual files onto path box -> ingest directly
    if (dt.files && dt.files.length > 0) {
      await ingestBrowserFiles(dt.files, false);
      $('grab-dialog').close();
    }
  }

  // Enable dragging internal volume chips & subfolder rows onto path bar
  $('local-path-dropzone').addEventListener('dragstart', (e) => {
    const el = e.target.closest('[data-drag-path]');
    if (!el) return;
    const p = el.dataset.dragPath;
    e.dataTransfer.setData('application/x-footprint-path', p);
    e.dataTransfer.setData('text/plain', p);
    e.dataTransfer.effectAllowed = 'copyMove';
  });

  let pathDragDepth = 0;
  const pathZone = $('local-path-dropzone');
  const pathBanner = $('drop-path-banner');
  const subdirInput = $('local-subdir-input');

  pathZone.addEventListener('dragenter', (e) => {
    e.preventDefault();
    e.stopPropagation();
    pathDragDepth++;
    pathZone.classList.add('is-drag-over');
    if (pathBanner) pathBanner.hidden = false;
    refreshIcons();
  });

  pathZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  });

  pathZone.addEventListener('dragleave', (e) => {
    e.preventDefault();
    e.stopPropagation();
    pathDragDepth = Math.max(0, pathDragDepth - 1);
    if (pathDragDepth === 0) {
      pathZone.classList.remove('is-drag-over');
      if (pathBanner) pathBanner.hidden = true;
    }
  });

  pathZone.addEventListener('drop', (e) => {
    const onSubdir = e.target === subdirInput;
    pathDragDepth = 0;
    pathZone.classList.remove('is-drag-over');
    if (pathBanner) pathBanner.hidden = true;
    handleFolderDropOnPathBox(e, onSubdir);
  });

  // Also enable drag-to-switch-path & file/JSON drop on BOTH Finder Grab cards!
  ['btn-pick-dir-browser', 'btn-pick-files-browser'].forEach((btnId) => {
    const card = $(btnId);
    if (!card) return;
    let cardDragDepth = 0;
    card.addEventListener('dragenter', (e) => {
      e.preventDefault();
      e.stopPropagation();
      cardDragDepth++;
      card.classList.add('is-drag-over');
    });
    card.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    });
    card.addEventListener('dragleave', (e) => {
      e.preventDefault();
      e.stopPropagation();
      cardDragDepth = Math.max(0, cardDragDepth - 1);
      if (cardDragDepth === 0) card.classList.remove('is-drag-over');
    });
    card.addEventListener('drop', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      cardDragDepth = 0;
      card.classList.remove('is-drag-over');
      const files = Array.from(e.dataTransfer?.files || []);
      const jsonFiles = files.filter((f) => f.name.toLowerCase().endsWith('.json'));
      if (jsonFiles.length > 0) {
        await importBatchJsonFiles(jsonFiles, 'merge');
        $('grab-dialog').close();
        return;
      }
      await handleFolderDropOnPathBox(e, false);
    });
  });

  // Full-Map Drag & Drop: Supports Photos (JPG/HEIC/PNG/WebP), Videos (MOV/MP4/WebM), Batch JSON, Folders & Local File URIs!
  let dragDepth = 0;
  const extractAllDroppedPathsFromText = (dt) => {
    if (!dt) return [];
    const raw =
      dt.getData('text/uri-list') ||
      dt.getData('application/vnd.code.uri-list') ||
      dt.getData('text/plain') ||
      '';
    if (!raw) return [];
    const out = [];
    for (const line of raw.split(/\r?\n/)) {
      const cleaned = cleanDroppedPathText(line);
      if (cleaned && !out.includes(cleaned)) out.push(cleaned);
    }
    return out;
  };

  const isExternalMapDrop = (e) => {
    const dt = e.dataTransfer;
    if (!dt || !dt.types) return false;
    const types = Array.from(dt.types);
    if (types.includes('application/x-footprint-spot-id') || types.includes('application/x-footprint-path')) {
      return false;
    }
    return (
      types.includes('Files') ||
      types.includes('text/uri-list') ||
      types.includes('application/vnd.code.uri-list')
    );
  };

  document.addEventListener(
    'dragenter',
    (e) => {
      if ($('grab-dialog').open || $('batch-dialog').open || $('assign-dialog').open) return;
      if (!isExternalMapDrop(e)) return;
      e.preventDefault();
      dragDepth++;
      $('drop-veil').hidden = false;
    },
    true
  );

  document.addEventListener(
    'dragover',
    (e) => {
      if ($('grab-dialog').open || $('batch-dialog').open || $('assign-dialog').open) return;
      if (!isExternalMapDrop(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    },
    true
  );

  document.addEventListener(
    'dragleave',
    (e) => {
      if ($('grab-dialog').open || $('batch-dialog').open || $('assign-dialog').open) return;
      if (!isExternalMapDrop(e)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) $('drop-veil').hidden = true;
    },
    true
  );

  document.addEventListener(
    'drop',
    async (e) => {
      if ($('grab-dialog').open || $('batch-dialog').open || $('assign-dialog').open) return;
      if (!isExternalMapDrop(e)) return;
      e.preventDefault();
      dragDepth = 0;
      $('drop-veil').hidden = true;

      const dt = e.dataTransfer;
      if (!dt) return;
      const droppedOnDrawer = Boolean(state.selectedSpotId && e.target?.closest?.('#spot-drawer'));

      // IMPORTANT: Read all DataTransfer fields synchronously BEFORE any await (HTML5 DnD clears DataTransfer after await!)
      const diskPaths = extractAllDroppedPathsFromText(dt);
      const fallbackFiles = dt.files ? Array.from(dt.files) : [];
      const items = Array.from(dt.items || []);
      const entries = [];
      for (const item of items) {
        if (typeof item.webkitGetAsEntry === 'function') {
          const entry = item.webkitGetAsEntry();
          if (entry) entries.push(entry);
        }
      }

      // 1. Prefer real local disk paths when available (direct URI drops OR resolving Finder-dropped folders via /api/resolve-folder)
      //    so every photo & candidate keeps its real filePath and sourceDir for Batch JSON export / "換一張"!
      const ingestDiskPaths = async (pathsToIngest) => {
        if (!pathsToIngest || pathsToIngest.length === 0) return false;
        showToast(`正在讀取拖放的 ${pathsToIngest.length} 個本機項目...`, 2200);
        try {
          const res = await fetch('/api/ingest-paths', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ paths: pathsToIngest }),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || '讀取失敗');

          let handledAny = false;
          if (Array.isArray(data.batchFiles) && data.batchFiles.length > 0) {
            mergeParsedBatchEntries(data.batchFiles, 'merge');
            handledAny = true;
          }
          if (Array.isArray(data.mediaItems) && data.mediaItems.length > 0) {
            mergeDroppedLocalDiskItems(data.mediaItems, data.stats, droppedOnDrawer);
            handledAny = true;
          }
          return handledAny;
        } catch (err) {
          showToast(`讀取拖放項目失敗：${err.message}`);
          return false;
        }
      };

      if (state.hasLocalServer && diskPaths.length > 0) {
        const handled = await ingestDiskPaths(diskPaths);
        if (handled) return;
      }

      // 2. If user dropped folder(s) while local server is running, resolve their real local disk path first
      const resolvedFolderPaths = [];
      const unresolvedEntries = [];
      if (entries.length > 0) {
        for (const entry of entries) {
          if (state.hasLocalServer && entry.isDirectory) {
            let resolvedPath = null;
            try {
              const sampleChildren = await readDirectoryEntrySampleNames(entry, 8);
              const res = await fetch('/api/resolve-folder', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  folderName: entry.name,
                  sampleChildren,
                  hintDir: $('local-dir-input')?.value.trim() || state.folderBrowser.currentDir,
                }),
              });
              const data = await res.json();
              if (res.ok && data.resolvedPath) resolvedPath = data.resolvedPath;
            } catch {
              // fall back to direct browser zero-upload read
            }
            if (resolvedPath) {
              resolvedFolderPaths.push(resolvedPath);
            } else {
              unresolvedEntries.push(entry);
            }
          } else {
            unresolvedEntries.push(entry);
          }
        }
      }

      let handledDiskFolders = false;
      if (resolvedFolderPaths.length > 0) {
        handledDiskFolders = await ingestDiskPaths(resolvedFolderPaths);
      }

      // 3. Collect remaining files via webkitGetAsEntry / dt.files (mixed files or folders outside searchable roots)
      const collectedFiles = [];
      if (unresolvedEntries.length > 0) {
        for (const entry of unresolvedEntries) {
          await collectFilesFromWebkitEntry(entry, collectedFiles, 0);
        }
      } else if (entries.length === 0 && fallbackFiles.length > 0) {
        collectedFiles.push(...fallbackFiles);
      }

      if (collectedFiles.length > 0) {
        const jsonFiles = collectedFiles.filter((f) => f.name.toLowerCase().endsWith('.json'));
        const mediaFiles = collectedFiles.filter((f) => !f.name.toLowerCase().endsWith('.json'));
        if (jsonFiles.length > 0) {
          await importBatchJsonFiles(jsonFiles, 'merge');
        }
        if (mediaFiles.length > 0) {
          await ingestBrowserFiles(mediaFiles, droppedOnDrawer, {
            forceMerge: true,
            unexcludeExplicit: true,
          });
        }
        return;
      }

      if (!handledDiskFolders) {
        showToast('未偵測到可讀取的照片、影片或批次 JSON 檔案');
      }
    },
    true
  );
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

function clearDemoFootprintsState() {
  stopCountryPlayback(false);
  state.mediaById.clear();
  state.spots = [];
  state.unlocatedIds = [];
  state.selectedSpotId = null;
  state.activeRegion = 'ALL';
}

async function loadBuiltInDemoFootprints({ silent = false } = {}) {
  try {
    const res = await fetch('./demo/demo-spots.json', { cache: 'no-cache' });
    if (!res.ok) return false;
    const data = await res.json();
    if (!data || !Array.isArray(data.spots) || !Array.isArray(data.media)) return false;

    clearDemoFootprintsState();
    for (const m of data.media) {
      if (!m || !m.id) continue;
      state.excludedMediaIds.delete(m.id);
      const url = m.demoUrl || '';
      state.mediaById.set(m.id, {
        ...m,
        sourceKind: 'demo-sample',
        thumbUrl: url,
        fullUrl: url,
        embeddedThumb: null,
        embeddedFull: null,
        isDemo: true,
      });
    }
    for (const sp of data.spots) {
      const validIds = (sp.mediaIds || []).filter((id) => state.mediaById.has(id));
      if (validIds.length === 0) continue;
      state.spots.push({
        id: sp.id,
        name: sp.name,
        customName: true,
        customRegion: true,
        needsGeocode: false,
        region: sp.region || '義大利',
        lat: sp.lat,
        lng: sp.lng,
        slotLimit: Math.min(12, Math.max(1, sp.slotLimit || 3)),
        mediaIds: validIds,
        candidatePool: [],
        offlineCandidates: [],
        sourceDirs: [],
        note: sp.note || '',
        firstDate: sp.firstDate || '',
        lastDate: sp.lastDate || '',
        isCustom: false,
        isDemo: true,
      });
    }
    state.spots.sort((a, b) => (a.firstDate || '').localeCompare(b.firstDate || ''));
    state.stats.totalFiles = state.mediaById.size;
    state.stats.gpsFoundCount = state.mediaById.size;
    fitBoundsForRegion('ALL');
    renderAll();
    if (!silent) {
      showToast('已載入 3 張義大利示範足跡（可點「播放國家路線」體驗，拖入自己的照片即自動切換）', 4800);
    }
    return true;
  } catch {
    renderAll();
    return false;
  }
}

async function detectLocalServer() {
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get('static') === '1') return false;
    const host = window.location.hostname;
    const isLocalHost = host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
    if (!isLocalHost || window.location.protocol === 'file:') return false;
    const res = await fetch('/api/platform', { cache: 'no-store' });
    if (!res.ok) return false;
    const data = await res.json();
    return Boolean(data && typeof data.platform === 'string');
  } catch {
    return false;
  }
}

async function init() {
  state.hasLocalServer = await detectLocalServer();
  setLocalServerAvailable(state.hasLocalServer);
  document.body.classList.toggle('static-web-mode', !state.hasLocalServer);

  try {
    const savedCount = Number(localStorage.getItem('footprint_smart_count_v1'));
    if (Number.isFinite(savedCount) && savedCount >= 1 && savedCount <= 12) {
      state.smartPhotoTarget = savedCount;
    }
    const savedSelfie = localStorage.getItem('footprint_smart_selfie_v1');
    if (savedSelfie === '0' || savedSelfie === '1') {
      state.smartKeepSelfie = savedSelfie === '1';
    }
    const savedDwell = parseFloat(localStorage.getItem('footprint_playback_dwell_v2'));
    if (Number.isFinite(savedDwell) && savedDwell >= 0.3 && savedDwell <= 15) {
      state.playback.dwellMs = Math.round(savedDwell * 1000);
    }
  } catch {
    // ignore
  }

  initMap();
  bindEvents();
  if (window.innerWidth <= 720) {
    const rail = $('spot-rail');
    if (rail && !rail.classList.contains('collapsed')) {
      rail.classList.add('collapsed');
      $('btn-toggle-rail')?.setAttribute('aria-expanded', 'false');
    }
  }
  updateSmartCurateButtons();
  syncDwellInputs();
  refreshIcons();

  loadOverridesFromStorage();
  await syncOverridesFromServer();

  if (state.hasLocalServer) {
    try {
      await scanLocalServerDirectory('', true);
    } catch (err) {
      console.warn('Initial scan skipped:', err);
      renderAll();
    }
  } else {
    await loadBuiltInDemoFootprints({ silent: true });
  }
}

init();
