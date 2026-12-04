import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const DATA_DIR = path.resolve('data');
const DB_PATH = path.join(DATA_DIR, 'neeko.db');

let botDb = null;

export function getBotDb() {
    if (!botDb) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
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
        `);

        try {
            botDb.exec('ALTER TABLE group_settings ADD COLUMN kick_text TEXT;');
        } catch {
            // La columna ya existe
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