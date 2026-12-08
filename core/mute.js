import { jidNormalizedUser } from '@whiskeysockets/baileys';
import { getBotDb } from '#core/database.js';

const db = getBotDb();

db.exec(`
    CREATE TABLE IF NOT EXISTS muted_users (
        chat_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        canonical_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        muted_by TEXT,
        PRIMARY KEY (chat_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_muted_users_expires
        ON muted_users(expires_at);
`);

const stmtInsertMute = db.prepare(`
    INSERT OR REPLACE INTO muted_users (chat_id, user_id, canonical_id, expires_at, muted_by)
    VALUES (:chat_id, :user_id, :canonical_id, :expires_at, :muted_by)
`);

const stmtDeleteByCanonical = db.prepare(`
    DELETE FROM muted_users
    WHERE chat_id = :chat_id AND canonical_id = :canonical_id
`);

const stmtDeleteByUser = db.prepare(`
    DELETE FROM muted_users
    WHERE chat_id = :chat_id AND user_id = :user_id
`);

const stmtDeleteExpired = db.prepare(`
    DELETE FROM muted_users WHERE expires_at <= :now
`);

const stmtSelectAllActive = db.prepare(`
    SELECT chat_id, user_id, canonical_id, expires_at
    FROM muted_users
    WHERE expires_at > :now
`);

// Mapa en RAM: `${chatId}:${userId}` -> { canonicalId, expiresAt }
const muteCache = new Map();

function cargarMutesActivos() {
    const now = Date.now();
    stmtDeleteExpired.run({ now });

    const rows = stmtSelectAllActive.all({ now });
    for (const row of rows) {
        muteCache.set(`${row.chat_id}:${row.user_id}`, {
            canonicalId: row.canonical_id,
            expiresAt: row.expires_at
        });
    }
}

cargarMutesActivos();

function limpiarPorCanonicalEnRam(chatId, canonicalId) {
    const prefix = `${chatId}:`;
    for (const [key, entry] of muteCache.entries()) {
        if (key.startsWith(prefix) && entry.canonicalId === canonicalId) {
            muteCache.delete(key);
        }
    }
}

/**
 * Silencia a un usuario en un grupo guardando todas sus variantes conocidas (JID, LID, número).
 */
export function muteUser(chatId, variants, canonicalId, durationMs, mutedBy = null) {
    const canonicalNorm = jidNormalizedUser(canonicalId);
    const expiresAt = Date.now() + durationMs;

    const unicos = [
        ...new Set(
            [canonicalNorm, ...(variants || [])]
                .filter(Boolean)
                .map((jid) => jidNormalizedUser(jid))
        )
    ];

    stmtDeleteByCanonical.run({ chat_id: chatId, canonical_id: canonicalNorm });
    limpiarPorCanonicalEnRam(chatId, canonicalNorm);

    for (const userId of unicos) {
        stmtInsertMute.run({
            chat_id: chatId,
            user_id: userId,
            canonical_id: canonicalNorm,
            expires_at: expiresAt,
            muted_by: mutedBy ? jidNormalizedUser(mutedBy) : null
        });
        muteCache.set(`${chatId}:${userId}`, {
            canonicalId: canonicalNorm,
            expiresAt
        });
    }

    return expiresAt;
}

/**
 * Quita el silencio a un usuario buscando cualquiera de sus variantes.
 * Devuelve true si estaba silenciado, false si no tenía mute activo.
 */
export function unmuteUser(chatId, variants) {
    const candidatos = [
        ...new Set(
            (variants || [])
                .filter(Boolean)
                .map((jid) => jidNormalizedUser(jid))
        )
    ];

    if (!candidatos.length) return false;

    const canonicalsAfectados = new Set();
    let eliminado = false;

    for (const userId of candidatos) {
        const entry = muteCache.get(`${chatId}:${userId}`);
        if (entry) {
            canonicalsAfectados.add(entry.canonicalId);
            eliminado = true;
        }
        const res = stmtDeleteByUser.run({ chat_id: chatId, user_id: userId });
        if (res.changes > 0) {
            eliminado = true;
        }
        muteCache.delete(`${chatId}:${userId}`);
    }

    for (const canonicalId of canonicalsAfectados) {
        stmtDeleteByCanonical.run({ chat_id: chatId, canonical_id: canonicalId });
        limpiarPorCanonicalEnRam(chatId, canonicalId);
    }

    return eliminado;
}

/**
 * Comprueba en O(1) si alguno de los IDs del remitente tiene un mute vigente en el grupo.
 */
export function isUserMuted(chatId, ...rawUserIds) {
    const now = Date.now();

    for (const rawId of rawUserIds) {
        if (!rawId) continue;
        const userId = jidNormalizedUser(rawId);
        const key = `${chatId}:${userId}`;
        const entry = muteCache.get(key);

        if (!entry) continue;

        if (now < entry.expiresAt) {
            return true;
        }

        // Expiró: limpiar en RAM y SQLite
        stmtDeleteByCanonical.run({ chat_id: chatId, canonical_id: entry.canonicalId });
        limpiarPorCanonicalEnRam(chatId, entry.canonicalId);
    }

    return false;
}

/**
 * Devuelve la lista deduplicada de usuarios actualmente silenciados en el grupo.
 */
export function getMutedList(chatId) {
    const now = Date.now();
    stmtDeleteExpired.run({ now });

    const porUsuario = new Map();
    const prefix = `${chatId}:`;

    for (const [key, entry] of muteCache.entries()) {
        if (!key.startsWith(prefix)) continue;

        if (now >= entry.expiresAt) {
            limpiarPorCanonicalEnRam(chatId, entry.canonicalId);
            continue;
        }

        const existente = porUsuario.get(entry.canonicalId);
        if (!existente || entry.expiresAt > existente.expiresAt) {
            porUsuario.set(entry.canonicalId, {
                canonicalId: entry.canonicalId,
                expiresAt: entry.expiresAt,
                remainingMs: entry.expiresAt - now
            });
        }
    }

    return [...porUsuario.values()].sort((a, b) => a.expiresAt - b.expiresAt);
}