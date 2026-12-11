import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const DATA_DIR = path.resolve('data');
const STICKERS_DIR = path.join(DATA_DIR, 'stickers');
const AUDIO_CACHE_DIR = path.join(DATA_DIR, 'audio_cache');
const DB_PATH = path.join(DATA_DIR, 'neeko.db');

const MAX_AUDIO_LINKS = 1500;

let botDb = null;

export function getBotDb() {
    if (!botDb) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.mkdirSync(STICKERS_DIR, { recursive: true });
        fs.mkdirSync(AUDIO_CACHE_DIR, { recursive: true });
        botDb = new DatabaseSync(DB_PATH);

        botDb.exec(`
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA temp_store = MEMORY;
            PRAGMA busy_timeout = 5000;

            CREATE TABLE IF NOT EXISTS group_settings (
                chat_id TEXT PRIMARY KEY,
                welcome INTEGER NOT NULL DEFAULT 0,
                goodbye INTEGER NOT NULL DEFAULT 0,
                welcome_text TEXT,
                goodbye_text TEXT,
                kick_text TEXT,
                rs_enabled INTEGER NOT NULL DEFAULT 1,
                nsfw_enabled INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS stickers (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                hash TEXT UNIQUE NOT NULL,
                filename TEXT NOT NULL,
                is_animated INTEGER NOT NULL DEFAULT 0,
                has_audio INTEGER NOT NULL DEFAULT 0,
                audio_duration REAL,
                created_by TEXT,
                created_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS sound_sticker_refs (
                lookup_key TEXT PRIMARY KEY,
                audio_json TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS sticker_audio_links (
                webp_hash TEXT PRIMARY KEY,
                audio_filename TEXT NOT NULL,
                audio_duration REAL,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS recordatorios (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                chat_id TEXT NOT NULL,
                mensaje TEXT NOT NULL,
                fecha_ejecucion INTEGER NOT NULL,
                completado INTEGER NOT NULL DEFAULT 0,
                creado_en INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_recordatorios_pendientes
                ON recordatorios(completado, fecha_ejecucion);

            CREATE TABLE IF NOT EXISTS gastos (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                chat_id TEXT NOT NULL,
                monto REAL NOT NULL,
                moneda TEXT NOT NULL DEFAULT 'USD',
                categoria TEXT NOT NULL,
                descripcion TEXT NOT NULL,
                fecha INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_gastos_chat_fecha
                ON gastos(chat_id, fecha);
        `);

        const migraciones = [
            'ALTER TABLE group_settings ADD COLUMN kick_text TEXT;',
            'ALTER TABLE group_settings ADD COLUMN rs_enabled INTEGER NOT NULL DEFAULT 1;',
            'ALTER TABLE group_settings ADD COLUMN nsfw_enabled INTEGER NOT NULL DEFAULT 0;',
            'ALTER TABLE stickers ADD COLUMN has_audio INTEGER NOT NULL DEFAULT 0;',
            'ALTER TABLE stickers ADD COLUMN audio_duration REAL;',
            "ALTER TABLE gastos ADD COLUMN chat_id TEXT NOT NULL DEFAULT '';",
            "ALTER TABLE gastos ADD COLUMN moneda TEXT NOT NULL DEFAULT 'USD';"
        ];

        for (const sql of migraciones) {
            try {
                botDb.exec(sql);
            } catch {
                // La columna ya existe
            }
        }
    }

    return botDb;
}

export function closeBotDb() {
    if (botDb) {
        try {
            botDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
            botDb.close();
        } catch {
            // Ignorar errores al cerrar
        }
        botDb = null;
    }
}

export function isGroupNsfwEnabled(chatId) {
    if (!chatId) return false;
    if (!chatId.endsWith('@g.us')) return true;

    const db = getBotDb();
    const row = db
        .prepare('SELECT nsfw_enabled FROM group_settings WHERE chat_id = :chatId')
        .get({ chatId });

    return Boolean(row?.nsfw_enabled);
}

export function setGroupNsfwEnabled(chatId, enabled) {
    if (!chatId) return false;
    const db = getBotDb();
    const val = enabled ? 1 : 0;

    db.prepare(`
        INSERT INTO group_settings (chat_id, nsfw_enabled)
        VALUES (:chatId, :val)
        ON CONFLICT(chat_id) DO UPDATE SET nsfw_enabled = excluded.nsfw_enabled
    `).run({ chatId, val });

    return Boolean(val);
}

function serializarAudioMessage(audioMsg) {
    if (!audioMsg || typeof audioMsg !== 'object') return null;

    const copia = {};
    for (const [clave, valor] of Object.entries(audioMsg)) {
        if (valor === undefined || valor === null || typeof valor === 'function') continue;

        if (Buffer.isBuffer(valor)) {
            copia[clave] = { __b64: valor.toString('base64') };
        } else if (valor instanceof Uint8Array) {
            copia[clave] = { __b64: Buffer.from(valor).toString('base64') };
        } else if (Array.isArray(valor)) {
            if (valor.length > 0 && valor.every((n) => typeof n === 'number')) {
                copia[clave] = { __b64: Buffer.from(valor).toString('base64') };
            }
        } else if (typeof valor === 'object') {
            const keys = Object.keys(valor);
            if (keys.length > 0 && keys.every((k) => /^\d+$/.test(k))) {
                const bytes = keys
                    .sort((a, b) => Number(a) - Number(b))
                    .map((k) => Number(valor[k]));
                copia[clave] = { __b64: Buffer.from(bytes).toString('base64') };
            } else if (typeof valor.toNumber === 'function') {
                copia[clave] = valor.toNumber();
            }
        } else if (typeof valor === 'bigint') {
            copia[clave] = Number(valor);
        } else {
            copia[clave] = valor;
        }
    }

    return JSON.stringify(copia);
}

function deserializarAudioMessage(jsonStr) {
    try {
        const raw = JSON.parse(jsonStr);
        if (!raw || typeof raw !== 'object') return null;

        for (const [clave, valor] of Object.entries(raw)) {
            if (valor && typeof valor === 'object' && typeof valor.__b64 === 'string') {
                raw[clave] = Buffer.from(valor.__b64, 'base64');
            }
        }
        return raw;
    } catch {
        return null;
    }
}

export function guardarReferenciaAudioSticker(keys, audioMessage) {
    const validKeys = (keys || []).filter((k) => typeof k === 'string' && k.length > 0);
    if (!validKeys.length || !audioMessage) return;

    const audioJson = serializarAudioMessage(audioMessage);
    if (!audioJson) return;

    try {
        const db = getBotDb();
        const now = Math.floor(Date.now() / 1000);
        const stmt = db.prepare(`
            INSERT INTO sound_sticker_refs (lookup_key, audio_json, updated_at)
            VALUES (:lookupKey, :audioJson, :updatedAt)
            ON CONFLICT(lookup_key) DO UPDATE SET
                audio_json = excluded.audio_json,
                updated_at = excluded.updated_at
        `);

        for (const lookupKey of validKeys) {
            stmt.run({ lookupKey, audioJson, updatedAt: now });
        }

        db.exec(`
            DELETE FROM sound_sticker_refs
            WHERE lookup_key NOT IN (
                SELECT lookup_key FROM sound_sticker_refs
                ORDER BY updated_at DESC
                LIMIT 1000
            );
        `);
    } catch (err) {
        console.warn('[SoundSticker DB] Error guardando referencia:', err.message);
    }
}

export function obtenerReferenciaAudioSticker(keys) {
    const validKeys = (keys || []).filter((k) => typeof k === 'string' && k.length > 0);
    if (!validKeys.length) return null;

    try {
        const db = getBotDb();
        const stmt = db.prepare(
            'SELECT audio_json FROM sound_sticker_refs WHERE lookup_key = :lookupKey'
        );

        for (const lookupKey of validKeys) {
            const row = stmt.get({ lookupKey });
            if (row?.audio_json) {
                const decoded = deserializarAudioMessage(row.audio_json);
                if (decoded) return decoded;
            }
        }
    } catch (err) {
        console.warn('[SoundSticker DB] Error leyendo referencia:', err.message);
    }

    return null;
}

function limpiarHuerfanosAudioCache(db) {
    try {
        const activos = new Set(
            db
                .prepare('SELECT DISTINCT audio_filename FROM sticker_audio_links')
                .all()
                .map((r) => r.audio_filename)
        );
        const archivos = fs.readdirSync(AUDIO_CACHE_DIR);
        for (const archivo of archivos) {
            if (!activos.has(archivo)) {
                fs.unlinkSync(path.join(AUDIO_CACHE_DIR, archivo));
            }
        }
    } catch {
        // Ignorar errores de limpieza secundaria
    }
}

export function vincularAudioAWebp(webpBuffer, audioBuffer, audioDuration = null) {
    if (!Buffer.isBuffer(webpBuffer) || webpBuffer.length === 0) return null;
    if (!Buffer.isBuffer(audioBuffer) || audioBuffer.length === 0) return null;

    try {
        const db = getBotDb();
        const webpHash = crypto.createHash('sha256').update(webpBuffer).digest('hex');
        const audioHash = crypto.createHash('sha256').update(audioBuffer).digest('hex');
        const audioFilename = `${audioHash}.ogg`;
        const audioPath = path.join(AUDIO_CACHE_DIR, audioFilename);

        if (!fs.existsSync(audioPath)) {
            fs.writeFileSync(audioPath, audioBuffer);
        }

        const duracionValida =
            Number.isFinite(audioDuration) && audioDuration > 0
                ? Number(audioDuration)
                : null;
        const now = Math.floor(Date.now() / 1000);

        db.prepare(`
            INSERT INTO sticker_audio_links (webp_hash, audio_filename, audio_duration, updated_at)
            VALUES (:webpHash, :audioFilename, :audioDuration, :updatedAt)
            ON CONFLICT(webp_hash) DO UPDATE SET
                audio_filename = excluded.audio_filename,
                audio_duration = COALESCE(excluded.audio_duration, sticker_audio_links.audio_duration),
                updated_at = excluded.updated_at
        `).run({
            webpHash,
            audioFilename,
            audioDuration: duracionValida,
            updatedAt: now
        });

        const purged = db.exec(`
            DELETE FROM sticker_audio_links
            WHERE webp_hash NOT IN (
                SELECT webp_hash FROM sticker_audio_links
                ORDER BY updated_at DESC
                LIMIT ${MAX_AUDIO_LINKS}
            );
        `);

        if (purged) {
            limpiarHuerfanosAudioCache(db);
        }

        return webpHash;
    } catch (err) {
        console.warn('[SoundSticker DB] Error vinculando audio a WebP:', err.message);
        return null;
    }
}

let cacheConteo = { valor: null, expira: 0 };

export function obtenerAudioStickerPorBuffer(webpBuffer) {
    if (!Buffer.isBuffer(webpBuffer) || webpBuffer.length === 0) return null;

    const db = getBotDb();
    const hash = crypto.createHash('sha256').update(webpBuffer).digest('hex');

    const row = db
        .prepare('SELECT has_audio, audio_duration FROM stickers WHERE hash = :hash')
        .get({ hash });

    if (row?.has_audio) {
        const audioPath = path.join(STICKERS_DIR, `${hash}.ogg`);
        try {
            const audioBuffer = fs.readFileSync(audioPath);
            if (audioBuffer.length > 0) {
                return {
                    audioBuffer,
                    audioDuration: row.audio_duration || null,
                    origin: 'stickers_table',
                    webpHash: hash
                };
            }
        } catch {
            // Probar siguiente fuente
        }
    }

    const linkRow = db
        .prepare('SELECT audio_filename, audio_duration FROM sticker_audio_links WHERE webp_hash = :hash')
        .get({ hash });

    if (linkRow?.audio_filename) {
        const cachePath = path.join(AUDIO_CACHE_DIR, linkRow.audio_filename);
        try {
            const audioBuffer = fs.readFileSync(cachePath);
            if (audioBuffer.length > 0) {
                db.prepare('UPDATE sticker_audio_links SET updated_at = :now WHERE webp_hash = :hash').run({
                    now: Math.floor(Date.now() / 1000),
                    hash
                });
                return {
                    audioBuffer,
                    audioDuration: linkRow.audio_duration || null,
                    origin: 'audio_links_cache',
                    webpHash: hash
                };
            }
        } catch (err) {
            if (err.code === 'ENOENT') {
                db.prepare('DELETE FROM sticker_audio_links WHERE webp_hash = :hash').run({ hash });
            }
        }
    }

    return null;
}

export function guardarSticker(
    webpBuffer,
    { isAnimated = false, createdBy = null, audioBuffer = null, audioDuration = null } = {}
) {
    if (!Buffer.isBuffer(webpBuffer) || webpBuffer.length === 0) return null;

    const db = getBotDb();
    const hash = crypto.createHash('sha256').update(webpBuffer).digest('hex');
    const filename = `${hash}.webp`;
    const filePath = path.join(STICKERS_DIR, filename);

    if (!fs.existsSync(filePath)) {
        fs.writeFileSync(filePath, webpBuffer);
    }

    const tieneAudio = Buffer.isBuffer(audioBuffer) && audioBuffer.length > 0;
    const duracionValida =
        tieneAudio && Number.isFinite(audioDuration) && audioDuration > 0
            ? Number(audioDuration)
            : null;

    if (tieneAudio) {
        const audioPath = path.join(STICKERS_DIR, `${hash}.ogg`);
        if (!fs.existsSync(audioPath)) {
            fs.writeFileSync(audioPath, audioBuffer);
        }
    }

    const stmt = db.prepare(`
        INSERT OR IGNORE INTO stickers (
            hash, filename, is_animated, has_audio, audio_duration, created_by, created_at
        )
        VALUES (
            :hash, :filename, :isAnimated, :hasAudio, :audioDuration, :createdBy, :createdAt
        )
    `);

    const info = stmt.run({
        hash,
        filename,
        isAnimated: isAnimated || tieneAudio ? 1 : 0,
        hasAudio: tieneAudio ? 1 : 0,
        audioDuration: duracionValida,
        createdBy,
        createdAt: Math.floor(Date.now() / 1000)
    });

    if (info.changes === 0 && tieneAudio) {
        db.prepare(`
            UPDATE stickers
            SET is_animated = 1, has_audio = 1, audio_duration = :audioDuration
            WHERE hash = :hash
        `).run({
            hash,
            audioDuration: duracionValida
        });
    }

    cacheConteo.expira = 0;
    return filename;
}

export function obtenerStickerAleatorio(excludeFilename = null) {
    const db = getBotDb();

    const row = excludeFilename
        ? db.prepare(`
            SELECT id, filename, is_animated, has_audio, audio_duration
            FROM stickers
            WHERE filename != :excludeFilename
            ORDER BY RANDOM() LIMIT 1
        `).get({ excludeFilename })
        : db.prepare(`
            SELECT id, filename, is_animated, has_audio, audio_duration
            FROM stickers
            ORDER BY RANDOM() LIMIT 1
        `).get();

    const elegido = row || db.prepare(`
        SELECT id, filename, is_animated, has_audio, audio_duration
        FROM stickers
        ORDER BY RANDOM() LIMIT 1
    `).get();

    if (!elegido) return null;

    const filePath = path.join(STICKERS_DIR, elegido.filename);
    let buffer;

    try {
        buffer = fs.readFileSync(filePath);
    } catch (err) {
        if (err.code === 'ENOENT') {
            db.prepare('DELETE FROM stickers WHERE id = :id').run({ id: elegido.id });
            cacheConteo.expira = 0;
            return obtenerStickerAleatorio(excludeFilename);
        }
        throw err;
    }

    let audioBuffer = null;
    let hasAudio = Boolean(elegido.has_audio);

    if (hasAudio) {
        const audioFilename = elegido.filename.replace(/\.webp$/i, '.ogg');
        const audioPath = path.join(STICKERS_DIR, audioFilename);

        try {
            audioBuffer = fs.readFileSync(audioPath);
        } catch (err) {
            if (err.code === 'ENOENT') {
                db.prepare(`
                    UPDATE stickers SET has_audio = 0, audio_duration = NULL WHERE id = :id
                `).run({ id: elegido.id });
                hasAudio = false;
            } else {
                throw err;
            }
        }
    }

    return {
        ...elegido,
        has_audio: hasAudio ? 1 : 0,
        buffer,
        audioBuffer
    };
}

export function contarStickers() {
    const ahora = Date.now();

    if (cacheConteo.valor !== null && ahora < cacheConteo.expira) {
        return cacheConteo.valor;
    }

    const db = getBotDb();
    const row = db.prepare('SELECT COUNT(*) AS total FROM stickers').get();
    const total = row?.total ?? 0;

    cacheConteo = {
        valor: total,
        expira: ahora + 60 * 1000
    };

    return total;
}

// ==========================================
// MÓDULO SECRETARIA PERSONAL (RECORDATORIOS Y GASTOS)
// ==========================================

export function crearRecordatorio({ chatId, mensaje, fechaEjecucion }) {
    const db = getBotDb();
    const creadoEn = Date.now();

    const info = db.prepare(`
        INSERT INTO recordatorios (chat_id, mensaje, fecha_ejecucion, completado, creado_en)
        VALUES (:chatId, :mensaje, :fechaEjecucion, 0, :creadoEn)
    `).run({
        chatId,
        mensaje,
        fechaEjecucion: Math.floor(fechaEjecucion),
        creadoEn
    });

    return {
        id: Number(info.lastInsertRowid),
        chat_id: chatId,
        mensaje,
        fecha_ejecucion: Math.floor(fechaEjecucion),
        completado: 0,
        creado_en: creadoEn
    };
}

export function listarRecordatoriosPendientes(chatIds) {
    const db = getBotDb();
    const listaIds = [...new Set((Array.isArray(chatIds) ? chatIds : [chatIds]).filter(Boolean))];
    if (!listaIds.length) return [];

    const placeholders = listaIds.map(() => '?').join(', ');
    return db.prepare(`
        SELECT id, chat_id, mensaje, fecha_ejecucion, completado, creado_en
        FROM recordatorios
        WHERE completado = 0 AND chat_id IN (${placeholders})
        ORDER BY fecha_ejecucion ASC
    `).all(...listaIds);
}

export function eliminarRecordatorio(chatIds, id) {
    const db = getBotDb();
    const recordatorioId = Number(id);
    if (!Number.isInteger(recordatorioId) || recordatorioId <= 0) {
        return { eliminado: false, registro: null };
    }

    const listaIds = [...new Set((Array.isArray(chatIds) ? chatIds : [chatIds]).filter(Boolean))];
    if (!listaIds.length) return { eliminado: false, registro: null };

    const placeholders = listaIds.map(() => '?').join(', ');
    const registro = db.prepare(`
        SELECT id, chat_id, mensaje, fecha_ejecucion
        FROM recordatorios
        WHERE id = ? AND completado = 0 AND chat_id IN (${placeholders})
    `).get(recordatorioId, ...listaIds);

    if (!registro) {
        return { eliminado: false, registro: null };
    }

    const info = db.prepare(`
        DELETE FROM recordatorios
        WHERE id = ? AND completado = 0 AND chat_id IN (${placeholders})
    `).run(recordatorioId, ...listaIds);

    return {
        eliminado: info.changes > 0,
        registro
    };
}

export function obtenerRecordatoriosVencidos(ahoraMs = Date.now()) {
    const db = getBotDb();
    return db.prepare(`
        SELECT id, chat_id, mensaje, fecha_ejecucion, creado_en
        FROM recordatorios
        WHERE completado = 0 AND fecha_ejecucion <= :ahoraMs
        ORDER BY fecha_ejecucion ASC
    `).all({ ahoraMs: Math.floor(ahoraMs) });
}

export function marcarRecordatorioCompletado(id) {
    const db = getBotDb();
    const info = db.prepare(`
        UPDATE recordatorios
        SET completado = 1
        WHERE id = :id AND completado = 0
    `).run({ id: Number(id) });

    return info.changes > 0;
}

export function revertirRecordatorioPendiente(id) {
    const db = getBotDb();
    db.prepare(`
        UPDATE recordatorios
        SET completado = 0
        WHERE id = :id
    `).run({ id: Number(id) });
}

export function normalizarMoneda(rawMoneda) {
    if (!rawMoneda || typeof rawMoneda !== 'string') return 'USD';
    const limpia = rawMoneda.trim().toUpperCase();
    if (
        limpia === 'VES' ||
        limpia === 'BS' ||
        limpia === 'BS.' ||
        limpia === 'BSD' ||
        limpia === 'BOLIVAR' ||
        limpia === 'BOLIVARES' ||
        limpia === 'BOLÍVAR' ||
        limpia === 'BOLÍVARES'
    ) {
        return 'VES';
    }
    return 'USD';
}

export function registrarGasto({ chatId, monto, moneda = 'USD', categoria, descripcion, fecha = Date.now() }) {
    const db = getBotDb();
    const montoNum = Number(monto);
    const monedaNorm = normalizarMoneda(moneda);
    const fechaMs = Math.floor(fecha);

    const info = db.prepare(`
        INSERT INTO gastos (chat_id, monto, moneda, categoria, descripcion, fecha)
        VALUES (:chatId, :monto, :moneda, :categoria, :descripcion, :fecha)
    `).run({
        chatId,
        monto: montoNum,
        moneda: monedaNorm,
        categoria,
        descripcion,
        fecha: fechaMs
    });

    return {
        id: Number(info.lastInsertRowid),
        chat_id: chatId,
        monto: montoNum,
        moneda: monedaNorm,
        categoria,
        descripcion,
        fecha: fechaMs
    };
}

export function consultarGastos({ chatIds, desdeMs, hastaMs }) {
    const db = getBotDb();
    const listaIds = [...new Set((Array.isArray(chatIds) ? chatIds : [chatIds]).filter(Boolean))];
    if (!listaIds.length) {
        return { totalesPorMoneda: [], movimientos: [] };
    }

    const placeholders = listaIds.map(() => '?').join(', ');
    const desde = Math.floor(desdeMs);
    const hasta = Math.floor(hastaMs);

    const totalesPorMoneda = db.prepare(`
        SELECT
            moneda,
            ROUND(COALESCE(SUM(monto), 0), 2) AS total,
            COUNT(*) AS cantidad
        FROM gastos
        WHERE chat_id IN (${placeholders}) AND fecha >= ? AND fecha <= ?
        GROUP BY moneda
        ORDER BY moneda ASC
    `).all(...listaIds, desde, hasta);

    const movimientos = db.prepare(`
        SELECT id, monto, moneda, categoria, descripcion, fecha
        FROM gastos
        WHERE chat_id IN (${placeholders}) AND fecha >= ? AND fecha <= ?
        ORDER BY fecha DESC
        LIMIT 50
    `).all(...listaIds, desde, hasta);

    return {
        totalesPorMoneda,
        movimientos
    };
}