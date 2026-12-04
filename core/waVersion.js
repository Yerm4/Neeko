import {
    fetchLatestWaWebVersion,
    fetchLatestBaileysVersion
} from '@whiskeysockets/baileys';

const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 horas
const REJECT_COOLDOWN_MS = 60 * 1000;    // 1 minuto mínimo entre refrescos por 405
const LOOKUP_TIMEOUT_MS = 10 * 1000;     // 10 segundos máximo por consulta

let cached = null; // { version: number[], source: string, isLatest: boolean, expiresAt: number }
let inFlight = null;
let lastRejectionRefresh = 0;

function isValidVersion(v) {
    return Array.isArray(v) && v.length === 3 && v.every((n) => Number.isInteger(n) && n > 0);
}

async function fetchDirectSwRevision(signal) {
    const response = await fetch('https://web.whatsapp.com/sw.js', {
        signal,
        headers: {
            'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            'Accept': '*/*'
        }
    });

    if (!response.ok) {
        throw new Error(`HTTP ${response.status} al consultar sw.js`);
    }

    const text = await response.text();
    const match = text.match(/client_revision["']?\s*[:=]\s*["']?(\d+)/);
    if (!match?.[1]) {
        throw new Error('No se encontró client_revision en sw.js');
    }

    return [2, 3000, Number(match[1])];
}

async function fetchLiveWithTimeout() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), LOOKUP_TIMEOUT_MS);

    try {
        const res = await fetchLatestWaWebVersion({ signal: controller.signal });
        if (res?.isLatest && isValidVersion(res?.version)) {
            return { version: res.version, source: 'wa-web-live', isLatest: true };
        }

        // Si Baileys devolvió el fallback viejo (isLatest: false), consultamos sw.js directamente
        const directVersion = await fetchDirectSwRevision(controller.signal);
        if (isValidVersion(directVersion)) {
            return { version: directVersion, source: 'wa-web-direct', isLatest: true };
        }

        throw new Error('No se pudo obtener una revisión viva válida');
    } finally {
        clearTimeout(timer);
    }
}

async function performLookup() {
    try {
        const live = await fetchLiveWithTimeout();
        cached = { ...live, expiresAt: Date.now() + CACHE_TTL_MS };
        return live;
    } catch (err) {
        console.warn('[WA-Version] Falló consulta en vivo a web.whatsapp.com:', err?.message || err);
    }

    try {
        const repo = await fetchLatestBaileysVersion();
        if (isValidVersion(repo?.version)) {
            // No se cachea para volver a intentar la versión en vivo en la siguiente reconexión
            return { version: repo.version, source: 'baileys-repo', isLatest: false };
        }
    } catch (err) {
        console.warn('[WA-Version] Falló fetchLatestBaileysVersion:', err?.message || err);
    }

    return { version: undefined, source: 'baileys-bundled', isLatest: false };
}

export async function resolveWaVersion({ forceRefresh = false } = {}) {
    const now = Date.now();

    if (!forceRefresh && cached && cached.expiresAt > now) {
        return cached;
    }

    if (!inFlight) {
        inFlight = performLookup().finally(() => {
            inFlight = null;
        });
    }

    return inFlight;
}

export function notifyVersionRejected(rejectedVersion) {
    const now = Date.now();
    if (
        cached &&
        Array.isArray(rejectedVersion) &&
        cached.version.join('.') === rejectedVersion.join('.')
    ) {
        cached = null;
    }

    if (now - lastRejectionRefresh >= REJECT_COOLDOWN_MS) {
        lastRejectionRefresh = now;
        return true;
    }
    return false;
}