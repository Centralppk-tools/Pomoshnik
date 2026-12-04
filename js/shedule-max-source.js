/** Источник расписания: crew-api /api/v1/data (JWT) или опционально прямой S3 из конфига. */
(function (global) {
    const DIRS = ['from_moscow', 'to_moscow'];

    function cfg() {
        return global.APP_CONFIG?.sheduleMax || {};
    }

    function s3Base() {
        const raw = String(cfg().s3BaseUrl || '').trim();
        return raw ? raw.replace(/\/$/, '') : '';
    }

    function useDirectS3() {
        return Boolean(s3Base()) && cfg().useDirectS3 === true;
    }

    function isLocalDevHost() {
        if (typeof global.AppDataSource?.isLocalDevHost === 'function') {
            return global.AppDataSource.isLocalDevHost();
        }
        const host = String(global.location?.hostname || '');
        return host === '127.0.0.1' || host === 'localhost';
    }

    function apiBaseUrl() {
        return String(cfg().apiBaseUrl || '').trim().replace(/\/$/, '');
    }

    function remoteStorageEnabled() {
        if (useDirectS3()) return true;
        return Boolean(global.DaCrewApi?.useCrewDataMirror?.() && global.DaCrewApi?.hasValidJwt?.());
    }

    function stopsBundleStorageEnabled() {
        return remoteStorageEnabled() || isLocalDevHost() || Boolean(apiBaseUrl());
    }

    const dayStopsCache = Object.create(null);
    const dayStopsInflight = Object.create(null);
    const trainStopsMem = Object.create(null);
    const dayBundleMem = Object.create(null);
    const dayBundleInflight = Object.create(null);
    const STOPS_BUNDLE_RETRY_MS = 30000;
    const dayStopsBundleRetryAt = Object.create(null);
    const FETCH_TIMEOUT_MS = 4500;
    const BOARD_FETCH_TIMEOUT_MS = 12000;
    let blockingBoardQueue = Promise.resolve();
    const boardRequests = new Map();
    const BUNDLE_FETCH_TIMEOUT_MS = 60000;
    const STOPS_BUNDLE_SWR_MS = 3 * 60 * 60 * 1000;
    const TRAINS_STOPS_SYNC_KEY = 'trains-stops';
    const TRAINS_STOPS_SYNC_LABEL = 'Сверка ниток…';
    const DAY_CACHE_NAME_PREFIX = 'da_shedulemax_tpl_v3';
    const DAY_IDB_NAME_PREFIX = 'da_shedulemax_idb';
    const ROUTE_STOP_LS = 'da_route_stop_v1:';
    const ROUTE_UPDATED_LS = 'da_route_updated_at';

    function activeDepotId() {
        const raw = global.AppDataSource?.activeDepotId?.()
            || global.DaAuthSession?.getStoredUser?.()?.depot_id
            || cfg().depotId
            || 'yaroslavl';
        return String(raw || 'yaroslavl').trim().toLowerCase() || 'yaroslavl';
    }

    function depotDataPath(relPath) {
        if (typeof global.AppDataSource?.depotRelPath === 'function') {
            return global.AppDataSource.depotRelPath(relPath);
        }
        const depot = activeDepotId();
        const clean = String(relPath || '').trim().replace(/^\.\//, '').replace(/^data\//, '');
        return depot === 'yaroslavl' ? `data/${clean}` : `data/depots/${depot}/${clean}`;
    }

    function dayCacheName() {
        return `${DAY_CACHE_NAME_PREFIX}_${activeDepotId()}`;
    }

    function dayIdbName() {
        return `${DAY_IDB_NAME_PREFIX}_${activeDepotId()}`;
    }

    function routeUpdatedStorageKey() {
        return `${ROUTE_UPDATED_LS}_${activeDepotId()}`;
    }

    function stopPayloadFresh(payload) {
        return Boolean(payload && Array.isArray(payload.stops) && payload.stops.length > 0);
    }

    function stopPayloadMatchesDate(payload, date) {
        const want = String(date || '').trim().slice(0, 10);
        if (!want) return true;
        const got = String(payload?.date || payload?.scheduleDate || '').trim().slice(0, 10);
        if (!got || got === want) return true;
        const serviceDay = Date.parse(got);
        const requestedDay = Date.parse(want);
        if (!Number.isFinite(serviceDay) || Math.abs(requestedDay - serviceDay) !== 86400000) return false;

        const stops = Array.isArray(payload?.stops) ? payload.stops : [];
        const times = stops.flatMap((stop) => [
            stop?.arr || stop?.arrival,
            stop?.dep || stop?.departure,
        ]).filter(Boolean);
        if (times.some((time) => String(time).slice(0, 10) === want)) return true;

        // A clock-only itinerary can continue into the day after its service date.
        if (requestedDay < serviceDay) return false;
        const clocks = [payload?.depTime || payload?.startTime, ...times,
            payload?.arrTime || payload?.finishTime].map(clockHms).filter(Boolean);
        return clocks.some((clock, i) => i > 0 && clock < clocks[i - 1]
            && clocks[i - 1] >= '18:00' && clock < '06:00');
    }

    function normalizeStopLoadError(err, fallbackCode = 'FETCH_FAILED') {
        const error = err instanceof Error ? err : new Error(String(err || 'Ошибка загрузки нитки'));
        if (!error.code) {
            if (error.name === 'AbortError') error.code = 'TIMEOUT';
            else if (Number(error.status) === 404) error.code = 'NOT_FOUND';
            else error.code = fallbackCode;
        }
        return error;
    }

    function weekdayTemplateId(dateIso) {
        const parts = String(dateIso || '').split('-').map(Number);
        if (parts.length < 3 || !parts[0]) return 'MON_THU';
        const weekday = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2])).getUTCDay();
        if (weekday === 0) return 'SUN';
        if (weekday === 5) return 'FRI';
        if (weekday === 6) return 'SAT';
        return 'MON_THU';
    }

    function scheduleObjectPath(date) {
        const day = String(date || '').trim().slice(0, 10);
        const rel = !day
            ? `data/cache_schedule/schedule_${weekdayTemplateId(date)}.json`
            : `data/cache_schedule/${dayToken(day)}.json`;
        return depotDataPath(rel);
    }

    function dayStopsPath(date) {
        return '';
    }

    function normalizeTrainKey(trainNumber) {
        return String(trainNumber || '')
            .replace(/[^\d/]/g, '')
            .replace(/\/+/g, '/')
            .replace(/^\/|\/$/g, '');
    }

    function extractUniqueTrainPartNumbers(trainNumber) {
        const parts = String(trainNumber || '').match(/\d{4}/g) || [];
        const list = [];
        parts.forEach((p) => {
            if (!list.includes(p)) list.push(p);
        });
        return list;
    }

    function routeStopStorageKey(date, trainNumber) {
        const day = String(date || '').trim().slice(0, 10);
        const num = normalizeTrainKey(trainNumber);
        return day && num ? `${ROUTE_STOP_LS}${activeDepotId()}:${day}|${num}` : '';
    }

    function readRouteStopFromDevice(date, trainNumber) {
        const key = routeStopStorageKey(date, trainNumber);
        if (!key) return null;
        try {
            const raw = global.localStorage?.getItem(key);
            if (!raw) return null;
            const payload = JSON.parse(raw);
            return stopPayloadFresh(payload) ? payload : null;
        } catch {
            return null;
        }
    }

    function writeRouteStopToDevice(date, trainNumber, payload) {
        const key = routeStopStorageKey(date, trainNumber);
        if (!key || !payload) return;
        try {
            global.localStorage?.setItem(key, JSON.stringify(payload));
        } catch {
            /* quota */
        }
    }

    function clearRouteTrainStopsForShift(pairs) {
        (pairs || []).forEach((item) => {
            const day = String(item?.date || '').trim().slice(0, 10);
            const num = String(item?.trainNumber || '').replace(/\D/g, '');
            if (!day || !num) return;
            delete trainStopsMem[trainStopsKey(day, num)];
            const lsKey = routeStopStorageKey(day, num);
            try {
                global.localStorage?.removeItem(lsKey);
            } catch {
                /* ignore */
            }
        });
    }

    function markRouteDataUpdated(iso) {
        const stamp = iso || new Date().toISOString();
        try {
            global.localStorage?.setItem(routeUpdatedStorageKey(), stamp);
        } catch {
            /* ignore */
        }
        return stamp;
    }

    function getRouteDataUpdatedLabel() {
        let raw = '';
        try {
            raw = global.localStorage?.getItem(routeUpdatedStorageKey()) || '';
        } catch {
            return '';
        }
        if (!raw) return '';
        const dt = new Date(raw);
        if (Number.isNaN(dt.getTime())) return '';
        const hh = String(dt.getHours()).padStart(2, '0');
        const mm = String(dt.getMinutes()).padStart(2, '0');
        return `${hh}:${mm}`;
    }

    function trainStopsKey(date, number) {
        const day = String(date || '').trim();
        const num = normalizeTrainKey(number);
        return day && num ? `${day}|${num}` : '';
    }

    function dayToken(iso) {
        return String(iso || '').trim().replace(/-/g, '_');
    }

    function expectedThreadRev() {
        const cfgRev = cfg().threadRev;
        if (cfgRev !== undefined && cfgRev !== null && String(cfgRev).trim() !== '') {
            return String(cfgRev).trim();
        }
        return String(global.APP_CONFIG?.APP_BUILD_ID || global.APP_BUILD_ID || '1')
            .replace(/[^\w.-]/g, '_');
    }

    function revQuery() {
        return `rev=${encodeURIComponent(expectedThreadRev())}`;
    }

    function datedStopObjectPath(date, trainNumber) {
        const day = String(date || '').trim().slice(0, 10);
        const num = String(trainNumber || '').replace(/\D/g, '');
        if (!day || !num) return '';
        return depotDataPath(`data/cache_stops/${dayToken(day)}/${num}.json`);
    }

    function stopsBundleObjectPath(date) {
        const day = String(date || '').trim().slice(0, 10);
        return day ? depotDataPath(`data/cppk_export/stops/stops_${day}.json`) : '';
    }

    function stopRowHasClock(stop) {
        if (!stop) return false;
        const values = [
            stop.arrival,
            stop.departure,
            stop.arr,
            stop.dep,
            stop.arrTime,
            stop.depTime,
        ];
        return values.some((value) => String(value || '').trim() && String(value).trim() !== '...');
    }

    function stopsPayloadHasMiddleClocks(payload) {
        const raw = Array.isArray(payload?.stops) ? payload.stops : [];
        if (raw.length < 3) return false;
        const middles = raw.slice(1, -1);
        return middles.some(stopRowHasClock);
    }

    function isStopsBundleV1(bundle) {
        if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) return false;
        if (bundle.ok === false) return false;
        const indexes = bundle.format === 'stops_bundle_v1'
            ? [bundle.threadsByTrainNumber, bundle.threadsByScheduleId, bundle.trains, bundle.byScheduleId]
            : [bundle.trains, bundle.byScheduleId];
        return indexes.some((index) => index && typeof index === 'object' && !Array.isArray(index));
    }

    function fallbackTrainNumber(number) {
        // В наряде МКЭД рейс Калуга-1 — Москва указан как 6112, в ЦППК — как 6111.
        return activeDepotId() === 'mked' && normalizeTrainKey(number) === '6112' ? '6111' : '';
    }

    function trainNumberCandidates(number) {
        const raw = String(number || '').trim();
        const normalized = normalizeTrainKey(raw);
        const list = [];
        if (normalized && normalized.includes('/')) {
            list.push(normalized);
        }
        const parts = extractUniqueTrainPartNumbers(raw);
        parts.forEach((p) => {
            if (!list.includes(p)) list.push(p);
        });
        if (!list.length) {
            const digits = raw.replace(/\D/g, '');
            if (digits) list.push(digits);
        }
        const fallback = fallbackTrainNumber(number);
        if (fallback) list.push(fallback);
        return list;
    }

    function isOppositeSlashTrainNumber(targetNumber, candidateNumber) {
        const tParts = extractUniqueTrainPartNumbers(targetNumber);
        const cParts = extractUniqueTrainPartNumbers(candidateNumber);
        if (tParts.length < 2 || cParts.length < 2) return false;
        return tParts[0] !== cParts[0] && tParts[0] === cParts[1] && tParts[1] === cParts[0];
    }

    function collectThreadsFromBundle(bundle, number) {
        if (!isStopsBundleV1(bundle)) return [];
        if (!bundle._byNumListCache) {
            const index = new Map();
            const addEntry = (rawNum, entry) => {
                if (!entry || typeof entry !== 'object' || !Array.isArray(entry.stops)) return;
                const parts = extractUniqueTrainPartNumbers(rawNum);
                const keys = new Set();
                const norm = String(rawNum || '').replace(/\s+/g, '');
                if (norm) keys.add(norm);
                parts.forEach((p) => keys.add(String(p)));
                keys.forEach((k) => {
                    if (!index.has(k)) index.set(k, []);
                    index.get(k).push(entry);
                });
            };
            const scanContainer = (container) => {
                if (!container || typeof container !== 'object') return;
                if (Array.isArray(container)) {
                    container.forEach((item) => {
                        if (!item || typeof item !== 'object') return;
                        if (Array.isArray(item.stops) && (item.trainNumber || item.number)) {
                            addEntry(item.trainNumber || item.number, item);
                        } else {
                            scanContainer(item);
                        }
                    });
                    return;
                }
                Object.entries(container).forEach(([k, val]) => {
                    if (!val || typeof val !== 'object') return;
                    if (Array.isArray(val.stops) && (val.trainNumber || val.number || /^\d/.test(k))) {
                        addEntry(val.trainNumber || val.number || k, val);
                    } else {
                        scanContainer(val);
                    }
                });
            };
            Object.entries(bundle).forEach(([topKey, topVal]) => {
                if (topKey === '_byNumListCache' || !topVal || typeof topVal !== 'object') return;
                scanContainer(topVal);
            });
            Object.defineProperty(bundle, '_byNumListCache', {
                value: index,
                enumerable: false,
                configurable: true,
            });
        }
        const candidates = trainNumberCandidates(number);
        const partKeys = extractUniqueTrainPartNumbers(number).map(String);
        const seen = new Set();
        const result = [];
        const tryPush = (entry) => {
            if (!entry) return;
            const entryNum = entry?.trainNumber || entry?.number || '';
            if (isOppositeSlashTrainNumber(number, entryNum)) return;
            const uid = String(entry?.voyageCode || entry?.scheduleId || entry?.uid || '').trim();
            const firstStop = String(entry?.stops?.[0]?.name || entry?.stops?.[0]?.station?.title || '').trim().toLowerCase();
            const firstDep = String(entry?.stops?.[0]?.dep || entry?.stops?.[0]?.departure || entry?.dep || entry?.departure || '').trim();
            const dedupeKey = `${uid}|${firstStop}|${firstDep}`;
            if (seen.has(dedupeKey)) return;
            seen.add(dedupeKey);
            result.push({ ...entry });
        };
        const fallback = fallbackTrainNumber(number);
        candidates.forEach((c) => {
            if (c === fallback && result.length) return;
            (bundle._byNumListCache.get(String(c)) || []).forEach(tryPush);
        });
        partKeys.forEach((p) => {
            (bundle._byNumListCache.get(p) || []).forEach(tryPush);
        });
        return result;
    }

    function pickThreadFromBundle(bundle, number, voyageCode) {
        if (!isStopsBundleV1(bundle)) return null;
        const byId = bundle.threadsByScheduleId || bundle.byScheduleId || {};
        const byNum = bundle.threadsByTrainNumber || bundle.trains || {};
        const code = String(voyageCode || '').trim();
        if (code && byId[code]) {
            const hit = byId[code];
            if (!isOppositeSlashTrainNumber(number, hit?.trainNumber || hit?.number)) {
                return { ...hit };
            }
        }
        const candidates = trainNumberCandidates(number);
        for (const num of candidates) {
            if (num && num !== fallbackTrainNumber(number) && byNum[num]) {
                const rawEntry = byNum[num];
                const hit = Array.isArray(rawEntry) ? rawEntry[0] : rawEntry;
                if (hit && !isOppositeSlashTrainNumber(number, hit?.trainNumber || hit?.number || num)) {
                    return { ...hit };
                }
            }
        }
        // Fallback: если в бандле ключ со слэшем (напр. 6848/6847), а ищем часть (6847)
        const partSet = new Set(extractUniqueTrainPartNumbers(number));
        if (partSet.size) {
            for (const [key, val] of Object.entries(byNum)) {
                if (!key || !key.includes('/')) continue;
                if (isOppositeSlashTrainNumber(number, key) || isOppositeSlashTrainNumber(number, val?.trainNumber || val?.number)) {
                    continue;
                }
                const keyParts = extractUniqueTrainPartNumbers(key);
                if (keyParts.some((p) => partSet.has(p))) {
                    return { ...val };
                }
            }
        }
        const fallbackEntry = byNum[fallbackTrainNumber(number)];
        const fallbackHit = Array.isArray(fallbackEntry) ? fallbackEntry[0] : fallbackEntry;
        return fallbackHit ? { ...fallbackHit } : null;
    }

    function todayIsoLocal() {
        const d = new Date();
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, '0');
        const dd = String(d.getDate()).padStart(2, '0');
        return `${y}-${m}-${dd}`;
    }

    function armTrainsStopsSyncIndicator() {
        global.setCrewSyncIndicator?.(true, TRAINS_STOPS_SYNC_LABEL, TRAINS_STOPS_SYNC_KEY);
    }

    function releaseTrainsStopsSyncIndicator() {
        global.setCrewSyncIndicator?.(false, '', TRAINS_STOPS_SYNC_KEY);
    }

    function clearTrainStopsMemForDay(day) {
        const prefix = `${String(day || '').trim().slice(0, 10)}|`;
        if (!prefix || prefix === '|') return;
        Object.keys(trainStopsMem).forEach((memKey) => {
            if (memKey.startsWith(prefix)) delete trainStopsMem[memKey];
        });
    }

    function invalidateDayBundleMemFromToday() {
        const today = todayIsoLocal();
        Object.keys(dayBundleMem).forEach((day) => {
            if (String(day).slice(0, 10) >= today) delete dayBundleMem[day];
        });
    }

    function applyStopsBundleToCaches(key, payload, oldBundle, contentChanged) {
        global.DaReferenceCache?.putStopsBundleByDay?.(key, payload);
        const storageKey = global.DaReferenceCache?.stopsBundleStorageKey?.(key);
        const record = (storageKey && global.DaReferenceCache?.getSync)
            ? global.DaReferenceCache.getSync(storageKey)
            : { ...payload, cachedAt: Date.now() };
        dayBundleMem[key] = record;
        if (contentChanged) {
            clearTrainStopsMemForDay(key);
            global.SheduleMaxSource?.markRouteDataUpdated?.();
            global.notifyStopsBundleRevalidated?.(key);
        }
    }

    async function resolveStopsBundleFromCaches(key) {
        if (isStopsBundleV1(dayBundleMem[key])) return dayBundleMem[key];
        if (!global.DaReferenceCache?.getStopsBundleByDay) return null;
        try {
            const cached = await global.DaReferenceCache.getStopsBundleByDay(key);
            if (isStopsBundleV1(cached)) {
                dayBundleMem[key] = cached;
                return cached;
            }
        } catch (_) { /* */ }
        return null;
    }

    function scheduleStopsBundleBackgroundRevalidate(key, oldBundle) {
        const online = typeof navigator === 'undefined' || navigator.onLine !== false;
        if (!online || dayBundleInflight[key] || dayStopsBundleRetryAt[key] > Date.now()) return;
        void fetchDayStopsBundleFromNetwork(key, {
            fresh: false,
            background: true,
            showSyncIndicator: true,
            oldBundle,
        });
    }

    async function loadDayStopsBundle(day, fresh) {
        const key = String(day || '').trim().slice(0, 10);
        if (!key || !stopsBundleStorageEnabled()) return null;
        if (fresh) {
            return fetchDayStopsBundleFromNetwork(key, {
                fresh: true,
                background: false,
                showSyncIndicator: true,
            });
        }
        const today = todayIsoLocal();
        const isPastDay = key < today;
        const cached = await resolveStopsBundleFromCaches(key);

        const retryAt = dayStopsBundleRetryAt[key];
        if (isPastDay && cached && !retryAt) return cached;

        if (isStopsBundleV1(cached)) {
            const cachedAt = Number(cached.cachedAt) || 0;
            const stale = Date.now() - cachedAt > STOPS_BUNDLE_SWR_MS;
            if (stale || retryAt) {
                scheduleStopsBundleBackgroundRevalidate(key, cached);
            }
            return cached;
        }

        if (dayBundleInflight[key]) return dayBundleInflight[key];
        if (retryAt > Date.now() || global.navigator?.onLine === false) return null;
        const loadMissingBundle = ({ signal } = {}) => fetchDayStopsBundleFromNetwork(key, {
            fresh: false,
            background: false,
            showSyncIndicator: true,
            signal,
        });
        if (global.DaLoad?.runBlockingSession) {
            return global.DaLoad.runBlockingSession({
                id: `stops-${key}`,
                title: 'Загрузка маршрута…',
                label: TRAINS_STOPS_SYNC_LABEL,
                offlineLabel: 'Открыть офлайн',
            }, loadMissingBundle);
        }
        return loadMissingBundle();
    }

    function stopsBundleUrls(day, fresh) {
        const path = stopsBundleObjectPath(day);
        if (!path) return [];
        const bust = fresh ? `?t=${Date.now()}` : '';
        const urls = [];
        const add = (u) => {
            if (u && !urls.includes(u)) urls.push(u);
        };
        const api = apiBaseUrl();
        const depot = activeDepotId();
        const apiUrl = api
            ? `${api}/api/stops_bundle?date=${encodeURIComponent(day)}&branch=${encodeURIComponent(depot)}${fresh ? `&t=${Date.now()}` : ''}`
            : '';
        const remoteUrl = remoteStorageEnabled() ? s3Url(`${path}${bust}`) : '';

        if (isLocalDevHost()) {
            add(`./${path}${bust}`);
            add(apiUrl);
            add(remoteUrl);
        } else {
            add(remoteUrl);
            add(apiUrl);
        }
        return urls;
    }

    function fetchDayStopsBundleFromNetwork(key, options = {}) {
        const opts = options && typeof options === 'object' ? options : {};
        const fresh = opts.fresh === true;
        const background = opts.background === true;
        const showSyncIndicator = opts.showSyncIndicator !== false;
        if (dayBundleInflight[key]) return dayBundleInflight[key];
        const urls = stopsBundleUrls(key, fresh);
        if (!urls.length) return resolveStopsBundleFromCaches(key);

        dayBundleInflight[key] = (async () => {
            let indicatorArmed = false;
            if (showSyncIndicator) {
                armTrainsStopsSyncIndicator();
                indicatorArmed = true;
            }
            try {
                let lastErr = null;
                for (const url of urls) {
                    try {
                        const payload = await readJson(url, BUNDLE_FETCH_TIMEOUT_MS, {
                            fresh: Boolean(fresh),
                            signal: opts.signal,
                        });
                        if (!isStopsBundleV1(payload)) {
                            global.DaClientDiag?.reportCritical?.("schedule", "invalid_response", url);
                            continue;
                        }
                        const oldBundle = opts.oldBundle || dayBundleMem[key]
                            || await global.DaReferenceCache?.getStopsBundleByDay?.(key);
                        const contentChanged = String(oldBundle?.updatedAt || oldBundle?.updated_at || '')
                            !== String(payload.updatedAt || payload.updated_at || '');
                        applyStopsBundleToCaches(key, payload, oldBundle, contentChanged);
                        delete dayStopsBundleRetryAt[key];
                        if (global.navigator?.onLine !== false) global.confirmNetworkOnline?.();
                        return dayBundleMem[key] || payload;
                    } catch (err) {
                        if (err?.name === 'AbortError') throw err;
                        lastErr = err;
                    }
                }
                dayStopsBundleRetryAt[key] = Date.now() + STOPS_BUNDLE_RETRY_MS;
                if (!background && lastErr?.code !== 'NOT_FOUND') {
                    console.warn('[shedule-max] day bundle miss', key, lastErr?.code || lastErr?.message || 'INVALID_BUNDLE');
                }
                return resolveStopsBundleFromCaches(key);
            } catch (err) {
                if (err?.name !== 'AbortError') throw err;
                return null;
            } finally {
                if (indicatorArmed) releaseTrainsStopsSyncIndicator();
            }
        })().finally(() => {
            delete dayBundleInflight[key];
        });
        return dayBundleInflight[key];
    }

    function isDayStopsBundleUnavailable(day) {
        const key = String(day || '').trim().slice(0, 10);
        return dayStopsBundleRetryAt[key] > Date.now() && !isStopsBundleV1(dayBundleMem[key]);
    }

    async function dayStopsBundleAvailable(day, fresh) {
        const bundle = await loadDayStopsBundle(day, fresh);
        return Boolean(bundle);
    }

    async function loadTrainStopsFromDayBundle(day, number, uid, fresh) {
        const bundle = await loadDayStopsBundle(day, fresh);
        const slice = pickThreadFromBundle(bundle, number, uid);
        if (!slice || !stopPayloadFresh(slice)) return null;
        return slice;
    }

    function datedStopFetchUrl(date, trainNumber, fresh) {
        const path = datedStopObjectPath(date, trainNumber);
        if (!path) return '';
        if (!remoteStorageEnabled()) return '';
        const bust = fresh ? `?t=${Date.now()}` : '';
        return s3Url(`${path}${bust}`);
    }

    function stopFilePath(uid) {
        const id = String(uid || '').trim();
        return id ? `data/cache_stops/stop_${id}.json?${revQuery()}` : '';
    }

    function s3Url(path) {
        const raw = String(path || '').replace(/^\//, '');
        const qIdx = raw.indexOf('?');
        const pathOnly = qIdx >= 0 ? raw.slice(0, qIdx) : raw;
        const query = qIdx >= 0 ? raw.slice(qIdx) : '';
        const mirrorActive = Boolean(
            global.DaCrewApi?.useCrewDataMirror?.() && global.DaCrewApi?.hasValidJwt?.(),
        );
        if (mirrorActive) {
            const crew = global.DaCrewApi.dataMirrorUrlForRel(pathOnly, query);
            if (crew) return crew;
            return '';
        }
        if (!useDirectS3()) return '';
        return `${s3Base()}/${raw}`;
    }

    function stopResourceUrl(objectPath) {
        const path = String(objectPath || '').replace(/^\//, '');
        if (!path || !remoteStorageEnabled()) return '';
        const withRev = path.includes('?') ? path : `${path}?${revQuery()}`;
        return s3Url(withRev);
    }

    function clockHms(value) {
        const match = String(value || '').trim().match(/(\d{1,2}):(\d{2})(?::(\d{2}))?/);
        if (!match) return '';
        const hour = String(Number(match[1])).padStart(2, '0');
        return `${hour}:${match[2]}:${match[3] || '00'}`;
    }

    function clockToSeconds(value) {
        const match = String(value || '').trim().match(/(\d{1,2}):(\d{2})(?::(\d{2}))?/);
        if (!match) return null;
        return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3] || 0);
    }

    function expandRepeatedHalt(arr, dep, { skip, first, last } = {}) {
        const arrival = clockHms(arr);
        const departure = clockHms(dep);
        if (skip || first || last || !arrival || !departure) {
            return { arr: arrival, dep: departure, seconds: 0 };
        }
        const start = clockToSeconds(arrival);
        const end = clockToSeconds(departure);
        if (start == null || end == null) {
            return { arr: arrival, dep: departure, seconds: 0 };
        }
        if (start === end) {
            return { arr: arrival, dep: departure, seconds: 0 };
        }
        let seconds = end - start;
        if (seconds < 0) seconds += 24 * 3600;
        return { arr: arrival, dep: departure, seconds };
    }

    function clockToIso(_date, clock) {
        return clockHms(clock);
    }

    function isSkipStop(stop, index, total) {
        if (!stop) return true;
        if (stop.skip || stop.isPass || stop.pass || stop.is_stop === false) return true;
        const first = Number(index) === 0;
        const last = Number(total) > 1 && Number(index) === Number(total) - 1;
        if (first || last) return false;
        return !String(stop.arr || '').trim() && !String(stop.dep || '').trim();
    }

    function mapBoardTrain(train, date, direction) {
        const number = String(train?.trainNumber || '').trim();
        const uid = String(train?.voyageCode || train?.scheduleId || number).trim();
        const dep = clockHms(train?.depTime || train?.departure || train?.departure_time || train?.segDep);
        const arr = clockHms(train?.arrTime || train?.arrival || train?.arrival_time || train?.segArr);
        const express = /экспресс|рэкс/i.test(String(train?.serviceType || train?.category || ''));
        const rawStops = Array.isArray(train?.stops) ? train.stops : [];
        const alreadyMapped = rawStops.length && rawStops[0]?.station;
        const mappedTrip = rawStops.length && !alreadyMapped
            ? mapStops(train, number, date)
            : null;
        return {
            thread: {
                uid,
                number,
                title: String(train?.route || ''),
                transport_type: 'suburban',
                express_type: express ? 'express' : null,
            },
            departure: dep || mappedTrip?.departure || '',
            arrival: arr || mappedTrip?.arrival || '',
            depTime: dep || mappedTrip?.depTime || '',
            arrTime: arr || mappedTrip?.arrTime || '',
            stops: alreadyMapped ? rawStops : (mappedTrip?.stops || undefined),
            days: null,
            except_days: null,
            is_fuzzy: false,
            _sheduleMax: {
                date,
                direction,
                voyageCode: String(train?.voyageCode || uid).trim(),
                scheduleId: String(train?.scheduleId || '').trim(),
                trainNumber: number,
            },
        };
    }

    function mapStops(payload, trainNumber, date) {
        const raw = Array.isArray(payload?.stops) ? payload.stops : [];
        const stops = raw.map((stop, index) => {
            const skipped = isSkipStop(stop, index, raw.length);
            const title = String(stop?.name || 'Станция');
            const expanded = expandRepeatedHalt(stop?.arr || stop?.arrival, stop?.dep || stop?.departure, {
                skip: skipped,
                first: index === 0,
                last: raw.length > 1 && index === raw.length - 1,
            });
            const givenSec = Number(stop?.stop_seconds);
            const stopSeconds = Number.isFinite(givenSec) && givenSec > 0 ? givenSec : expanded.seconds;
            return {
                station: {
                    title,
                    code: String(stop?.nnst || stop?.stationId || ''),
                },
                arrival: expanded.arr || null,
                departure: expanded.dep || null,
                stop_time: stopSeconds,
                stop_seconds: stopSeconds,
                dwell: stop?.dwell || '',
                skip: skipped,
                is_stop: !skipped,
                timeEstimated: false,
            };
        });
        const halts = stops.filter((stop) => !stop.skip);
        const first = halts[0] || stops[0];
        const last = halts[halts.length - 1] || stops[stops.length - 1];
        const departureTime = clockHms(payload?.depTime) || clockHms(first?.departure);
        const arrivalTime = clockHms(payload?.arrTime) || clockHms(last?.arrival);
        let durationMins = null;
        const depParts = departureTime.split(':').map(Number);
        const arrParts = arrivalTime.split(':').map(Number);
        if (depParts.length >= 2 && arrParts.length >= 2) {
            const dMin = depParts[0] * 60 + depParts[1];
            const aMin = arrParts[0] * 60 + arrParts[1];
            durationMins = aMin >= dMin ? aMin - dMin : aMin + 1440 - dMin;
        }
        const origin = first?.station?.title || '';
        const dest = last?.station?.title || '';
        const trip = {
            number: String(payload?.trainNumber || trainNumber || ''),
            uid: String(payload?.voyageCode || payload?.scheduleId || ''),
            title: payload?.route || (origin && dest ? `${origin} — ${dest}` : ''),
            transport_type: /экспресс/i.test(String(payload?.serviceType || payload?.category || '')) ? 'РЭКС / Экспресс' : 'Пригородный',
            departure: departureTime,
            arrival: arrivalTime,
            depTime: departureTime,
            arrTime: arrivalTime,
            duration: durationMins,
            stops,
            scheduleDate: date,
            serviceDays: null,
            source: 'shedule-max',
        };
        return trip;
    }

    async function openDayCache() {
        if (!global.caches?.open) return null;
        try {
            return await global.caches.open(dayCacheName());
        } catch {
            return null;
        }
    }

    function openDayIdb() {
        if (!global.indexedDB) return Promise.resolve(null);
        return new Promise((resolve) => {
            try {
                const req = global.indexedDB.open(dayIdbName(), 1);
                req.onupgradeneeded = () => {
                    if (!req.result.objectStoreNames.contains('day')) {
                        req.result.createObjectStore('day');
                    }
                };
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => resolve(null);
            } catch {
                resolve(null);
            }
        });
    }

    async function idbGetJson(url) {
        const db = await openDayIdb();
        if (!db) return null;
        return new Promise((resolve) => {
            try {
                const tx = db.transaction('day', 'readonly');
                const req = tx.objectStore('day').get(url);
                req.onsuccess = () => resolve(req.result || null);
                req.onerror = () => resolve(null);
            } catch {
                resolve(null);
            }
        });
    }

    async function idbPutJson(url, payload) {
        const db = await openDayIdb();
        if (!db || !payload) return;
        return new Promise((resolve) => {
            try {
                const tx = db.transaction('day', 'readwrite');
                tx.objectStore('day').put(payload, url);
                tx.oncomplete = () => resolve();
                tx.onerror = () => resolve();
            } catch {
                resolve();
            }
        });
    }

    async function readCachedJson(url) {
        const cache = await openDayCache();
        if (cache) {
            try {
                const hit = await cache.match(url);
                if (hit?.ok) return await hit.json();
            } catch {
                /* fall through to IDB */
            }
        }
        return idbGetJson(url);
    }

    async function writeCachedResponse(url, response, payload) {
        if (payload) void idbPutJson(url, payload);
        const cache = await openDayCache();
        if (!cache || !response) return;
        try {
            await cache.put(url, response);
        } catch {
            /* quota / private mode */
        }
    }

    function withCacheBust(url, fresh) {
        if (!fresh) return url;
        const sep = String(url).includes('?') ? '&' : '?';
        return `${url}${sep}_t=${Date.now()}`;
    }

    async function readJson(url, timeoutMs = FETCH_TIMEOUT_MS, options = {}) {
        const fresh = options.fresh === true;
        const controller = new AbortController();
        const externalSignal = options.signal;
        let timedOut = false;
        const forwardAbort = () => controller.abort(externalSignal?.reason);
        if (externalSignal?.aborted) forwardAbort();
        else externalSignal?.addEventListener?.('abort', forwardAbort, { once: true });
        const timer = global.setTimeout(() => {
            timedOut = true;
            controller.abort();
        }, timeoutMs);
        let res;
        const fetchFn = global.AppDataSource?.fetchResource || fetch;
        try {
            res = await fetchFn(withCacheBust(url, fresh), {
                signal: controller.signal,
                cache: fresh ? 'no-store' : 'default',
                timeoutMs,
            });
        } catch (err) {
            if (externalSignal?.aborted && !timedOut) throw err;
            if (err?.name === 'AbortError' && !timedOut) throw err;
            const kind = timedOut || err?.code === 'TIMEOUT' ? 'timeout' : 'network';
            global.DaClientDiag?.reportCritical?.('schedule', kind, url);
            const fail = new Error(
                err?.name === 'AbortError'
                    ? 'Превышено время ожидания расписания'
                    : 'Не удалось связаться с хранилищем расписания'
            );
            fail.cause = err;
            fail.code = err?.name === 'AbortError' ? 'TIMEOUT' : 'FETCH_FAILED';
            throw fail;
        } finally {
            global.clearTimeout(timer);
            externalSignal?.removeEventListener?.('abort', forwardAbort);
        }
        if (!res.ok) global.DaClientDiag?.reportCritical?.("schedule", "http", url, res.status);
        if (res.status === 404) {
            const miss = new Error('Файл расписания ещё не создан');
            miss.code = 'NOT_FOUND';
            miss.status = 404;
            throw miss;
        }
        if (!res.ok) {
            const fail = new Error(`Расписание недоступно (HTTP ${res.status})`);
            fail.code = 'FETCH_FAILED';
            throw fail;
        }
        let payload = null;
        try {
            payload = await res.clone().json();
        } catch {
            payload = null;
        }
        if (!payload) {
            global.DaClientDiag?.reportCritical?.("schedule", "invalid_response", url, res.status);
            const fail = new Error('Некорректный JSON расписания');
            fail.code = 'FETCH_FAILED';
            throw fail;
        }
        if (options.validate && !options.validate(payload)) {
            global.DaClientDiag?.reportCritical?.("schedule", "invalid_response", url, res.status);
            const fail = new Error('В файле табло нет поездов');
            fail.code = 'EMPTY_BOARD';
            throw fail;
        }
        if (!fresh || options.cacheResult) {
            void writeCachedResponse(url, res, payload);
        }
        return payload;
    }

    function trainsFromBoardPayload(payload, direction) {
        if (!payload) return [];
        const trains = payload.trains || payload[direction] || [];
        return Array.isArray(trains)
            ? trains.filter((train) => /^\d+(?:\s*\/\s*\d+)*$/.test(String(train?.trainNumber || '').trim()))
            : [];
    }

    function hasBoardTrains(payload) {
        return DIRS.some((direction) => trainsFromBoardPayload(payload, direction).length);
    }

    async function readBoardPayload(url, options = {}) {
        const forceRefresh = options.forceRefresh === true;
        if (!url) return null;
        if (!forceRefresh) {
            const cached = await readCachedJson(url);
            if (hasBoardTrains(cached)) return cached;
        }
        let request = boardRequests.get(url);
        if (!request) {
            request = readJson(url, BOARD_FETCH_TIMEOUT_MS, {
                fresh: forceRefresh,
                signal: options.signal,
                validate: hasBoardTrains,
                cacheResult: options.cacheResult,
            }).finally(() => boardRequests.delete(url));
            boardRequests.set(url, request);
        }
        const payload = await request;
        if (global.navigator?.onLine !== false) {
            global.confirmNetworkOnline?.();
        }
        return payload;
    }

    function mapBoardTrains(payload, date, direction) {
        const trains = trainsFromBoardPayload(payload, direction);
        if (!trains.length) return null;
        return trains.map((train) => mapBoardTrain(train, date, direction));
    }

    async function fetchBoardFromS3(date, direction, errors, options = {}) {
        if (!remoteStorageEnabled()) return null;
        const path = scheduleObjectPath(date);
        try {
            const url = s3Url(path);
            const payload = await readBoardPayload(url, options);
            return mapBoardTrains(payload, date, direction);
        } catch (err) {
            errors.push(normalizeStopLoadError(err));
        }
        return null;
    }

    async function fetchBoardDirection(date, direction, errors, options = {}) {
        return fetchBoardFromS3(date, direction, errors, options);
    }

    async function fetchYaroslavlBoard(date, options = {}) {
        const relPath = scheduleObjectPath(date);
        const url = remoteStorageEnabled()
            ? s3Url(relPath)
            : (isLocalDevHost() ? `./${relPath}` : '');
        if (!url) {
            global.DaClientDiag?.reportCritical?.("schedule", "unavailable");
            throw new Error(`Табло ${date} недоступно`);
        }
        const forceRefresh = options.forceRefresh === true;
        const toSchedule = (payload) => mergeBoardTrainLists(
            DIRS.map((direction) => mapBoardTrains(payload, date, direction)),
        );
        const cached = forceRefresh ? null : await readCachedJson(url);
        if (hasBoardTrains(cached)) {
            armTrainsStopsSyncIndicator();
            void readBoardPayload(url, { forceRefresh: true, cacheResult: true })
                .then((payload) => options.onBoardUpdated?.(toSchedule(payload)))
                .catch((err) => {
                    console.warn('[shedule-max] background board refresh failed:', date, err);
                })
                .finally(releaseTrainsStopsSyncIndicator);
            return toSchedule(cached);
        }

        const loadBoard = ({ signal } = {}) => readBoardPayload(url, {
            forceRefresh: true,
            signal,
            cacheResult: !forceRefresh,
        });
        const load = blockingBoardQueue.then(() => global.DaLoad?.runBlockingSession
            ? global.DaLoad.runBlockingSession({
                id: `board-${date}`,
                title: 'Загрузка табло…',
                label: TRAINS_STOPS_SYNC_LABEL,
                offlineLabel: 'Открыть офлайн',
            }, loadBoard)
            : loadBoard());
        blockingBoardQueue = load.catch(() => {});
        return toSchedule(await load);
    }

    function mergeBoardTrainLists(payloadTrains) {
        const schedule = [];
        const seen = new Set();
        (payloadTrains || []).forEach((trains) => {
            (trains || []).forEach((item) => {
                const key = `${item.thread?.number || ''}@${item.thread?.uid || ''}@${item.departure || ''}`;
                if (seen.has(key)) return;
                seen.add(key);
                schedule.push(item);
            });
        });
        return schedule;
    }

    function isTripPayload(value) {
        return Boolean(value && typeof value === 'object' && !Array.isArray(value)
            && (Array.isArray(value.stops) || value.trainNumber || value.voyageCode || value.depTime));
    }

    function tripMatches(trip, number, uid) {
        if (!isTripPayload(trip)) return false;
        const trainNumber = String(trip.trainNumber || trip.number || '').trim();
        const voyage = String(trip.voyageCode || '').trim();
        const scheduleId = String(trip.scheduleId || '').trim();
        if (number && trainNumber && isOppositeSlashTrainNumber(number, trainNumber)) return false;
        if (uid && (voyage === uid || scheduleId === uid || trainNumber === uid)) return true;
        if (number && trainNumber === number) return true;
        if (number && trainNumber) {
            const targetParts = extractUniqueTrainPartNumbers(number);
            const tripParts = extractUniqueTrainPartNumbers(trainNumber);
            if (targetParts.length && tripParts.length && targetParts.some((p) => tripParts.includes(p))) {
                return true;
            }
        }
        return false;
    }

    function pickTripFromDayDoc(doc, number, uid) {
        if (!doc || typeof doc !== 'object') return null;
        if (Array.isArray(doc.stops) && (tripMatches(doc, number, uid) || !doc.trainNumber)) {
            return doc;
        }
        const keyed = (number && doc[number]) || (uid && (doc[uid] || doc[String(uid)]));
        if (isTripPayload(keyed) && (tripMatches(keyed, number, uid) || (!uid && number && String(keyed.trainNumber || number) === number))) {
            return keyed;
        }
        const lists = [];
        if (Array.isArray(doc)) lists.push(doc);
        ['trains', 'items', 'trips', 'data'].forEach((key) => {
            if (Array.isArray(doc[key])) lists.push(doc[key]);
        });
        for (const list of lists) {
            const hit = list.find((trip) => tripMatches(trip, number, uid));
            if (hit) return hit;
        }
        for (const value of Object.values(doc)) {
            if (tripMatches(value, number, uid)) return value;
        }
        return null;
    }

    async function loadDayStopsDoc(date) {
        const day = String(date || '').trim();
        if (!day) return null;
        if (Object.prototype.hasOwnProperty.call(dayStopsCache, day)) {
            return dayStopsCache[day];
        }
        if (dayStopsInflight[day]) return dayStopsInflight[day];
        const url = s3Url(dayStopsPath(day));
        dayStopsInflight[day] = (async () => {
            try {
                const cached = await readCachedJson(url);
                if (cached) {
                    dayStopsCache[day] = cached;
                    return cached;
                }
                const payload = await readJson(url, FETCH_TIMEOUT_MS);
                dayStopsCache[day] = payload;
                return payload;
            } catch {
                dayStopsCache[day] = null;
                return null;
            }
        })();
        try {
            return await dayStopsInflight[day];
        } finally {
            delete dayStopsInflight[day];
        }
    }

    function threadLookupKeys(trainData) {
        const number = String(trainData?.thread?.number || trainData?.number || trainData?._sheduleMax?.trainNumber || '').trim();
        const uid = String(
            trainData?._sheduleMax?.voyageCode
            || trainData?.thread?.uid
            || trainData?._sheduleMax?.scheduleId
            || ''
        ).trim();
        return { number, uid };
    }

    function threadFromPayload(payload, number, date) {
        if (!payload) return null;
        const raw = Array.isArray(payload.stops) ? payload.stops : [];
        if (!raw.length) return mapStops(payload, number, date);
        const cppkShape = raw[0]?.name && !raw[0]?.station?.title;
        if (cppkShape || raw.some((stop) => stop?.arr || stop?.dep)) {
            return mapStops(payload, number, date);
        }
        if (raw[0]?.station && stopsPayloadHasMiddleClocks(payload)) {
            return {
                ...payload,
                number: payload.number || payload.trainNumber || number,
                stops: raw,
            };
        }
        if (raw.some((stop) => stop?.arr || stop?.dep)) {
            const normalized = {
                ...payload,
                stops: raw.map((stop) => ({
                    ...stop,
                    name: stop.name || stop.station?.title || '',
                })),
            };
            return mapStops(normalized, number, date);
        }
        return mapStops(payload, number, date);
    }

    function lookupStopsByTrain(date, trainNumber, uid = '') {
        const day = String(date || '').trim();
        const candidates = trainNumberCandidates(trainNumber);
        if (!day || !candidates.length) return null;
        const cleanUid = String(uid || '').trim();
        if (cleanUid && isStopsBundleV1(dayBundleMem[day])) {
            const byId = dayBundleMem[day].threadsByScheduleId || dayBundleMem[day].byScheduleId || {};
            const direct = byId[cleanUid];
            if (
                direct
                && stopPayloadFresh(direct)
                && stopPayloadMatchesDate(direct, day)
                && !isOppositeSlashTrainNumber(trainNumber, direct?.trainNumber || direct?.number)
            ) {
                return threadFromPayload({ ...direct }, candidates[0] || trainNumber, day);
            }
        }
        for (const number of candidates) {
            let mem = trainStopsMem[trainStopsKey(day, number)];
            if (!mem || !stopPayloadMatchesDate(mem, day)) {
                mem = readRouteStopFromDevice(day, number);
                if (mem) trainStopsMem[trainStopsKey(day, number)] = mem;
            }
            if ((!mem || !stopPayloadMatchesDate(mem, day)) && isStopsBundleV1(dayBundleMem[day])) {
                const slice = pickThreadFromBundle(dayBundleMem[day], number, uid);
                if (stopPayloadFresh(slice) && stopPayloadMatchesDate(slice, day)) {
                    mem = rememberStopsPayload(trainStopsKey(day, number), '', slice);
                }
            }
            if (mem && stopPayloadMatchesDate(mem, day) && !isOppositeSlashTrainNumber(trainNumber, mem.trainNumber || mem.number)) {
                return threadFromPayload(mem, number, day);
            }
        }
        return null;
    }

    function lookupAllStopsByTrain(date, trainNumber) {
        const day = String(date || '').trim();
        const candidates = trainNumberCandidates(trainNumber);
        if (!day || !candidates.length) return [];
        if (isStopsBundleV1(dayBundleMem[day])) {
            const rawMatches = collectThreadsFromBundle(dayBundleMem[day], trainNumber);
            const mapped = [];
            for (const item of rawMatches) {
                if (!stopPayloadFresh(item) || !stopPayloadMatchesDate(item, day)) continue;
                const thr = threadFromPayload(item, candidates[0] || trainNumber, day);
                if (thr) mapped.push(thr);
            }
            if (mapped.length) return mapped;
        }
        const single = lookupStopsByTrain(day, trainNumber, '');
        return single ? [single] : [];
    }

    function lookupThreadSync(trainData, date) {
        const day = String(date || '').trim();
        if (!day) return null;
        const { number, uid } = threadLookupKeys(trainData);
        const byNumber = lookupStopsByTrain(day, number, uid);
        if (byNumber) return byNumber;
        const mem = trainStopsMem[trainStopsKey(day, number)];
        if (mem && stopPayloadMatchesDate(mem, day)) return threadFromPayload(mem, number, date);
        return null;
    }

    function rememberStopsPayload(key, url, payload) {
        if (!payload || !Array.isArray(payload.stops) || !payload.stops.length) return null;
        trainStopsMem[key] = payload;
        const parts = String(key || '').split('|');
        if (parts.length === 2) {
            writeRouteStopToDevice(parts[0], parts[1], payload);
        }
        return payload;
    }

    function assertStopPayloadUsable(payload) {
        if (!payload || !Array.isArray(payload.stops) || !payload.stops.length) {
            const err = new Error('В ответе нет остановок');
            err.code = 'EMPTY_STOPS';
            throw err;
        }
        if (!stopPayloadFresh(payload)) {
            const err = new Error('В ответе нет остановок');
            err.code = 'EMPTY_STOPS';
            throw err;
        }
        return payload;
    }

    async function readStopPayloadFromUrl(url, fresh) {
        if (!url) return null;
        if (!fresh) {
            const cached = await readCachedJson(url);
            if (cached && stopPayloadFresh(cached)) return cached;
        }
        try {
            const payload = await readJson(url, FETCH_TIMEOUT_MS, { fresh: Boolean(fresh) });
            return stopPayloadFresh(payload) ? payload : null;
        } catch {
            return null;
        }
    }

    async function loadTrainStops(date, number, uid, direction = 'from_moscow', options = {}) {
        const key = trainStopsKey(date, number);
        if (!key) {
            const err = new Error('Нет даты или номера поезда');
            err.code = 'INVALID_ARGS';
            if (options.bypassCache === true) throw err;
            return null;
        }
        const bypassCache = options.bypassCache === true;
        const fresh = options.fresh === true || bypassCache;
        const day = String(date || '').trim().slice(0, 10);
        const num = normalizeTrainKey(number);
        const candidates = trainNumberCandidates(number);

        if (trainStopsMem[key] && !fresh) {
            if (stopsPayloadHasMiddleClocks(trainStopsMem[key])) {
                return trainStopsMem[key];
            }
            delete trainStopsMem[key];
        } else if (!fresh) {
            for (const cand of candidates) {
                const candKey = trainStopsKey(day, cand);
                const memHit = trainStopsMem[candKey];
                if (memHit && stopsPayloadHasMiddleClocks(memHit) && stopPayloadMatchesDate(memHit, day)) {
                    trainStopsMem[key] = memHit;
                    return memHit;
                }
                const offline = readRouteStopFromDevice(day, cand);
                if (offline && stopsPayloadHasMiddleClocks(offline) && stopPayloadMatchesDate(offline, day)) {
                    trainStopsMem[key] = offline;
                    trainStopsMem[candKey] = offline;
                    return offline;
                }
            }
        }

        const tryStore = (payload) => {
            if (!stopPayloadFresh(payload)) return null;
            if (!stopPayloadMatchesDate(payload, day)) return null;
            return rememberStopsPayload(key, '', payload);
        };

        if (!stopsBundleStorageEnabled()) {
            const err = new Error('S3 не настроен для ниток');
            err.code = 'NO_S3';
            if (bypassCache) throw err;
            return readRouteStopFromDevice(day, num);
        }

        const storeFromBundle = async () => {
            const fromBundle = await loadTrainStopsFromDayBundle(day, number, uid, fresh || bypassCache);
            if (!fromBundle) return null;
            const stored = tryStore(fromBundle);
            const resolvedNum = normalizeTrainKey(fromBundle.trainNumber || '');
            if (stored && resolvedNum && resolvedNum !== num) {
                const resolvedKey = trainStopsKey(day, resolvedNum);
                if (resolvedKey) rememberStopsPayload(resolvedKey, '', fromBundle);
            }
            if (stored) markRouteDataUpdated();
            return stored;
        };

        const bundleStored = await storeFromBundle();
        if (bundleStored) return bundleStored;

        if (bypassCache && !isDayStopsBundleUnavailable(day)) {
            const err = new Error(`Поезд ${num} не найден на сервере (${day})`);
            err.code = 'NOT_FOUND';
            throw err;
        }
        return null;
    }

    async function hydrateDayStopsCacheOnly(_date) {
        return null;
    }

    async function fetchThread(trainData, date) {
        const sync = lookupThreadSync(trainData, date);
        if (sync) return sync;
        const { number, uid } = threadLookupKeys(trainData);
        const payload = await loadTrainStops(date, number, uid, 'from_moscow', {});
        if (!payload) return null;
        return threadFromPayload(payload, number, date);
    }

    async function deleteIndexedDbSchedule() {
        if (!global.indexedDB) return;
        await new Promise((resolve) => {
            try {
                const req = global.indexedDB.deleteDatabase(dayIdbName());
                req.onsuccess = () => resolve();
                req.onerror = () => resolve();
                req.onblocked = () => resolve();
            } catch {
                resolve();
            }
        });
    }

    function wipeInMemoryScheduleCaches() {
        Object.keys(dayStopsCache).forEach((k) => { delete dayStopsCache[k]; });
        Object.keys(dayStopsInflight).forEach((k) => { delete dayStopsInflight[k]; });
        Object.keys(trainStopsMem).forEach((k) => { delete trainStopsMem[k]; });
        Object.keys(dayBundleMem).forEach((k) => { delete dayBundleMem[k]; });
        Object.keys(dayBundleInflight).forEach((k) => { delete dayBundleInflight[k]; });
        Object.keys(dayStopsBundleRetryAt).forEach((k) => { delete dayStopsBundleRetryAt[k]; });
    }

    async function clearCacheStopsFromCacheStorage() {
        if (!global.caches?.keys) return;
        try {
            const names = await global.caches.keys();
            for (const name of names) {
                const cache = await global.caches.open(name);
                const requests = await cache.keys();
                await Promise.all(requests
                    .filter((req) => /cache_stops/i.test(req.url))
                    .map((req) => cache.delete(req)));
            }
        } catch (err) {
            console.warn('[shedule-max] CacheStorage cache_stops clear failed', err);
        }
    }

    async function clearAllScheduleCachesFromStorage() {
        if (!global.caches?.keys) return;
        try {
            const names = await global.caches.keys();
            for (const name of names) {
                if (/shedulemax|da_shedule/i.test(name)) {
                    await global.caches.delete(name);
                    continue;
                }
                const cache = await global.caches.open(name);
                const requests = await cache.keys();
                await Promise.all(requests
                    .filter((req) => /cache_stops|cache_schedule|\/api\/v1\/data\//i.test(req.url))
                    .map((req) => cache.delete(req)));
            }
        } catch (err) {
            console.warn('[shedule-max] CacheStorage schedule clear failed', err);
        }
        try {
            await global.caches.delete(dayCacheName());
        } catch {
            /* ignore */
        }
    }

    /** Полный сброс кэша ниток и остановок (память + IDB + Cache Storage). */
    async function forceResetAllCaches() {
        wipeInMemoryScheduleCaches();
        await clearAllScheduleCachesFromStorage();
        await deleteIndexedDbSchedule();
    }

    async function clearShiftThreadCaches() {
        await forceResetAllCaches();
    }

    async function clearNetworkCaches() {
        await clearShiftThreadCaches();
        if (!global.caches?.keys) return;
        try {
            const names = await global.caches.keys();
            await Promise.all(names.filter((n) => /shedulemax/i.test(n))
                .map((n) => global.caches.delete(n)));
        } catch (err) {
            console.warn('[shedule-max] cache clear failed', err);
        }
    }

    global.SheduleMaxSource = {
        fetchYaroslavlBoard,
        fetchThread,
        lookupThreadSync,
        lookupStopsByTrain,
        lookupAllStopsByTrain,
        fallbackTrainNumber,
        loadTrainStops,
        dayStopsBundleAvailable,
        isDayStopsBundleUnavailable,
        stopsPayloadHasMiddleClocks,
        hydrateDayStopsCacheOnly,
        prefetchDayStops: hydrateDayStopsCacheOnly,
        clearRouteTrainStopsForShift,
        markRouteDataUpdated,
        getRouteDataUpdatedLabel,
        clearNetworkCaches,
        clearShiftThreadCaches: clearRouteTrainStopsForShift,
        forceResetAllCaches,
        wipeInMemoryScheduleCaches,
        expectedThreadRev,
        clockHms,
        clockToIso,
        enabled() {
            return remoteStorageEnabled();
        },
        invalidateDayBundleMemFromToday,
    };
})(window);
