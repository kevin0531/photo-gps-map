// Geographic clustering, formatting, instant gazetteer, and polite background reverse geocoding.

const EARTH_RADIUS_KM = 6371;

export function haversineKm(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return EARTH_RADIUS_KM * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function formatCoord(lat, lng) {
  if (lat === null || lng === null || lat === undefined || lng === undefined) return '尚未定位';
  const ns = lat >= 0 ? 'N' : 'S';
  const ew = lng >= 0 ? 'E' : 'W';
  return `${Math.abs(lat).toFixed(4)}° ${ns}, ${Math.abs(lng).toFixed(4)}° ${ew}`;
}

export function formatDuration(seconds) {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return '0:00';
  const total = Math.max(1, Math.round(seconds));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatDateShort(iso) {
  if (!iso) return '';
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[1]}/${m[2]}/${m[3]}` : iso.slice(0, 10);
}

export function formatDateTime(iso) {
  if (!iso) return '';
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/);
  return m ? `${m[1]}/${m[2]}/${m[3]} ${m[4]}:${m[5]}` : formatDateShort(iso);
}

// Instant offline gazetteer for crisp zero-latency Traditional Chinese spot & region naming
const GAZETTEER = [
  // Japan
  { name: '富士山・河口湖', region: '日本', lat: 35.507, lng: 138.745, r: 22 },
  { name: '箱根', region: '日本', lat: 35.232, lng: 139.107, r: 16 },
  { name: '鎌倉・江之島', region: '日本', lat: 35.318, lng: 139.485, r: 18 },
  { name: '橫濱', region: '日本', lat: 35.444, lng: 139.638, r: 16 },
  { name: '東京・晴空塔周邊', region: '日本', lat: 35.724, lng: 139.814, r: 10 },
  { name: '東京', region: '日本', lat: 35.681, lng: 139.767, r: 45 },
  { name: '日光', region: '日本', lat: 36.758, lng: 139.598, r: 22 },
  { name: '輕井澤', region: '日本', lat: 36.348, lng: 138.634, r: 20 },
  { name: '名古屋', region: '日本', lat: 35.181, lng: 136.906, r: 30 },
  { name: '京都', region: '日本', lat: 35.011, lng: 135.768, r: 30 },
  { name: '奈良', region: '日本', lat: 34.685, lng: 135.805, r: 18 },
  { name: '大阪', region: '日本', lat: 34.693, lng: 135.502, r: 35 },
  { name: '神戶', region: '日本', lat: 34.69, lng: 135.195, r: 18 },
  { name: '福岡', region: '日本', lat: 33.59, lng: 130.402, r: 30 },
  { name: '札幌', region: '日本', lat: 43.062, lng: 141.354, r: 40 },
  { name: '沖繩・那霸', region: '日本', lat: 26.212, lng: 127.679, r: 45 },
  // Italy
  { name: '米蘭', region: '義大利', lat: 45.464, lng: 9.19, r: 32 },
  { name: '科莫湖', region: '義大利', lat: 45.985, lng: 9.26, r: 24 },
  { name: '杜林', region: '義大利', lat: 45.07, lng: 7.687, r: 28 },
  { name: '熱那亞', region: '義大利', lat: 44.405, lng: 8.946, r: 24 },
  { name: '維羅納', region: '義大利', lat: 45.438, lng: 10.992, r: 26 },
  { name: '帕多瓦', region: '義大利', lat: 45.406, lng: 11.876, r: 22 },
  { name: '威尼斯・慕拉諾', region: '義大利', lat: 45.456, lng: 12.354, r: 15 },
  { name: '威尼斯', region: '義大利', lat: 45.44, lng: 12.315, r: 32 },
  { name: '波隆那', region: '義大利', lat: 44.494, lng: 11.343, r: 32 },
  { name: '比薩', region: '義大利', lat: 43.722, lng: 10.401, r: 22 },
  { name: '佛羅倫斯', region: '義大利', lat: 43.77, lng: 11.255, r: 30 },
  { name: '西恩納', region: '義大利', lat: 43.318, lng: 11.331, r: 25 },
  { name: '五漁村・里奧馬焦雷', region: '義大利', lat: 44.101, lng: 9.739, r: 26 },
  { name: '羅馬', region: '義大利', lat: 41.902, lng: 12.496, r: 38 },
  { name: '拿坡里', region: '義大利', lat: 40.851, lng: 14.268, r: 30 },
  { name: '阿瑪菲・蘇連多', region: '義大利', lat: 40.634, lng: 14.603, r: 24 },
  // Malaysia
  { name: '馬六甲古城', region: '馬來西亞', lat: 2.195, lng: 102.25, r: 25 },
  { name: '吉隆坡', region: '馬來西亞', lat: 3.19, lng: 101.67, r: 35 },
  { name: '檳城・喬治市', region: '馬來西亞', lat: 5.414, lng: 100.329, r: 25 },
  { name: '亞庇・沙巴', region: '馬來西亞', lat: 5.98, lng: 116.073, r: 35 },
  // Taiwan
  { name: '台北', region: '台灣', lat: 25.033, lng: 121.565, r: 25 },
  { name: '台中', region: '台灣', lat: 24.147, lng: 120.673, r: 30 },
  { name: '台南', region: '台灣', lat: 22.999, lng: 120.227, r: 28 },
  { name: '高雄', region: '台灣', lat: 22.627, lng: 120.301, r: 30 },
  { name: '花蓮', region: '台灣', lat: 23.987, lng: 121.601, r: 35 },
  { name: '台東', region: '台灣', lat: 22.758, lng: 121.144, r: 35 },
  // Other global destinations
  { name: '新加坡', region: '新加坡', lat: 1.352, lng: 103.819, r: 30 },
  { name: '曼谷', region: '泰國', lat: 13.756, lng: 100.501, r: 40 },
  { name: '首爾', region: '韓國', lat: 37.566, lng: 126.978, r: 40 },
  { name: '香港', region: '香港', lat: 22.319, lng: 114.169, r: 30 },
  { name: '巴黎', region: '法國', lat: 48.856, lng: 2.352, r: 35 },
  { name: '倫敦', region: '英國', lat: 51.507, lng: -0.127, r: 40 },
  { name: '蘇黎世', region: '瑞士', lat: 47.376, lng: 8.541, r: 35 },
  { name: '紐約', region: '美國', lat: 40.712, lng: -74.006, r: 45 },
  { name: '舊金山', region: '美國', lat: 37.774, lng: -122.419, r: 40 },
  { name: '雪梨', region: '澳洲', lat: -33.868, lng: 151.209, r: 45 },
];

export function guessPlaceInstant(lat, lng) {
  let best = null;
  let bestDist = Infinity;
  for (const entry of GAZETTEER) {
    const d = haversineKm(lat, lng, entry.lat, entry.lng);
    if (d <= entry.r && d < bestDist) {
      best = entry;
      bestDist = d;
    }
  }
  if (best) {
    return { name: best.name, region: best.region, fromGazetteer: true };
  }
  // Country-level regional fallback BEFORE coarse continent names (prevents cross-city train/highway photos from dumping into generic "歐洲")
  let region = '探索足跡';
  if (lat >= 36.5 && lat <= 46.6 && lng >= 6.7 && lng <= 18.6 && !(lat > 45.8 && lng < 10.4 && lat > 46.0)) {
    region = '義大利';
  } else if (lat >= 45.8 && lat <= 47.85 && lng >= 5.9 && lng <= 10.5) {
    region = '瑞士';
  } else if (lat >= 46.4 && lat <= 49.05 && lng >= 9.5 && lng <= 17.2) {
    region = '奧地利';
  } else if (lat >= 47.3 && lat <= 55.1 && lng >= 5.8 && lng <= 15.1) {
    region = '德國';
  } else if (lat >= 42.3 && lat <= 51.1 && lng >= -4.8 && lng <= 8.2) {
    region = '法國';
  } else if (lat >= 36.0 && lat <= 43.8 && lng >= -9.3 && lng <= 3.3) {
    region = '西班牙';
  } else if (lat >= 49.9 && lat <= 58.7 && lng >= -8.2 && lng <= 1.8) {
    region = '英國';
  } else if (lat >= 21.8 && lat <= 25.4 && lng >= 119.3 && lng <= 122.1) {
    region = '台灣';
  } else if (lat >= 24.0 && lat <= 45.6 && lng >= 122.9 && lng <= 146.0) {
    region = '日本';
  } else if (lat >= 33.1 && lat <= 38.6 && lng >= 125.0 && lng <= 130.9) {
    region = '韓國';
  } else if (lat >= 0.8 && lat <= 7.4 && lng >= 99.6 && lng <= 119.3) {
    region = '馬來西亞';
  } else if (lat >= 5.6 && lat <= 20.5 && lng >= 97.3 && lng <= 105.7) {
    region = '泰國';
  } else if (lat > 35 && lng > -15 && lng < 40) region = '歐洲';
  else if (lat > 20 && lng > 122 && lng < 150) region = '東亞';
  else if (lat > -10 && lat <= 24 && lng > 92 && lng < 130) region = '東南亞';
  else if (lat > 15 && lng < -50 && lng > -170) region = '美洲';
  else if (lat < -10 && lng > 110 && lng < 180) region = '大洋洲';

  return {
    name: `${Math.abs(lat).toFixed(2)}°${lat >= 0 ? 'N' : 'S'}, ${Math.abs(lng).toFixed(2)}°${lng >= 0 ? 'E' : 'W'}`,
    region,
    fromGazetteer: false,
  };
}

// Polite background Nominatim reverse geocoding with localStorage cache
const GEO_CACHE_KEY = 'footprint_geocache_v1';
let geoCache = {};
try {
  geoCache = JSON.parse(localStorage.getItem(GEO_CACHE_KEY) || '{}');
} catch {
  geoCache = {};
}

export async function reverseGeocodeOnline(lat, lng) {
  const key = `${lat.toFixed(3)},${lng.toFixed(3)}`;
  if (geoCache[key]) return geoCache[key];

  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}&zoom=13&accept-language=zh-TW`;
    const res = await fetch(url, { headers: { Accept: 'application/json' } });
    if (!res.ok) return null;
    const data = await res.json();
    const addr = data?.address || {};
    const city =
      addr.city ||
      addr.town ||
      addr.municipality ||
      addr.village ||
      addr.county ||
      addr.state ||
      '';
    const district = addr.suburb || addr.neighbourhood || addr.tourism || addr.attraction || '';
    const country = addr.country || '探索足跡';
    const name =
      district && city && district !== city
        ? `${city}・${district}`
        : city || district || data?.name || '';

    if (name) {
      const value = { name, region: country };
      geoCache[key] = value;
      try {
        localStorage.setItem(GEO_CACHE_KEY, JSON.stringify(geoCache));
      } catch {
        // ignore quota
      }
      return value;
    }
  } catch {
    // Offline or rate-limited — instant gazetteer already supplied a name
  }
  return null;
}

// Fast O(N) spatial-grid single-linkage geographic clustering: groups media within radiusKm into Spots
export function clusterMediaIntoSpots(
  mediaItems,
  radiusKm = 15,
  prevSpotMap = new Map(),
  pinnedMediaToSpot = {}
) {
  const locatedAll = mediaItems.filter((m) => m.lat !== null && m.lng !== null);
  const pinnedBuckets = new Map();
  const located = [];

  for (const m of locatedAll) {
    const pinnedTargetId = pinnedMediaToSpot && pinnedMediaToSpot[m.id];
    if (pinnedTargetId) {
      if (!pinnedBuckets.has(pinnedTargetId)) pinnedBuckets.set(pinnedTargetId, []);
      pinnedBuckets.get(pinnedTargetId).push(m);
    } else {
      located.push(m);
    }
  }
  const n = located.length;
  const visited = new Uint8Array(n);
  const clusters = [];

  // Build latitude/longitude spatial hash grid so clustering 10,000+ external-drive photos runs in milliseconds
  const cellDeg = Math.max(0.005, radiusKm / 110.5);
  const grid = new Map();
  const cellCoords = new Array(n);
  for (let i = 0; i < n; i++) {
    const cx = Math.floor(located[i].lat / cellDeg);
    const cy = Math.floor(located[i].lng / cellDeg);
    cellCoords[i] = [cx, cy];
    const key = `${cx},${cy}`;
    let bucket = grid.get(key);
    if (!bucket) {
      bucket = [];
      grid.set(key, bucket);
    }
    bucket.push(i);
  }

  for (let i = 0; i < n; i++) {
    if (visited[i]) continue;
    const queue = [i];
    let head = 0;
    visited[i] = 1;
    const group = [];

    while (head < queue.length) {
      const cur = queue[head++];
      const curItem = located[cur];
      group.push(curItem);

      const [cx, cy] = cellCoords[cur];
      const cosLat = Math.max(0.12, Math.cos((curItem.lat * Math.PI) / 180));
      const lngSpan = Math.min(12, Math.ceil(1 / cosLat));

      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -lngSpan; dy <= lngSpan; dy++) {
          const bucket = grid.get(`${cx + dx},${cy + dy}`);
          if (!bucket) continue;
          for (let k = 0; k < bucket.length; k++) {
            const j = bucket[k];
            if (visited[j]) continue;
            const d = haversineKm(curItem.lat, curItem.lng, located[j].lat, located[j].lng);
            if (d <= radiusKm) {
              visited[j] = 1;
              queue.push(j);
            }
          }
        }
      }
    }
    clusters.push(group);
  }

  const builtSpots = clusters.map((group) => {
      group.sort((a, b) => (a.dateTaken || '').localeCompare(b.dateTaken || ''));
      const lat = group.reduce((s, x) => s + x.lat, 0) / group.length;
      const lng = group.reduce((s, x) => s + x.lng, 0) / group.length;
      const id = `spot-${lat.toFixed(2)}-${lng.toFixed(2)}`;
      const guessed = guessPlaceInstant(lat, lng);

      // Preserve user customizations if a previous spot matched closely
      let matchedPrev = prevSpotMap.get(id);
      if (!matchedPrev) {
        for (const prev of prevSpotMap.values()) {
          if (!prev.isCustom && haversineKm(lat, lng, prev.lat, prev.lng) <= Math.max(radiusKm, 20)) {
            matchedPrev = prev;
            break;
          }
        }
      }

      const spotId = matchedPrev?.id || id;
      const extraPinned = pinnedBuckets.get(spotId) || [];
      if (extraPinned.length > 0) {
        pinnedBuckets.delete(spotId);
        const existingIdSet = new Set(group.map((m) => m.id));
        for (const pm of extraPinned) {
          if (!existingIdSet.has(pm.id)) {
            group.push(pm);
            existingIdSet.add(pm.id);
          }
        }
        group.sort((a, b) => (a.dateTaken || '').localeCompare(b.dateTaken || ''));
      }

      const mediaIds = group.map((m) => m.id);
      // Keep user's custom ordering when previous spot exists
      let orderedIds = mediaIds;
      if (matchedPrev && Array.isArray(matchedPrev.mediaIds)) {
        const set = new Set(mediaIds);
        const kept = matchedPrev.mediaIds.filter((mid) => set.has(mid));
        const added = mediaIds.filter((mid) => !kept.includes(mid));
        orderedIds = [...kept, ...added];
      }

      // Default customizable slot capacity: at least count + 1 (min 2, max 12) so user can immediately place more photos/videos
      const defaultLimit = Math.min(12, Math.max(2, orderedIds.length + 1));

      return {
        id: spotId,
        name: matchedPrev?.customName ? matchedPrev.name : guessed.name,
        customName: Boolean(matchedPrev?.customName),
        customRegion: Boolean(matchedPrev?.customRegion),
        needsGeocode: !matchedPrev?.customName && !guessed.fromGazetteer,
        region: matchedPrev?.customRegion ? matchedPrev.region : matchedPrev?.region || guessed.region,
        lat: Math.round(lat * 1e6) / 1e6,
        lng: Math.round(lng * 1e6) / 1e6,
        slotLimit: matchedPrev?.slotLimit ?? defaultLimit,
        mediaIds: orderedIds,
        note: matchedPrev?.note || '',
        firstDate: group[0]?.dateTaken || '',
        lastDate: group[group.length - 1]?.dateTaken || '',
        isCustom: false,
      };
    });

  // If any pinned media targeted a spot whose own items weren't present in this scan, preserve it cleanly
  for (const [targetId, items] of pinnedBuckets.entries()) {
    if (!items || items.length === 0) continue;
    const prev = prevSpotMap.get(targetId);
    items.sort((a, b) => (a.dateTaken || '').localeCompare(b.dateTaken || ''));
    const lat = prev?.lat ?? items.reduce((s, x) => s + x.lat, 0) / items.length;
    const lng = prev?.lng ?? items.reduce((s, x) => s + x.lng, 0) / items.length;
    const guessed = guessPlaceInstant(lat, lng);
    builtSpots.push({
      id: targetId,
      name: prev?.customName ? prev.name : guessed.name,
      customName: Boolean(prev?.customName),
      customRegion: Boolean(prev?.customRegion),
      needsGeocode: !prev?.customName && !guessed.fromGazetteer,
      region: prev?.region || guessed.region,
      lat: Math.round(lat * 1e6) / 1e6,
      lng: Math.round(lng * 1e6) / 1e6,
      slotLimit: prev?.slotLimit ?? Math.min(12, Math.max(2, items.length + 1)),
      mediaIds: items.map((m) => m.id),
      note: prev?.note || '',
      firstDate: items[0]?.dateTaken || '',
      lastDate: items[items.length - 1]?.dateTaken || '',
      isCustom: false,
    });
  }

  return builtSpots.sort((a, b) => (a.firstDate || '').localeCompare(b.firstDate || ''));
}
