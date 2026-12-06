const DEFAULT_PACK_ID = process.env.STICKER_PACK_ID || 'com.neeko.bot.pack';
export const DEFAULT_PACK_NAME = process.env.STICKER_PACK_NAME || 'Neeko || Bot';
export const DEFAULT_AUTHOR_NAME = process.env.STICKER_AUTHOR_NAME || 'Made by neeko uwu';

export function construirExifWhatsApp(packName, authorName) {
    const jsonPayload = JSON.stringify({
        'sticker-pack-id': DEFAULT_PACK_ID,
        'sticker-pack-name': String(packName || DEFAULT_PACK_NAME).slice(0, 100),
        'sticker-pack-publisher': String(authorName || DEFAULT_AUTHOR_NAME).slice(0, 100),
        'android-app-store-link': '',
        'ios-app-store-link': '',
        emojis: ['🦎']
    });

    const jsonBuffer = Buffer.from(jsonPayload, 'utf8');

    const exifAttr = Buffer.from([
        0x49, 0x49, 0x2a, 0x00,
        0x08, 0x00, 0x00, 0x00,
        0x01, 0x00,
        0x41, 0x57,
        0x07, 0x00,
        0x00, 0x00, 0x00, 0x00,
        0x16, 0x00, 0x00, 0x00
    ]);

    exifAttr.writeUInt32LE(jsonBuffer.length, 14);
    return Buffer.concat([exifAttr, jsonBuffer]);
}

function leerDimensionesFrame(fourCC, payload) {
    if (fourCC === 'VP8L' && payload.length >= 5 && payload[0] === 0x2f) {
        const bits = payload.readUInt32LE(1);
        const width = (bits & 0x3fff) + 1;
        const height = ((bits >> 14) & 0x3fff) + 1;
        const hasAlpha = Boolean((bits >> 28) & 1);
        return { width, height, hasAlpha };
    }

    if (fourCC === 'VP8 ' && payload.length >= 10 && payload[3] === 0x9d && payload[4] === 0x01 && payload[5] === 0x2a) {
        const width = payload.readUInt16LE(6) & 0x3fff;
        const height = payload.readUInt16LE(8) & 0x3fff;
        return { width, height, hasAlpha: false };
    }

    return { width: 512, height: 512, hasAlpha: true };
}

function crearChunkRiff(fourCC, payload) {
    const header = Buffer.alloc(8);
    header.write(fourCC, 0, 4, 'ascii');
    header.writeUInt32LE(payload.length, 4);
    const pad = payload.length % 2 === 1 ? Buffer.from([0x00]) : Buffer.alloc(0);
    return Buffer.concat([header, payload, pad]);
}

export function esWebpAnimado(webpBuffer) {
    if (
        !Buffer.isBuffer(webpBuffer) ||
        webpBuffer.length < 12 ||
        webpBuffer.toString('ascii', 0, 4) !== 'RIFF' ||
        webpBuffer.toString('ascii', 8, 12) !== 'WEBP'
    ) {
        return false;
    }

    let offset = 12;
    while (offset + 8 <= webpBuffer.length) {
        const fourCC = webpBuffer.toString('ascii', offset, offset + 4);
        const size = webpBuffer.readUInt32LE(offset + 4);
        if (offset + 8 + size > webpBuffer.length) break;

        if (fourCC === 'ANIM' || fourCC === 'ANMF') return true;
        if (fourCC === 'VP8X' && size >= 1 && (webpBuffer[offset + 8] & 0x02) !== 0) {
            return true;
        }

        offset += 8 + size + (size & 1);
    }

    return false;
}

export function inyectarExifDirecto(webpBuffer, exifData) {
    if (
        !Buffer.isBuffer(webpBuffer) ||
        webpBuffer.length < 12 ||
        webpBuffer.toString('ascii', 0, 4) !== 'RIFF' ||
        webpBuffer.toString('ascii', 8, 12) !== 'WEBP'
    ) {
        throw new Error('El archivo no es un contenedor WebP válido.');
    }

    const chunks = [];
    let vp8xPayload = null;
    let hasAlpha = false;
    let hasAnim = false;
    let hasIccp = false;
    let hasXmp = false;
    let width = 512;
    let height = 512;

    let offset = 12;
    while (offset + 8 <= webpBuffer.length) {
        const fourCC = webpBuffer.toString('ascii', offset, offset + 4);
        const size = webpBuffer.readUInt32LE(offset + 4);
        if (offset + 8 + size > webpBuffer.length) break;

        const payload = webpBuffer.subarray(offset + 8, offset + 8 + size);
        const paddedSize = size + (size & 1);
        offset += 8 + paddedSize;

        if (fourCC === 'EXIF') continue;

        if (fourCC === 'VP8X' && payload.length >= 10) {
            vp8xPayload = Buffer.from(payload);
            continue;
        }

        if (fourCC === 'ALPH') hasAlpha = true;
        if (fourCC === 'ANIM') hasAnim = true;
        if (fourCC === 'ICCP') hasIccp = true;
        if (fourCC === 'XMP ') hasXmp = true;

        if (fourCC === 'VP8 ' || fourCC === 'VP8L') {
            const dims = leerDimensionesFrame(fourCC, payload);
            width = dims.width;
            height = dims.height;
            if (dims.hasAlpha) hasAlpha = true;
        }

        chunks.push(crearChunkRiff(fourCC, payload));
    }

    if (vp8xPayload) {
        vp8xPayload[0] |= 0x08;
    } else {
        vp8xPayload = Buffer.alloc(10);
        const flags =
            0x08 |
            (hasAlpha ? 0x10 : 0x00) |
            (hasAnim ? 0x02 : 0x00) |
            (hasIccp ? 0x20 : 0x00) |
            (hasXmp ? 0x04 : 0x00);

        vp8xPayload.writeUInt32LE(flags, 0);
        const wMinus1 = Math.max(0, width - 1);
        const hMinus1 = Math.max(0, height - 1);
        vp8xPayload[4] = wMinus1 & 0xff;
        vp8xPayload[5] = (wMinus1 >> 8) & 0xff;
        vp8xPayload[6] = (wMinus1 >> 16) & 0xff;
        vp8xPayload[7] = hMinus1 & 0xff;
        vp8xPayload[8] = (hMinus1 >> 8) & 0xff;
        vp8xPayload[9] = (hMinus1 >> 16) & 0xff;
    }

    const vp8xChunk = crearChunkRiff('VP8X', vp8xPayload);
    const exifChunk = crearChunkRiff('EXIF', exifData);

    const cuerpo = Buffer.concat([vp8xChunk, ...chunks, exifChunk]);
    const riffHeader = Buffer.alloc(12);
    riffHeader.write('RIFF', 0, 4, 'ascii');
    riffHeader.writeUInt32LE(4 + cuerpo.length, 4);
    riffHeader.write('WEBP', 8, 4, 'ascii');

    return Buffer.concat([riffHeader, cuerpo]);
}