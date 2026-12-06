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
                kick_text TEXT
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

            CREATE TABLE IF NOT EXISTS group_settings (
                            chat_id TEXT PRIMARY KEY,
                            welcome INTEGER NOT NULL DEFAULT 0,
                            goodbye INTEGER NOT NULL DEFAULT 0,
                            welcome_text TEXT,
                            goodbye_text TEXT,
                            kick_text TEXT,
                            rs_enabled INTEGER NOT NULL DEFAULT 1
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

let cacheConteo = { valor: null, expira: 0 };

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

    // Si el sticker ya existía sin audio y ahora se creó con !sa, actualizarlo con su pista de audio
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

    // Si solo hay 1 sticker en total y coincidió con excludeFilename, devolver ese mismo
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
            // Limpiar registro huérfano si el archivo fue borrado manualmente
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
                // Si el .ogg fue borrado manualmente, degradar a animado normal sin fallar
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
        expira: ahora + 60 * 1000 // Guarda el resultado por 60 segundos
    };

    return total;
}
