import { spawn } from 'child_process';
import { writeFile, unlink, readFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { inspeccionarBufferWebp } from '#core/stickerInspector.js';

const MAX_WEBP_BYTES = 900 * 1024;
const MAX_FINAL_STICKER_BYTES = 980 * 1024;
const BITRATE_ALTO_KBPS = 2800;

const DEFAULT_PACK_ID = process.env.STICKER_PACK_ID || 'com.neeko.bot.pack';
const DEFAULT_PACK_NAME = process.env.STICKER_PACK_NAME || 'Neeko || Bot';
const DEFAULT_AUTHOR_NAME = process.env.STICKER_AUTHOR_NAME || 'Made by neeko uwu';

function construirExifWhatsApp(packName, authorName) {
    const jsonPayload = JSON.stringify({
        'sticker-pack-id': DEFAULT_PACK_ID,
        'sticker-pack-name': String(packName || DEFAULT_PACK_NAME).slice(0, 100),
        'sticker-pack-publisher': String(authorName || DEFAULT_AUTHOR_NAME).slice(0, 100),
        'android-app-store-link': '',
        'ios-app-store-link': '',
        emojis: ['🦎']
    });

    const jsonBuffer = Buffer.from(jsonPayload, 'utf8');

    // Cabecera TIFF Little-Endian con el tag propietario de WhatsApp: 0x5741 (0x41, 0x57)
    const exifAttr = Buffer.from([
        0x49, 0x49, 0x2a, 0x00, // 'II' + 42
        0x08, 0x00, 0x00, 0x00, // Offset primer IFD = 8
        0x01, 0x00,             // Número de entradas IFD = 1
        0x41, 0x57,             // Tag 0x5741 (WhatsApp Sticker Metadata)
        0x07, 0x00,             // Tipo UNDEFINED (7)
        0x00, 0x00, 0x00, 0x00, // Longitud del JSON (se escribe abajo en LE)
        0x16, 0x00, 0x00, 0x00  // Offset del JSON = 22 bytes (0x16)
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

function inyectarExifDirecto(webpBuffer, exifData) {
    if (
        !Buffer.isBuffer(webpBuffer) ||
        webpBuffer.length < 12 ||
        webpBuffer.toString('ascii', 0, 4) !== 'RIFF' ||
        webpBuffer.toString('ascii', 8, 12) !== 'WEBP'
    ) {
        throw new Error('El archivo generado por ffmpeg no es un contenedor WebP válido.');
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

function obtenerDuracionVideo(inputPath, fallbackSeg = 5) {
    return new Promise((resolve) => {
        const proc = spawn(
            'ffprobe',
            [
                '-v', 'error',
                '-show_entries', 'format=duration',
                '-of', 'default=noprint_wrappers=1:nokey=1',
                inputPath
            ],
            { windowsHide: true }
        );

        let stdout = '';
        const timer = setTimeout(() => {
            proc.kill('SIGKILL');
            resolve(fallbackSeg);
        }, 10000);

        proc.stdout.on('data', (chunk) => {
            stdout += chunk.toString();
        });

        proc.on('error', () => {
            clearTimeout(timer);
            resolve(fallbackSeg);
        });

        proc.on('close', (code) => {
            clearTimeout(timer);
            if (code !== 0) return resolve(fallbackSeg);
            const dur = Number.parseFloat(stdout.trim());
            resolve(Number.isFinite(dur) && dur > 0 ? dur : fallbackSeg);
        });
    });
}

function calcularPerfilCalidad(duracionSeg, bitrateKbps = 0) {
    if (duracionSeg <= 3.5) {
        return { fps: 15, quality: 75, compressionLevel: 4, preFiltrado: false };
    }
    if (duracionSeg <= 5.5) {
        return { fps: 12, quality: 58, compressionLevel: 4, preFiltrado: false };
    }
    if (duracionSeg <= 7.5) {
        return { fps: 11, quality: 30, compressionLevel: 4, preFiltrado: false };
    }
    if (bitrateKbps >= BITRATE_ALTO_KBPS) {
        return { fps: 10, quality: 16, compressionLevel: 5, preFiltrado: true };
    }
    return { fps: 12, quality: 20, compressionLevel: 4, preFiltrado: false };
}

function ejecutarFfmpegWebp(inputPath, outputPath, esVideo, { maxDuration, fps, quality, compressionLevel }) {
    return new Promise((resolve, reject) => {
        const escalaBase =
            'scale=512:512:force_original_aspect_ratio=decrease,' +
            'pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000,' +
            'format=rgba';

        const vf = esVideo ? `fps=${fps},${escalaBase}` : escalaBase;

        const args = esVideo
            ? [
                  '-y',
                  '-t', String(maxDuration),
                  '-i', inputPath,
                  '-vf', vf,
                  '-c:v', 'libwebp',
                  '-quality', String(quality),
                  '-compression_level', String(compressionLevel),
                  '-loop', '0',
                  '-preset', 'default',
                  '-an',
                  '-fps_mode', 'passthrough',
                  outputPath
              ]
            : [
                  '-y',
                  '-i', inputPath,
                  '-vf', vf,
                  '-c:v', 'libwebp',
                  '-quality', '80',
                  '-compression_level', '4',
                  '-preset', 'picture',
                  '-an',
                  outputPath
              ];

        const proc = spawn('ffmpeg', args, { windowsHide: true });

        let stderr = '';
        proc.stderr.on('data', (chunk) => {
            stderr = (stderr + chunk.toString()).slice(-3000);
        });

        proc.on('error', (err) => {
            reject(new Error(`No se pudo ejecutar ffmpeg: ${err.message}`));
        });

        proc.on('close', (code) => {
            if (code !== 0) {
                reject(new Error(`ffmpeg terminó con código ${code}: ${stderr.slice(-400)}`));
            } else {
                resolve();
            }
        });
    });
}

async function convertirConFfmpeg(bufferEntrada, esVideo = false, metadata = {}) {
    const id = randomUUID();
    const extEntrada = esVideo ? 'mp4' : 'img';
    const inputPath = join(tmpdir(), `sticker-in-${id}.${extEntrada}`);
    const outputPath = join(tmpdir(), `sticker-out-${id}.webp`);

    const maxDuration = Math.min(10, Math.max(1, Number(metadata.maxDuration) || 10));

    const limpiar = async () => {
        await unlink(inputPath).catch(() => {});
        await unlink(outputPath).catch(() => {});
    };

    try {
        await writeFile(inputPath, bufferEntrada);

        let perfil = { fps: 12, quality: 80, compressionLevel: 4, preFiltrado: false };
        let duracionEfectiva = maxDuration;

        if (esVideo) {
            const fallbackHint = Number(metadata.durationHint) || maxDuration;
            const duracionReal = await obtenerDuracionVideo(inputPath, fallbackHint);
            duracionEfectiva = Math.min(maxDuration, Math.max(0.5, duracionReal));

            const duracionParaBitrate = duracionReal > 0 ? duracionReal : duracionEfectiva;
            const bitrateKbps = (bufferEntrada.length * 8) / (duracionParaBitrate * 1000);

            perfil = calcularPerfilCalidad(duracionEfectiva, bitrateKbps);
        }

        await ejecutarFfmpegWebp(inputPath, outputPath, esVideo, {
            maxDuration: duracionEfectiva,
            ...perfil
        });

        let outBuffer = await readFile(outputPath);

        if (esVideo && outBuffer.length > MAX_WEBP_BYTES) {
            const perfilRespaldo = duracionEfectiva <= 7.5
                ? { fps: 10, quality: 14, compressionLevel: 5 }
                : { fps: 9, quality: 9, compressionLevel: 6 };

            await ejecutarFfmpegWebp(inputPath, outputPath, true, {
                maxDuration: duracionEfectiva,
                ...perfilRespaldo
            });

            outBuffer = await readFile(outputPath);
        }

        await limpiar();

        const diagnosticoPre = inspeccionarBufferWebp(outBuffer, 'Post-FFmpeg');
        const exifData = construirExifWhatsApp(
            metadata.packName ?? DEFAULT_PACK_NAME,
            metadata.authorName ?? DEFAULT_AUTHOR_NAME
        );
        const webpConExif = inyectarExifDirecto(outBuffer, exifData);
        const diagnosticoPost = inspeccionarBufferWebp(webpConExif, 'Post-EXIF');

        if (esVideo && webpConExif.length > MAX_FINAL_STICKER_BYTES) {
            const pesoExcedidoKB = (webpConExif.length / 1024).toFixed(1);
            throw new Error(
                `STICKER_MUY_PESADO:El sticker animado pesa ${pesoExcedidoKB} KB incluso tras comprimirlo y WhatsApp lo congelaría. Recorta el video o usa uno con menos movimiento.`
            );
        }

        return { webpConExif, diagnosticoPre, diagnosticoPost };
    } catch (err) {
        await limpiar();
        throw err;
    }
}

function enviarYSalir(payload) {
    if (typeof process.send === 'function') {
        try {
            process.send(payload, undefined, undefined, () => {
                process.exit(payload?.ok ? 0 : 1);
            });
            setTimeout(() => process.exit(payload?.ok ? 0 : 1), 1500).unref();
        } catch {
            process.exit(payload?.ok ? 0 : 1);
        }
    } else {
        process.exit(payload?.ok ? 0 : 1);
    }
}

process.on('message', (payload) => {
    void (async () => {
        try {
            if (!payload || typeof payload.bufferBase64 !== 'string' || !payload.bufferBase64.length) {
                throw new Error('Payload inválido recibido en el worker de stickers');
            }

            const bufferEntrada = Buffer.from(payload.bufferBase64, 'base64');
            if (!bufferEntrada.length) {
                throw new Error('Buffer de entrada vacío en el worker de stickers');
            }

            const { webpConExif, diagnosticoPre, diagnosticoPost } = await convertirConFfmpeg(
                bufferEntrada,
                Boolean(payload.esVideo),
                {
                    packName: payload.packName,
                    authorName: payload.authorName,
                    maxDuration: payload.maxDuration,
                    durationHint: payload.durationHint
                }
            );

            enviarYSalir({
                ok: true,
                bufferBase64: webpConExif.toString('base64'),
                diagnosticoPre,
                diagnosticoPost
            });
        } catch (error) {
            console.error('Error en worker de sticker:', error);
            enviarYSalir({
                ok: false,
                error: error?.message || 'Error al convertir el medio con ffmpeg'
            });
        }
    })();
});