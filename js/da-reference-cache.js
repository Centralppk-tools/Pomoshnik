/** Тяжёлые справочники: RAM (sync read) + IndexedDB (async write), без блокирующего localStorage. */
(function (global) {
    'use strict';

    const DB_NAME = 'da_reference_v1';
    const STORE = 'bundles';
    const WRITE_DEBOUNCE_MS = 350;
    /** Готовый кэш: нормализованные данные + индексы, без пересборки при чтении. */
    const PREPARED_SCHEMA = 2;
    const STOPS_BUNDLE_MAX = 7;
    const STOPS_BUNDLE_INDEX_KEY = '__stops_bundle_lru_v1';
    const STOPS_BUNDLE_KEY_PREFIX = 'stops_bundle_day_';
    const mem = Object.create(null);
    const writeTimers = Object.create(null);
    let bootstrapPromise = null;

    function activeDepotId() {
        const raw = global.AppDataSource?.activeDepotId?.()
            || global.DaAuthSession?.getStoredUser?.()?.depot_id
            || global.APP_CONFIG?.sheduleMax?.depotId
            || 'yaroslavl';
        return String(raw || 'yaroslavl').trim().toLowerCase() || 'yaroslavl';
    }

    function depotScopedKey(baseKey) {
        const key = String(baseKey || '').trim();
        if (!key) return '';
        const depot = activeDepotId();
        if (depot === 'yaroslavl') return key;
        if (key.endsWith(`__${depot}`)) return key;
        return `${key}__${depot}`;
    }

    function stopsBundleLruKey() {
        return depotScopedKey(STOPS_BUNDLE_INDEX_KEY);
    }

    function stopsBundleStorageKey(day) {
        const d = String(day || '').trim().slice(0, 10);
        return d ? depotScopedKey(`${STOPS_BUNDLE_KEY_PREFIX}${d}`) : '';
    }

    function isOnDemandRefKey(key) {
        const k = String(key || '');
        const base = k.replace(/__[a-z0-9_-]+$/i, '');
        if (DEFERRED_IDB_KEYS.has(k) || DEFERRED_IDB_KEYS.has(base)) return true;
        return k.startsWith(STOPS_BUNDLE_KEY_PREFIX) || k.startsWith(STOPS_BUNDLE_INDEX_KEY);
    }

    async function hydrateKeyFromIdb(key) {
        if (!key) return null;
        if (mem[key] != null) return mem[key];
        if (!global.indexedDB) return null;
        try {
            const val = await idbGet(key);
            if (val != null) mem[key] = val;
            return val ?? null;
        } catch (err) {
            console.warn('[ref-cache] hydrate key', key, err);
            return null;
        }
    }

    const LEGACY_LS_KEYS = [
        'cppk_spr_cache_v2',
        'cppk_trains_local_cache',
        'cppk_calendar_local_routes',
        'cppk_shift_templates_bundle',
    ];

    const DEFERRED_IDB_KEYS = new Set([
        'cppk_spr_cache_v2',
        'cppk_trains_local_cache',
    ]);

    function openDb() {
        return new Promise((resolve, reject) => {
            if (!global.indexedDB) {
                reject(new Error('indexeddb_unavailable'));
                return;
            }
            const req = global.indexedDB.open(DB_NAME, 1);
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains(STORE)) {
                    db.createObjectStore(STORE);
                }
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
    }

    function idbGet(key) {
        return openDb().then((db) => new Promise((resolve, reject) => {
            const tx = db.transaction(STORE, 'readonly');
            const req = tx.objectStore(STORE).get(key);
            req.onsuccess = () => {
                db.close();
                resolve(req.result ?? null);
            };
            req.onerror = () => {
                db.close();
                reject(req.error);
            };
        }));
    }

    function idbPut(key, value) {
        return openDb().then((db) => new Promise((resolve, reject) => {
            const tx = db.transaction(STORE, 'readwrite');
            tx.objectStore(STORE).put(value, key);
            tx.oncomplete = () => {
                db.close();
                resolve();
            };
            tx.onerror = () => {
                db.close();
                reject(tx.error);
            };
        }));
    }

    function hydrateLegacyLocalStorage() {
        LEGACY_LS_KEYS.forEach((key) => {
            if (mem[key] != null) return;
            try {
                const raw = global.localStorage.getItem(key);
                if (!raw) return;
                mem[key] = JSON.parse(raw);
            } catch (err) {
                console.warn('[ref-cache] legacy parse', key, err);
            }
        });
    }

    function getSync(key) {
        if (!key) return null;
        if (mem[key] != null) return mem[key];
        hydrateLegacyLocalStorage();
        return mem[key] ?? null;
    }

    function putSync(key, data) {
        if (!key || data == null) return;
        mem[key] = data;
        if (!global.indexedDB) return;
        clearTimeout(writeTimers[key]);
        writeTimers[key] = global.setTimeout(() => {
            writeTimers[key] = null;
            void idbPut(key, data).catch((err) => {
                console.warn('[ref-cache] idb put', key, err);
            });
        }, WRITE_DEBOUNCE_MS);
    }

    function deleteSync(key) {
        if (!key) return;
        delete mem[key];
        if (!global.indexedDB) return;
        clearTimeout(writeTimers[key]);
        writeTimers[key] = null;
        void openDb().then((db) => new Promise((resolve, reject) => {
            const tx = db.transaction(STORE, 'readwrite');
            tx.objectStore(STORE).delete(key);
            tx.oncomplete = () => {
                db.close();
                resolve();
            };
            tx.onerror = () => {
                db.close();
                reject(tx.error);
            };
        })).catch((err) => {
            console.warn('[ref-cache] idb delete', key, err);
        });
    }

    function touchStopsBundleLru(day) {
        const key = stopsBundleStorageKey(day);
        if (!key) return;
        const lruKey = stopsBundleLruKey();
        let idx = getSync(lruKey);
        if (!idx || typeof idx !== 'object') idx = { days: [] };
        const days = (Array.isArray(idx.days) ? idx.days : []).filter((d) => d !== day);
        days.unshift(day);
        while (days.length > STOPS_BUNDLE_MAX) {
            const evict = days.pop();
            const evictKey = stopsBundleStorageKey(evict);
            if (evictKey) deleteSync(evictKey);
        }
        putSync(lruKey, { days });
    }

    async function getStopsBundleByDay(day) {
        const key = stopsBundleStorageKey(day);
        if (!key) return null;
        if (mem[key] != null) return mem[key];
        if (!global.indexedDB) return null;
        try {
            const val = await idbGet(key);
            if (val != null) mem[key] = val;
            return val ?? null;
        } catch (err) {
            console.warn('[ref-cache] stops bundle get', key, err);
            return null;
        }
    }

    function stopsBundleRecordFromPayload(payload, cachedAtMs) {
        if (!payload || typeof payload !== 'object') return null;
        const cachedAt = Number.isFinite(cachedAtMs) ? cachedAtMs : Date.now();
        const { cachedAt: _ignored, ...serverPart } = payload;
        return { ...serverPart, cachedAt };
    }

    function putStopsBundleByDay(day, payload) {
        const key = stopsBundleStorageKey(day);
        if (!key || payload == null) return;
        const cachedAtMs = Number.isFinite(payload.cachedAt) ? Number(payload.cachedAt) : undefined;
        const record = stopsBundleRecordFromPayload(payload, cachedAtMs);
        if (!record || record.format !== 'stops_bundle_v1') return;
        putSync(key, record);
        touchStopsBundleLru(day);
    }

    function todayIsoLocal() {
        const d = new Date();
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, '0');
        const dd = String(d.getDate()).padStart(2, '0');
        return `${y}-${m}-${dd}`;
    }

    async function listStopsBundleDayKeys() {
        if (!global.indexedDB) return [];
        try {
            const db = await openDb();
            const keys = await new Promise((resolve, reject) => {
                const tx = db.transaction(STORE, 'readonly');
                const req = tx.objectStore(STORE).getAllKeys();
                req.onsuccess = () => resolve(req.result || []);
                req.onerror = () => reject(req.error);
                tx.oncomplete = () => db.close();
            });
            return keys
                .map((k) => String(k || ''))
                .filter((k) => k.startsWith(STOPS_BUNDLE_KEY_PREFIX))
                .map((k) => k.slice(STOPS_BUNDLE_KEY_PREFIX.length));
        } catch (err) {
            console.warn('[ref-cache] stops bundle list keys', err);
            return [];
        }
    }

    async function invalidateStopsBundlesCachedAtFromToday() {
        const today = todayIsoLocal();
        const days = new Set();
        const lruKey = stopsBundleLruKey();
        const idx = getSync(lruKey);
        if (idx && Array.isArray(idx.days)) {
            idx.days.forEach((day) => {
                if (String(day || '').slice(0, 10) >= today) days.add(String(day).slice(0, 10));
            });
        }
        const idbDays = await listStopsBundleDayKeys();
        idbDays.forEach((day) => {
            if (day >= today) days.add(day);
        });
        const writes = [];
        for (const day of days) {
            const key = stopsBundleStorageKey(day);
            if (!key) continue;
            let rec = mem[key];
            if (rec == null) {
                try {
                    rec = await idbGet(key);
                } catch (_) { /* */ }
            }
            if (!rec || rec.format !== 'stops_bundle_v1') continue;
            const next = { ...rec, cachedAt: 0 };
            mem[key] = next;
            clearTimeout(writeTimers[key]);
            writeTimers[key] = null;
            writes.push(idbPut(key, next));
        }
        if (writes.length) {
            await Promise.all(writes);
        }
        global.SheduleMaxSource?.invalidateDayBundleMemFromToday?.();
        return writes.length;
    }

    async function bootstrap() {
        hydrateLegacyLocalStorage();
        if (!global.indexedDB) return;
        try {
            const db = await openDb();
            const keys = await new Promise((resolve, reject) => {
                const tx = db.transaction(STORE, 'readonly');
                const req = tx.objectStore(STORE).getAllKeys();
                req.onsuccess = () => resolve(req.result || []);
                req.onerror = () => reject(req.error);
                tx.oncomplete = () => db.close();
            });
            await Promise.all(keys.map(async (key) => {
                if (isOnDemandRefKey(key)) return;
                const val = await idbGet(key);
                if (val != null) mem[key] = val;
            }));
            for (const key of LEGACY_LS_KEYS) {
                if (mem[key] == null) continue;
                await idbPut(key, mem[key]).catch(() => {});
                try {
                    global.localStorage.removeItem(key);
                } catch (_) { /* */ }
            }
        } catch (err) {
            console.warn('[ref-cache] bootstrap', err);
        }
    }

    function ensureBootstrap() {
        if (!bootstrapPromise) {
            bootstrapPromise = bootstrap();
        }
        return bootstrapPromise;
    }

    function isPreparedBundle(record) {
        return Boolean(
            record
            && typeof record === 'object'
            && record.schema === PREPARED_SCHEMA
            && record.prepared !== false
        );
    }

    function catalogMetaSignature(metaDoc) {
        if (!metaDoc || typeof metaDoc !== 'object') return '';
        const version = metaDoc.version != null ? String(metaDoc.version) : '';
        const updatedAt = metaDoc.updated_at != null ? String(metaDoc.updated_at) : '';
        return `${version}|${updatedAt}`;
    }

    global.DaReferenceCache = {
        getSync,
        putSync,
        deleteSync,
        bootstrap: ensureBootstrap,
        PREPARED_SCHEMA,
        isPreparedBundle,
        catalogMetaSignature,
        getStopsBundleByDay,
        putStopsBundleByDay,
        stopsBundleStorageKey,
        depotScopedKey,
        activeDepotId,
        invalidateStopsBundlesCachedAtFromToday,
        hydrateKeyFromIdb,
        DEFERRED_IDB_KEYS,
    };

    void ensureBootstrap();
})(typeof window !== 'undefined' ? window : globalThis);