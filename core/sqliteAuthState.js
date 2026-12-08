import { DatabaseSync } from 'node:sqlite';
import { initAuthCreds, BufferJSON, proto } from '@whiskeysockets/baileys';

let sharedDb = null;
const MAX_CLOSED_SESSIONS = 3;

function pruneBloatedSessions(value) {
    if (
        !value ||
        typeof value !== 'object' ||
        Buffer.isBuffer(value) ||
        ArrayBuffer.isView(value) ||
        !value._sessions ||
        typeof value._sessions !== 'object'
    ) {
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

function hydrateKeyValue(type, rawJson) {
    let value = JSON.parse(rawJson, BufferJSON.reviver);
    if (type === 'app-state-sync-key' && value) {
        value = proto.Message.AppStateSyncKeyData.create(value);
    } else if (type === 'session' && value) {
        value = pruneBloatedSessions(value);
    }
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
    const stmtListIds = db.prepare(`
        SELECT key_id FROM auth_keys
        WHERE session_id = :session_id AND category = :category
    `);
    const stmtListAll = db.prepare(`
        SELECT key_id, data FROM auth_keys
        WHERE session_id = :session_id AND category = :category
    `);
    const stmtClearSession = db.prepare(`
        DELETE FROM auth_keys WHERE session_id = :session_id
    `);

    // Mutex asíncrono para evitar transacciones solapadas en SQLite
    let writeQueue = Promise.resolve();
    const withWriteLock = (fn) => {
        const next = writeQueue.catch(() => {}).then(fn);
        writeQueue = next.then(() => {}, () => {});
        return next;
    };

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

    const applySetSync = (data) => {
        db.exec('BEGIN IMMEDIATE');
        try {
            for (const category of Object.keys(data)) {
                const categoryMap = data[category];
                if (!categoryMap || typeof categoryMap !== 'object') continue;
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
                data[id] = hydrateKeyValue(type, res.data);
            }
            return data;
        },

        set: async (data) => {
            return withWriteLock(() => {
                applySetSync(data);
            });
        },

        listIds: async (type) => {
            const rows = stmtListIds.all({
                session_id: sessionName,
                category: type
            });
            return rows.map((r) => r.key_id);
        },

        list: async (type) => {
            const rows = stmtListAll.all({
                session_id: sessionName,
                category: type
            });
            const result = {};
            for (const r of rows) {
                result[r.key_id] = hydrateKeyValue(type, r.data);
            }
            return result;
        },

        clear: async () => {
            return withWriteLock(() => {
                db.exec('BEGIN IMMEDIATE');
                try {
                    stmtClearSession.run({ session_id: sessionName });
                    db.exec('COMMIT');
                } catch (err) {
                    db.exec('ROLLBACK');
                    throw err;
                }
            });
        },

        transactWith: async (work) => {
            return withWriteLock(async () => {
                return await work(keys);
            });
        },

        transaction: async (work) => {
            return withWriteLock(async () => {
                return await work(keys);
            });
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