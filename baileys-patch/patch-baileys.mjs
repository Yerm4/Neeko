import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function resolveFirstExisting(candidates) {
    for (const candidate of candidates) {
        if (candidate && existsSync(candidate)) {
            return candidate;
        }
    }
    return null;
}

function patchAbsoluteFile(fullPath, label, marker, transformFn) {
    if (!fullPath || !existsSync(fullPath)) {
        console.warn(`[patch-baileys] No encontrado: ${label}`);
        return;
    }
    const original = readFileSync(fullPath, 'utf8');
    if (original.includes(marker)) {
        console.log(`[patch-baileys] Ya aplicado (${marker}) en ${label}`);
        return;
    }
    const updated = transformFn(original);
    if (!updated || updated === original) {
        console.warn(`[patch-baileys] Patrón no coincidió en ${label} (revisar versión)`);
        return;
    }
    writeFileSync(fullPath, updated, 'utf8');
    console.log(`[patch-baileys] Parche aplicado correctamente: ${marker} -> ${label}`);
}

// 1. Drenar lotes offline > 100 cada 8s y corregir offline="0" en Baileys 7.2.0
const socketPath = resolveFirstExisting([
    resolve('node_modules/@whiskeysockets/baileys/lib/Socket/socket.js'),
    resolve('node_modules/@whiskeysockets/baileys/dist/Socket/socket.js')
]);

patchAbsoluteFile(socketPath, 'Socket/socket.js', 'NEEKO_OFFLINE_BATCH_V2', (src) => {
    let updated = src;

    updated = updated.replace(
        /(?:!!|Boolean\()\s*node\.attrs\.offline\s*\)?/g,
        `/* NEEKO_OFFLINE_BATCH_V2 */ (node.attrs.offline !== undefined && node.attrs.offline !== '0')`
    );

    updated = updated.replace(
        /sendNode\(\{\s*tag:\s*['"]ib['"]\s*,\s*attrs:\s*\{\}\s*,\s*content:\s*\[\{\s*tag:\s*['"]offline_batch['"]\s*,\s*attrs:\s*\{\s*count:\s*['"]100['"]\s*\}\s*\}\]\s*\}\)/g,
        `(() => {
            // NEEKO_OFFLINE_BATCH_V2
            const reqBatch = () => sendNode({ tag: 'ib', attrs: {}, content: [{ tag: 'offline_batch', attrs: { count: '100' } }] }).catch(() => {});
            reqBatch();
            if (!ws._neekoOfflineTimer) {
                ws._neekoOfflineTimer = setInterval(reqBatch, 8000);
                ws._neekoOfflineTimer.unref?.();
                ws.once?.('close', () => {
                    if (ws._neekoOfflineTimer) {
                        clearInterval(ws._neekoOfflineTimer);
                        ws._neekoOfflineTimer = null;
                    }
                });
            }
            return Promise.resolve();
        })()`
    );

    updated = updated.replace(
        /(\.on\(\s*['"]CB:ib,,offline['"]\s*,\s*\([^)]*\)\s*=>\s*\{)/g,
        `$1 if (ws._neekoOfflineTimer) { clearInterval(ws._neekoOfflineTimer); ws._neekoOfflineTimer = null; }`
    );

    return updated;
});

// 2. Verificar si protococktail decodifica el campo 26 (audioMessage) en StickerMessage
let resolvedProtococktail = null;
try {
    resolvedProtococktail = fileURLToPath(import.meta.resolve('protococktail'));
} catch {
    // Fallback por ruta relativa
}

const protococktailPath = resolveFirstExisting([
    resolvedProtococktail,
    resolve('node_modules/protococktail/index.js'),
    resolve('node_modules/protococktail/dist/index.js'),
    resolve('node_modules/@whiskeysockets/baileys/node_modules/protococktail/index.js')
]);

if (protococktailPath) {
    const protoSrc = readFileSync(protococktailPath, 'utf8');
    const yaSoportaAudioSticker =
        /StickerMessage[\s\S]{0,4000}audioMessage/.test(protoSrc) ||
        protoSrc.includes('NEEKO_SOUND_STICKER_DECODE_V2');

    if (yaSoportaAudioSticker) {
        console.log('[patch-baileys] protococktail ya soporta StickerMessage.audioMessage.');
    } else {
        patchAbsoluteFile(protococktailPath, 'protococktail', 'NEEKO_SOUND_STICKER_DECODE_V2', (src) => {
            // Caso A: Esquema generado estilo protobufjs (switch sobre tag >>> 3)
            const switchDecodeRe = /(StickerMessage\.decode\s*=\s*function\s+decode\([\s\S]*?\b(\w+)\s*=\s*new\s+(?:[\w$.]+\.)?StickerMessage\(\)[\s\S]*?)(default:\s*(\w+)\.skipType\((\w+)\s*&\s*7\);)/;
            const switchMatch = src.match(switchDecodeRe);
            if (switchMatch) {
                const [, beforeDefault, msgVar, defaultClause, readerVar] = switchMatch;
                const replacement =
                    `${beforeDefault}case 26:\n` +
                    `                        // NEEKO_SOUND_STICKER_DECODE_V2\n` +
                    `                        ${msgVar}.audioMessage = AudioMessage.decode(${readerVar}, ${readerVar}.uint32());\n` +
                    `                        break;\n` +
                    `                    ${defaultClause}`;
                return src.replace(switchDecodeRe, () => replacement);
            }

            // Caso B: Esquema declarativo protococktail v2 (campos por número en StickerMessage)
            const tableDecodeRe = /(StickerMessage[\s\S]{0,2500}?\b19\s*:\s*\{[^}]+\}\s*,?)/;
            const tableMatch = src.match(tableDecodeRe);
            if (tableMatch) {
                return src.replace(
                    tableDecodeRe,
                    `$1\n            /* NEEKO_SOUND_STICKER_DECODE_V2 */ 26: { name: 'audioMessage', type: () => AudioMessage },`
                );
            }

            return src;
        });
    }
} else {
    console.warn('[patch-baileys] No se encontró protococktail (se inspeccionará tras npm install).');
}