import { spawn } from 'child_process';
import { writeFile, unlink, readFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { inspeccionarBufferWebp } from '#core/stickerInspector.js';
import {
    DEFAULT_PACK_NAME,
    DEFAULT_AUTHOR_NAME,
    construirExifWhatsApp,
    inyectarExifDirecto
} from '#core/stickerExif.js';

const MAX_WEBP_BYTES = 900 * 1024;
const MAX_FINAL_STICKER_BYTES = 980 * 1024;
const BITRATE_ALTO_KBPS = 2800;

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