import { DatabaseSync } from 'node:sqlite';
import { initAuthCreds, BufferJSON, proto } from '@whiskeysockets/baileys';

let sharedDb = null;
const MAX_CLOSED_SESSIONS = 3;

function pruneBloatedSessions(value) {
    if (!value || typeof value !== 'object' || !value._sessions) {
        return value;
    }
    const entries = Object.entries(value._sessions);
    if (entries.length <= MAX_CLOSED_SESSIONS + 1) {
        return value;
    }
    const open = [];
    const closed = [];
    for (const [k, session] of entries) {
        const closedAt = session?.indexInfo?.closed ?? -1;
        if (closedAt === -1) {
            open.push([k, session]);
        } else {
            closed.push([k, session, closedAt]);
        }
    }
    closed.sort((a, b) => b[2] - a[2]);
    const kept = [...open, ...closed.slice(0, MAX_CLOSED_SESSIONS).map(([k, s]) => [k, s])];
    value._sessions = Object.fromEntries(kept);
    return value;
}

export async function useSQLiteAuthState(dbPath = 'sesion_whatsapp.db', sessionName = 'default') {
    if (!sharedDb) {
        sharedDb = new DatabaseSync(dbPath);
        sharedDb.exec(`
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA temp_store = MEMORY;
            PRAGMA cache_size = -16000;
            PRAGMA busy_timeout = 5000;

            CREATE TABLE IF NOT EXISTS auth_creds (
                session_id TEXT PRIMARY KEY,
                data TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS auth_keys (
                session_id TEXT NOT NULL,
                category TEXT NOT NULL,
                key_id TEXT NOT NULL,
                data TEXT NOT NULL,
                PRIMARY KEY (session_id, category, key_id)
            );
        `);
    }

    const db = sharedDb;

    const stmtGetCreds = db.prepare(`
        SELECT data FROM auth_creds WHERE session_id = :session_id
    `);
    const stmtSetCreds = db.prepare(`
        INSERT INTO auth_creds (session_id, data)
        VALUES (:session_id, :data)
        ON CONFLICT(session_id) DO UPDATE SET data = excluded.data
    `);

    const stmtGetKey = db.prepare(`
        SELECT data FROM auth_keys
        WHERE session_id = :session_id AND category = :category AND key_id = :key_id
    `);
    const stmtSetKey = db.prepare(`
        INSERT INTO auth_keys (session_id, category, key_id, data)
        VALUES (:session_id, :category, :key_id, :data)
        ON CONFLICT(session_id, category, key_id) DO UPDATE SET data = excluded.data
    `);
    const stmtDelKey = db.prepare(`
        DELETE FROM auth_keys
        WHERE session_id = :session_id AND category = :category AND key_id = :key_id
    `);

    const row = stmtGetCreds.get({ session_id: sessionName });
    const creds = row
        ? JSON.parse(row.data, BufferJSON.reviver)
        : initAuthCreds();

    const saveCreds = () => {
        if (!creds || typeof creds !== 'object') return;
        const serialized = JSON.stringify(creds, BufferJSON.replacer);
        stmtSetCreds.run({
            session_id: sessionName,
            data: serialized
        });
    };

    const keys = {
        get: async (type, ids) => {
            const data = {};
            for (const id of ids) {
                const res = stmtGetKey.get({
                    session_id: sessionName,
                    category: type,
                    key_id: id
                });
                if (!res) {
                    data[id] = null;
                    continue;
                }
                let value = JSON.parse(res.data, BufferJSON.reviver);
                if (type === 'app-state-sync-key' && value) {
                    value = proto.Message.AppStateSyncKeyData.fromObject(value);
                } else if (type === 'session' && value) {
                    value = pruneBloatedSessions(value);
                }
                data[id] = value;
            }
            return data;
        },
        set: async (data) => {
            db.exec('BEGIN IMMEDIATE');
            try {
                for (const category of Object.keys(data)) {
                    const categoryMap = data[category];
                    for (const id of Object.keys(categoryMap)) {
                        let value = categoryMap[id];
                        if (value) {
                            if (category === 'session') {
                                value = pruneBloatedSessions(value);
                            }
                            const serialized = JSON.stringify(value, BufferJSON.replacer);
                            stmtSetKey.run({
                                session_id: sessionName,
                                category,
                                key_id: id,
                                data: serialized
                            });
                        } else {
                            stmtDelKey.run({
                                session_id: sessionName,
                                category,
                                key_id: id
                            });
                        }
                    }
                }
                db.exec('COMMIT');
            } catch (err) {
                db.exec('ROLLBACK');
                throw err;
            }
        }
    };

    return {
        state: { creds, keys },
        saveCreds
    };
}

export function closeAuthDb() {
    if (sharedDb) {
        try {
            sharedDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
            sharedDb.close();
        } catch {
            // Ignorar errores al cerrar
        }
        sharedDb = null;
    }
}