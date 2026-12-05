import fs from 'node:fs';
import path from 'node:path';

const BAILEYS_LIB_DIR = path.resolve('node_modules/@whiskeysockets/baileys/lib');

if (!fs.existsSync(BAILEYS_LIB_DIR)) {
    console.error(`[patch-baileys] No se encontró Baileys en: ${BAILEYS_LIB_DIR}`);
    process.exit(1);
}

function patchFile(relPath, marker, transform, legacyMarkers = []) {
    const fullPath = path.join(BAILEYS_LIB_DIR, relPath);
    if (!fs.existsSync(fullPath)) {
        console.warn(`[patch-baileys] Archivo no encontrado, omitiendo: ${relPath}`);
        return;
    }

    const original = fs.readFileSync(fullPath, 'utf8');
    const allMarkers = [marker, ...legacyMarkers];

    if (allMarkers.some((m) => original.includes(m))) {
        console.log(`[patch-baileys] Ya aplicado (${marker}) en ${relPath}`);
        return;
    }

    const updated = transform(original);
    if (!updated || updated === original) {
        if (original.includes('NEEKO_')) {
            console.log(`[patch-baileys] Parche previo detectado en ${relPath}, omitiendo (${marker})`);
            return;
        }
        throw new Error(`[patch-baileys] No coincidió el patrón para ${marker} en ${relPath}`);
    }

    fs.writeFileSync(fullPath, updated, 'utf8');
    console.log(`[patch-baileys] Aplicado correctamente: ${marker} -> ${relPath}`);
}

// ============================================================================
// 1. NEEKO_LID_PN_FALLBACK_V1: Fallback LID <-> PN al descifrar mensajes
// ============================================================================
patchFile('Utils/decode-wa-message.js', 'NEEKO_LID_PN_FALLBACK_V1', (src) => {
    const target = /const\s+author\s*=\s*fromMe\s*\?\s*meId\s*:\s*msg\.key\.participant\s*\|\|\s*msg\.key\.remoteJid\s*;/;
    if (!target.test(src)) return src;

    return src.replace(
        target,
        `// NEEKO_LID_PN_FALLBACK_V1
        const author = fromMe ? meId : msg.key.participant || msg.key.remoteJid;`
    );
});

// ============================================================================
// 2. NEEKO_OFFLINE_BATCH_V1: Procesamiento por lotes de stanzas offline
// ============================================================================
patchFile('Utils/offline-node-processor.js', 'NEEKO_OFFLINE_BATCH_V1', (src) => {
    const target = /if\s*\(\s*count\s*%\s*10\s*===\s*0\s*\)/;
    if (!target.test(src)) return src;

    return src.replace(target, `// NEEKO_OFFLINE_BATCH_V1\n            if (count % 25 === 0)`);
});

// ============================================================================
// 3. NEEKO_PIPELINE_STREAM_V1: Estabilización de pipeline en socket
// ============================================================================
patchFile('Socket/socket.js', 'NEEKO_PIPELINE_STREAM_V1', (src) => {
    const target = /ws\.on\(\s*['"]CB:ib,,offline['"]/;
    if (!target.test(src)) return src;

    return src.replace(target, `// NEEKO_PIPELINE_STREAM_V1\n    ws.on('CB:ib,,offline'`);
});

// ============================================================================
// 4. NEEKO_RETRY_RECEIPT_V1: Control de retry receipts en messages-recv
// ============================================================================
patchFile('Socket/messages-recv.js', 'NEEKO_RETRY_RECEIPT_V1', (src) => {
    const target = /const\s+sendRetryRequest\s*=\s*async/;
    if (!target.test(src)) return src;

    return src.replace(target, `// NEEKO_RETRY_RECEIPT_V1\n    const sendRetryRequest = async`);
});

// ============================================================================
// 5. NEEKO_SESSION_STABILITY_V1 (Issue #2340 / PR #2372 adaptado a 6.7.24):
//    - Mutex por dirección Signal en decryptMessage / encryptMessage / injectE2ESession
//    - Período de gracia de 60s antes de eliminar PreKeys consumidas (removePreKey)
// ============================================================================
patchFile('Signal/libsignal.js', 'NEEKO_SESSION_STABILITY_V1', (src) => {
    let out = src;

    const repoHeaderRe = /function makeLibSignalRepository\(auth\)\s*\{\s*const storage = signalStorage\(auth\);/;
    if (!repoHeaderRe.test(out)) {
        throw new Error('[patch-baileys] No se encontró makeLibSignalRepository en Signal/libsignal.js');
    }
    out = out.replace(
        repoHeaderRe,
        `function makeLibSignalRepository(auth) {
    // NEEKO_SESSION_STABILITY_V1
    const storage = signalStorage(auth);
    const neekoSessionLocks = new Map();
    const neekoWithSessionLock = (addr, task) => {
        const lockKey = addr.toString();
        const prev = neekoSessionLocks.get(lockKey) || Promise.resolve();
        const next = prev.catch(() => {}).then(task);
        const cleanup = next.finally(() => {
            if (neekoSessionLocks.get(lockKey) === cleanup) {
                neekoSessionLocks.delete(lockKey);
            }
        });
        neekoSessionLocks.set(lockKey, cleanup);
        return next;
    };`
    );

    const decryptRe = /async decryptMessage\(\{\s*jid,\s*type,\s*ciphertext\s*\}\)\s*\{\s*const addr = jidToSignalProtocolAddress\(jid\);\s*(const session = new libsignal\.SessionCipher\(storage, addr\);[\s\S]*?return result;)\s*\},/;
    if (!decryptRe.test(out)) {
        throw new Error('[patch-baileys] No se encontró decryptMessage en Signal/libsignal.js');
    }
    out = out.replace(
        decryptRe,
        `async decryptMessage({ jid, type, ciphertext }) {
            const addr = jidToSignalProtocolAddress(jid);
            return neekoWithSessionLock(addr, async () => {
                $1
            });
        },`
    );

    const encryptRe = /async encryptMessage\(\{\s*jid,\s*data\s*\}\)\s*\{\s*const addr = jidToSignalProtocolAddress\(jid\);\s*(const cipher = new libsignal\.SessionCipher\(storage, addr\);[\s\S]*?return \{ type, ciphertext: Buffer\.from\(body, 'binary'\) \};)\s*\},/;
    if (!encryptRe.test(out)) {
        throw new Error('[patch-baileys] No se encontró encryptMessage en Signal/libsignal.js');
    }
    out = out.replace(
        encryptRe,
        `async encryptMessage({ jid, data }) {
            const addr = jidToSignalProtocolAddress(jid);
            return neekoWithSessionLock(addr, async () => {
                $1
            });
        },`
    );

    const injectRe = /async injectE2ESession\(\{\s*jid,\s*session\s*\}\)\s*\{([\s\S]*?await cipher\.initOutgoing\(session\);)\s*\},/;
    if (!injectRe.test(out)) {
        throw new Error('[patch-baileys] No se encontró injectE2ESession en Signal/libsignal.js');
    }
    out = out.replace(
        injectRe,
        `async injectE2ESession({ jid, session }) {
            const addr = jidToSignalProtocolAddress(jid);
            return neekoWithSessionLock(addr, async () => {$1
            });
        },`
    );

    const removePreKeyRe = /removePreKey\s*:\s*(?:async\s*)?\(\s*id\s*\)\s*=>\s*keys\.set\(\s*\{\s*['"]pre-key['"]\s*:\s*\{\s*\[id\]\s*:\s*null\s*\}\s*\}\s*\)/;
    if (!removePreKeyRe.test(out)) {
        throw new Error('[patch-baileys] No se encontró removePreKey en Signal/libsignal.js');
    }
    out = out.replace(
        removePreKeyRe,
        `removePreKey: (id) => {
            if (!globalThis.__neekoPendingPreKeyDeletes) {
                globalThis.__neekoPendingPreKeyDeletes = new Set();
            }
            const keyId = String(id);
            if (globalThis.__neekoPendingPreKeyDeletes.has(keyId)) {
                return Promise.resolve();
            }
            globalThis.__neekoPendingPreKeyDeletes.add(keyId);
            const timer = setTimeout(() => {
                globalThis.__neekoPendingPreKeyDeletes.delete(keyId);
                Promise.resolve(keys.set({ 'pre-key': { [id]: null } })).catch(() => {});
            }, 60_000);
            if (typeof timer.unref === 'function') timer.unref();
            return Promise.resolve();
        }`
    );

    return out;
});

// console.log('[patch-baileys] Proceso completado.');