import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const DATA_DIR = path.resolve('data');
const STICKERS_DIR = path.join(DATA_DIR, 'stickers');
const DB_PATH = path.join(DATA_DIR, 'neeko.db');

let botDb = null;

export function getBotDb() {
    if (!botDb) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.mkdirSync(STICKERS_DIR, { recursive: true });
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
                rs_enabled INTEGER NOT NULL DEFAULT 1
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
        `);

        const migraciones = [
            'ALTER TABLE group_settings ADD COLUMN kick_text TEXT;',
            'ALTER TABLE group_settings ADD COLUMN rs_enabled INTEGER NOT NULL DEFAULT 1;',
            'ALTER TABLE stickers ADD COLUMN has_audio INTEGER NOT NULL DEFAULT 0;',
            'ALTER TABLE stickers ADD COLUMN audio_duration REAL;'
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

let cacheConteo = { valor: null, expira: 0 };

export function obtenerAudioStickerPorBuffer(webpBuffer) {
    if (!Buffer.isBuffer(webpBuffer) || webpBuffer.length === 0) return null;

    const db = getBotDb();
    const hash = crypto.createHash('sha256').update(webpBuffer).digest('hex');
    const row = db
        .prepare('SELECT has_audio, audio_duration FROM stickers WHERE hash = :hash')
        .get({ hash });

    if (!row?.has_audio) return null;

    const audioPath = path.join(STICKERS_DIR, `${hash}.ogg`);
    try {
        const audioBuffer = fs.readFileSync(audioPath);
        if (!audioBuffer.length) return null;
        return {
            audioBuffer,
            audioDuration: row.audio_duration || null
        };
    } catch {
        return null;
    }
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