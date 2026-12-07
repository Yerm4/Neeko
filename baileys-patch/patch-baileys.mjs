import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

const baseDir = resolve('node_modules/@whiskeysockets/baileys/lib');

function patchFile(relPath, marker, transformFn) {
    const fullPath = resolve(baseDir, relPath);
    if (!existsSync(fullPath)) {
        console.warn(`[patch-baileys] No encontrado: ${relPath}`);
        return;
    }
    const original = readFileSync(fullPath, 'utf8');
    if (original.includes(marker)) {
        console.log(`[patch-baileys] Ya aplicado (${marker}) en ${relPath}`);
        return;
    }
    const updated = transformFn(original);
    if (!updated || updated === original) {
        console.warn(`[patch-baileys] Patrón no coincidió en ${relPath} (revisar versión)`);
        return;
    }
    writeFileSync(fullPath, updated, 'utf8');
    console.log(`[patch-baileys] Parche aplicado correctamente: ${marker} -> ${relPath}`);
}

// 1. PR #2763 + digao-lanches-bot#2: Fallback LID <-> PN en decryptMessageNode
patchFile('Utils/decode-wa-message.js', 'NEEKO_LID_PN_FALLBACK_V1', (src) => {
    const pattern = /case\s+['"]pkmsg['"]\s*:\s*case\s+['"]msg['"]\s*:\s*\{?\s*const\s+user\s*=\s*isJidUser\(sender\)\s*\?\s*sender\s*:\s*author\s*;\s*msgBuffer\s*=\s*await\s+repository\.decryptMessage\(\{\s*jid:\s*user\s*,\s*type:\s*e2eType\s*,\s*ciphertext:\s*content\s*,?\s*\}\)\s*;\s*break\s*;\s*\}?/g;

    return src.replace(pattern, `case 'pkmsg':
case 'msg': {
    // NEEKO_LID_PN_FALLBACK_V1
    const user = isJidUser(sender) ? sender : author;
    try {
        msgBuffer = await repository.decryptMessage({
            jid: user,
            type: e2eType,
            ciphertext: content
        });
    } catch (primaryErr) {
        const isLid = user.endsWith('@lid');
        let altUser = isLid
            ? (stanza.attrs.participant_pn || stanza.attrs.sender_pn || stanza.attrs.peer_recipient_pn)
            : (stanza.attrs.participant_lid || stanza.attrs.sender_lid || stanza.attrs.peer_recipient_lid);
        if (!altUser || altUser === user) {
            throw primaryErr;
        }
        const deviceMatch = user.match(/^[^:]+:(\\d+)@/);
        if (deviceMatch && !altUser.includes(':')) {
            altUser = altUser.replace('@', ':' + deviceMatch[1] + '@');
        }
        try {
            msgBuffer = await repository.decryptMessage({
                jid: altUser,
                type: e2eType,
                ciphertext: content
            });
        } catch {
            throw primaryErr;
        }
    }
    break;
}`);
});

// 2. Issue #2917 / PR #2923: Usar pipeline() en downloadEncryptedContent para evitar hang de server_sync
patchFile('Utils/messages-media.js', 'NEEKO_PIPELINE_STREAM_V1', (src) => {
    let updated = src;
    if (!updated.includes('pipeline')) {
        updated = `import { pipeline } from 'stream';\n` + updated;
    }
    updated = updated.replace(
        /return\s+fetched\.pipe\(\s*output\s*,\s*\{\s*end:\s*true\s*\}\s*\)\s*;?/g,
        `// NEEKO_PIPELINE_STREAM_V1\n    pipeline(fetched, output, () => {});\n    return output;`
    );
    return updated;
});

// 3. Issue #2954 / PR #2926 / Issue #2810: Drenar lotes offline > 100 y corregir offline="0"
patchFile('Socket/socket.js', 'NEEKO_OFFLINE_BATCH_V1', (src) => {
    let updated = src;
    updated = updated.replace(
        /!!node\.attrs\.offline\b/g,
        `/* NEEKO_OFFLINE_BATCH_V1 */ (node.attrs.offline !== undefined && node.attrs.offline !== '0')`
    );
    updated = updated.replace(
        /sendNode\(\{\s*tag:\s*['"]ib['"]\s*,\s*attrs:\s*\{\}\s*,\s*content:\s*\[\{\s*tag:\s*['"]offline_batch['"]\s*,\s*attrs:\s*\{\s*count:\s*['"]100['"]\s*\}\s*\}\]\s*\}\)/g,
        `(() => {
            // NEEKO_OFFLINE_BATCH_V1
            const reqBatch = () => sendNode({ tag: 'ib', attrs: {}, content: [{ tag: 'offline_batch', attrs: { count: '100' } }] }).catch(() => {});
            reqBatch();
            if (!ws._neekoOfflineTimer) {
                ws._neekoOfflineTimer = setInterval(reqBatch, 8000);
            }
            return Promise.resolve();
        })()`
    );
    updated = updated.replace(
        /ws\.on\(\s*['"]CB:ib,,offline['"]\s*,\s*\(\)\s*=>\s*\{/g,
        `ws.on('CB:ib,,offline', () => { if (ws._neekoOfflineTimer) { clearInterval(ws._neekoOfflineTimer); ws._neekoOfflineTimer = null; }`
    );
    return updated;
});

// 4. Issue #2858 / PR #2866: Enviar ACK a stanzas <status>
patchFile('Socket/messages-recv.js', 'NEEKO_STATUS_ACK_V1', (src) => {
    return src.replace(
        /ws\.on\(\s*['"]CB:notification['"]\s*,/g,
        `// NEEKO_STATUS_ACK_V1\n    ws.on('CB:status', (node) => sendMessageAck(node));\n    ws.on('CB:notification',`
    );
});

// 5. Issue #2340 / PR #2372 (adaptado a 6.7.24): Mutex por dirección Signal + Grace period de 60s en PreKeys
patchFile('Signal/libsignal.js', 'NEEKO_SESSION_STABILITY_V2', (src) => {
    // Si ya tiene V1 aplicado en node_modules, actualizar solo la rama cleanup y el marcador a V2
    if (src.includes('NEEKO_SESSION_STABILITY_V1')) {
        return src
            .replace('NEEKO_SESSION_STABILITY_V1', 'NEEKO_SESSION_STABILITY_V2')
            .replace(
                'const cleanup = next.finally(() => {',
                'const cleanup = next.then(() => {}, () => {}).finally(() => {'
            );
    }

    let out = src;

    const repoHeaderRe = /function makeLibSignalRepository\(auth\)\s*\{\s*const storage = signalStorage\(auth\);/;
    if (!repoHeaderRe.test(out)) return src;
    out = out.replace(
        repoHeaderRe,
        `function makeLibSignalRepository(auth) {
    // NEEKO_SESSION_STABILITY_V2
    const storage = signalStorage(auth);
    const neekoSessionLocks = new Map();
    const neekoWithSessionLock = (addr, task) => {
        const lockKey = addr.toString();
        const prev = neekoSessionLocks.get(lockKey) || Promise.resolve();
        const next = prev.catch(() => {}).then(task);
        const cleanup = next.then(() => {}, () => {}).finally(() => {
            if (neekoSessionLocks.get(lockKey) === cleanup) {
                neekoSessionLocks.delete(lockKey);
            }
        });
        neekoSessionLocks.set(lockKey, cleanup);
        return next;
    };`
    );

    const decryptRe = /async decryptMessage\(\{\s*jid,\s*type,\s*ciphertext\s*\}\)\s*\{\s*const addr = jidToSignalProtocolAddress\(jid\);\s*(const session = new libsignal\.SessionCipher\(storage, addr\);[\s\S]*?return result;)\s*\},/;
    if (!decryptRe.test(out)) return src;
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
    if (!encryptRe.test(out)) return src;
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
    if (!injectRe.test(out)) return src;
    out = out.replace(
        injectRe,
        `async injectE2ESession({ jid, session }) {
            const addr = jidToSignalProtocolAddress(jid);
            return neekoWithSessionLock(addr, async () => {$1
            });
        },`
    );

    const removePreKeyRe = /removePreKey\s*:\s*(?:async\s*)?\(\s*id\s*\)\s*=>\s*keys\.set\(\s*\{\s*['"]pre-key['"]\s*:\s*\{\s*\[id\]\s*:\s*null\s*\}\s*\}\s*\)/;
    if (!removePreKeyRe.test(out)) return src;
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

// 6. Decodificar campo 26 (AudioMessage) dentro de StickerMessage para robar sound stickers externos
patchFile('../WAProto/index.js', 'NEEKO_SOUND_STICKER_DECODE_V1', (src) => {
    const stickerDecodeRe = /(StickerMessage\.decode\s*=\s*function\s+decode\([\s\S]*?\b(\w+)\s*=\s*new\s+(?:[\w$.]+\.)?StickerMessage\(\)[\s\S]*?)(default:\s*(\w+)\.skipType\((\w+)\s*&\s*7\);)/;
    const match = src.match(stickerDecodeRe);
    if (!match) return src;

    const [, beforeDefault, msgVar, defaultClause, readerVar] = match;
    const replacement =
        `${beforeDefault}case 26:\n` +
        `                        // NEEKO_SOUND_STICKER_DECODE_V1\n` +
        `                        ${msgVar}.audioMessage = $root.proto.Message.AudioMessage.decode(${readerVar}, ${readerVar}.uint32());\n` +
        `                        break;\n` +
        `                    ${defaultClause}`;

    return src.replace(stickerDecodeRe, () => replacement);
});