/** Справочники PWA: crew-api /api/v1/data/* (JWT) или S3, локальные файлы — только на 127.0.0.1. */
(function (global) {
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

    function canFetchProtectedCatalogs() {
        return global.DaCrewApi?.hasValidJwt?.() === true && useCrewDataMirror();
    }

    function useCrewDataMirror() {
        return global.DaCrewApi?.useCrewDataMirror?.() === true
            && global.DaCrewApi?.hasValidJwt?.() === true;
    }

    function isLocalDevHost() {
        const host = String(global.location?.hostname || '');
        return host === '127.0.0.1' || host === 'localhost';
    }

    function normalizeRelPath(path) {
        let rel = String(path || '').trim().replace(/^\.\//, '');
        if (rel === 'spr.json') return 'data/spr.json';
        if (rel === 'trains-local.json') return 'data/trains-local.json';
        if (!rel.startsWith('data/')) return `data/${rel}`;
        return rel;
    }

    function activeDepotId() {
        const stored = global.DaAuthSession?.getStoredUser?.()?.depot_id;
        const fromCfg = cfg().depotId;
        const raw = String(stored || fromCfg || 'yaroslavl').trim().toLowerCase();
        return raw || 'yaroslavl';
    }

    function depotRelPath(relPath) {
        const norm = normalizeRelPath(relPath);
        const depot = activeDepotId();
        if (depot === 'yaroslavl') return norm;
        if (norm.startsWith('data/depots/')) return norm;
        return `data/depots/${depot}/${norm.replace(/^data\//, '')}`;
    }

    function s3UrlForRel(relPath) {
        const key = normalizeRelPath(relPath);
        return `${s3Base()}/${key}`;
    }

    function crewDataUrlForRel(relPath) {
        if (!useCrewDataMirror()) return '';
        return global.DaCrewApi?.dataMirrorUrlForRel?.(relPath) || '';
    }

    function urlsFor(localPath) {
        const rel = String(localPath || '').trim();
        const urls = [];
        if (isLocalDevHost()) {
            const local = rel.startsWith('./') || rel.startsWith('/') ? rel : `./${rel}`;
            urls.push(local);
        }
        const crewUrl = crewDataUrlForRel(rel);
        if (crewUrl) urls.push(crewUrl);
        if (useDirectS3() && !useCrewDataMirror()) {
            urls.push(s3UrlForRel(rel));
        }
        if (!urls.length && isLocalDevHost()) {
            const local = rel.startsWith('./') || rel.startsWith('/') ? rel : `./${rel}`;
            urls.push(local);
        }
        return urls;
    }

    function resolveAssetUrl(relOrAbs) {
        const raw = String(relOrAbs || '').trim();
        if (!raw || /^https?:\/\//i.test(raw)) return raw;
        const rel = raw.replace(/^\.\//, '');
        const crewUrl = crewDataUrlForRel(rel);
        if (crewUrl) return crewUrl;
        if (useDirectS3() && !useCrewDataMirror()) return s3UrlForRel(rel);
        return raw.startsWith('./') ? raw : `./${rel}`;
    }

    function resolveFetchCacheMode(url, options = {}) {
        if (options.cacheBust === true) return 'no-store';
        if (options.cache != null) return options.cache;
        const u = String(url || '');
        if (/\/meta_version\.json(?:\?|$)/i.test(u)) return 'no-cache';
        if (global.DaCrewApi?.isCrewDataUrl?.(u)) return 'default';
        return 'default';
    }

    async function fetchResource(url, init = {}) {
        const target = String(url || '');
        const cacheMode = resolveFetchCacheMode(target, init);
        const { cacheBust, ...restInit } = init;
        const merged = { ...restInit, cache: cacheMode };
        if (global.DaCrewApi?.isCrewDataUrl?.(target)) {
            if (!global.DaCrewApi.hasValidJwt()) {
                const err = new Error('missing_token');
                err.code = 'missing_token';
                throw err;
            }
            const headers = { ...merged.headers, ...global.DaCrewApi.dataAuthHeaders() };
            return global.DaCrewApi.crewFetch(
                target,
                { ...merged, headers },
                merged.timeoutMs || undefined,
            );
        }
        return fetch(target, merged);
    }

    async function fetchJson(localPath, options = {}) {
        if (options.requireAuth !== false && !isLocalDevHost() && !canFetchProtectedCatalogs() && !useDirectS3()) {
            const err = new Error('auth_required');
            err.code = 'auth_required';
            throw err;
        }
        const bust = options.cacheBust === true;
        const candidates = urlsFor(localPath);
        if (!candidates.length) {
            const err = new Error('no_data_source');
            err.code = 'no_data_source';
            throw err;
        }
        let lastError = null;
        for (const url of candidates) {
            const fetchUrl = bust ? `${url}${url.includes('?') ? '&' : '?'}_t=${Date.now()}` : url;
            try {
                const res = await fetchResource(fetchUrl, {
                    cacheBust: bust,
                    timeoutMs: options.timeoutMs,
                });
                if (!res.ok) {
                    lastError = new Error(`HTTP ${res.status} для ${fetchUrl}`);
                    continue;
                }
                const text = await res.text();
                if (!text.trim()) {
                    lastError = new Error(`Пустой ответ: ${fetchUrl}`);
                    continue;
                }
                return JSON.parse(text);
            } catch (err) {
                lastError = err;
            }
        }
        throw lastError || new Error(`Не удалось загрузить ${localPath}`);
    }

    const depotConfigCache = Object.create(null);
    const depotConfigInflight = Object.create(null);

    function applyDepotConfigGlobals(cfgDoc) {
        if (!cfgDoc || typeof cfgDoc !== 'object') return;
        global.DaDepotConfig = cfgDoc;
        if (cfgDoc.branchKmOverrides && typeof cfgDoc.branchKmOverrides === 'object') {
            global.KRASNOARMEYSK_BRANCH_KM = cfgDoc.branchKmOverrides;
        }
        const fm = cfgDoc.flightMap;
        if (fm && typeof fm === 'object') {
            if (Array.isArray(fm.mainBounds)) {
                global.FLIGHT_SPEED_TOPOLOGY = {
                    ...(global.FLIGHT_SPEED_TOPOLOGY || {}),
                    mainBounds: fm.mainBounds,
                };
            }
            if (fm.speedLimitsByBranch && typeof fm.speedLimitsByBranch === 'object') {
                global.FLIGHT_SPEED_LIMITS = {
                    edition: fm.edition || '',
                    source: fm.source || '',
                    speedLimitsByBranch: fm.speedLimitsByBranch,
                };
            }
        }
    }

    async function loadDepotConfig(depotIdOpt, options = {}) {
        const depot = String(depotIdOpt || activeDepotId() || 'yaroslavl').trim().toLowerCase() || 'yaroslavl';
        if (!options.force && depotConfigCache[depot]) {
            applyDepotConfigGlobals(depotConfigCache[depot]);
            return depotConfigCache[depot];
        }
        if (!options.force && depotConfigInflight[depot]) {
            return depotConfigInflight[depot];
        }
        const promise = (async () => {
            try {
                const doc = await fetchJson(`data/depots/${depot}/depot-config.json`, {
                    cacheBust: Boolean(options.force),
                    timeoutMs: 8000,
                });
                if (doc && typeof doc === 'object') {
                    depotConfigCache[depot] = doc;
                    if (depot === activeDepotId()) {
                        applyDepotConfigGlobals(doc);
                    }
                    return doc;
                }
            } catch (err) {
                console.warn('[depot-config]', depot, err);
            }
            return null;
        })().finally(() => {
            delete depotConfigInflight[depot];
        });
        depotConfigInflight[depot] = promise;
        return promise;
    }

    global.AppDataSource = {
        s3Base,
        useDirectS3,
        useCrewDataMirror,
        canFetchProtectedCatalogs,
        isLocalDevHost,
        activeDepotId,
        depotRelPath,
        loadDepotConfig,
        urlsFor,
        resolveAssetUrl,
        fetchResource,
        fetchJson,
        s3UrlForRel,
        crewDataUrlForRel,
    };
})(window);