import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { downloadMediaMessage, jidNormalizedUser } from '@whiskeysockets/baileys';
import pino from 'pino';
import WebP from 'node-webpmux';
import {
    safelyResponse,
    marcarLeidoSeguro,
    actualizarPresenciaSegura
} from '#core/response.js';
import { getContextInfo, extraerContenidoMensaje } from '#core/helpers.js';
import { esWebpAnimado } from '#core/stickerExif.js';
import { resolverAudioParaSticker } from '#core/soundSticker.js';

const execFileAsync = promisify(execFile);
const MAX_TOVID_AUDIO_SEC = 30;

function resolverColorFondo(rawText = '') {
    const tokens = String(rawText).trim().split(/\s+/).slice(1);
    for (const token of tokens) {
        const norm = token.toLowerCase();
        if (norm === 'white' || norm === 'blanco') return 'white';
        if (norm === 'black' || norm === 'negro') return 'black';
    }
    return 'black';
}

function extraerStickerMessage(mensajeObj) {
    const contenido = extraerContenidoMensaje(mensajeObj);
    return (
        contenido.stickerMessage ||
        contenido.lottieStickerMessage?.message?.stickerMessage ||
        contenido.associatedChildMessage?.message?.stickerMessage ||
        contenido.groupStatusMessageV2?.message?.stickerMessage ||
        null
    );
}

function esContenedorWebp(buf) {
    return (
        Buffer.isBuffer(buf) &&
        buf.length >= 12 &&
        buf.toString('ascii', 0, 4) === 'RIFF' &&
        buf.toString('ascii', 8, 12) === 'WEBP'
    );
}

async function obtenerDuracionAudioArchivo(audioPath, fallbackSeg = 5) {
    try {
        const { stdout } = await execFileAsync(
            'ffprobe',
            [
                '-v', 'error',
                '-show_entries', 'format=duration',
                '-of', 'default=noprint_wrappers=1:nokey=1',
                audioPath
            ],
            { timeout: 8_000 }
        );
        const dur = Number.parseFloat(stdout.trim());
        if (Number.isFinite(dur) && dur > 0.2) {
            return Math.min(MAX_TOVID_AUDIO_SEC, Number(dur.toFixed(2)));
        }
    } catch {
        // Usar fallback
    }
    return Math.min(MAX_TOVID_AUDIO_SEC, Math.max(1, Number(fallbackSeg) || 5));
}

function analizarFramesWebp(webpBuffer) {
    let canvasWidth = 512;
    let canvasHeight = 512;
    const frames = [];

    if (!esContenedorWebp(webpBuffer)) {
        return { canvasWidth, canvasHeight, frames };
    }

    let offset = 12;
    while (offset + 8 <= webpBuffer.length) {
        const fourCC = webpBuffer.toString('ascii', offset, offset + 4);
        const size = webpBuffer.readUInt32LE(offset + 4);
        if (offset + 8 + size > webpBuffer.length) break;

        const payload = webpBuffer.subarray(offset + 8, offset + 8 + size);

        if (fourCC === 'VP8X' && size >= 10) {
            canvasWidth = (payload[4] | (payload[5] << 8) | (payload[6] << 16)) + 1;
            canvasHeight = (payload[7] | (payload[8] << 8) | (payload[9] << 16)) + 1;
        } else if (fourCC === 'ANMF' && size >= 16) {
            const x = (payload[0] | (payload[1] << 8) | (payload[2] << 16)) * 2;
            const y = (payload[3] | (payload[4] << 8) | (payload[5] << 16)) * 2;
            const width = (payload[6] | (payload[7] << 8) | (payload[8] << 16)) + 1;
            const height = (payload[9] | (payload[10] << 8) | (payload[11] << 16)) + 1;
            const rawDelay = payload[12] | (payload[13] << 8) | (payload[14] << 16);
            const flags = payload[15];

            frames.push({
                x,
                y,
                width,
                height,
                delayMs: Math.max(20, rawDelay || 100),
                dispose: flags & 0x01
            });
        }

        offset += 8 + size + (size & 1);
    }

    return { canvasWidth, canvasHeight, frames };
}

async function compositarFramesDelta(tempDir, framePaths, meta, colorFondo = 'black') {
    const { canvasWidth, canvasHeight, frames } = meta;
    const widthPar = Math.max(2, Math.floor(canvasWidth / 2) * 2);
    const heightPar = Math.max(2, Math.floor(canvasHeight / 2) * 2);

    const baseLienzo = path.join(tempDir, `base_${colorFondo}.png`);
    await execFileAsync(
        'ffmpeg',
        ['-y', '-f', 'lavfi', '-i', `color=c=${colorFondo}:s=${widthPar}x${heightPar}`, '-frames:v', '1', baseLienzo],
        { timeout: 15_000 }
    );

    const compositados = [];
    let lienzoActual = baseLienzo;

    for (let i = 0; i < framePaths.length; i++) {
        const info = frames[i] || { x: 0, y: 0, dispose: 1 };
        const salidaFrame = path.join(tempDir, `comp_${String(i).padStart(4, '0')}.png`);

        await execFileAsync(
            'ffmpeg',
            [
                '-y',
                '-i', lienzoActual,
                '-i', framePaths[i],
                '-filter_complex', `[0:v][1:v]overlay=${info.x}:${info.y}:format=auto`,
                '-frames:v', '1',
                salidaFrame
            ],
            { timeout: 15_000 }
        );

        compositados.push(salidaFrame);
        lienzoActual = info.dispose === 1 ? baseLienzo : salidaFrame;
    }

    return compositados;
}

export const toVidCmd = {
    name: 'tovid',
    triggers: ['!tovid', '!tomp4', '!tovideo', '!stickervid'],
    cooldown: 6 * 1000,
    onlyAuthorized: false,
    onlyGroup: false,

    async execute(ctx) {
        const { sock, msg, chatId, rawText } = ctx;
        const ctxInfo = getContextInfo(msg);
        const mensajeCitado = ctxInfo?.quotedMessage;
        const stickerCitado = mensajeCitado ? extraerStickerMessage(mensajeCitado) : null;

        if (!stickerCitado) {
            await safelyResponse(
                sock,
                msg,
                'Responde a un sticker animado con *!tovid* (o *!tovid white* / *!tovid black*) para convertirlo en video.',
                true
            );
            return;
        }

        const colorFondo = resolverColorFondo(rawText);
        const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neeko-tovid-'));
        const concatPath = path.join(tempDir, 'frames.txt');
        const mp4Path = path.join(tempDir, 'salida.mp4');

        try {
            await marcarLeidoSeguro(sock, msg);
            await actualizarPresenciaSegura(sock, chatId, 'composing');

            const quotedParticipant = ctxInfo.participant ? jidNormalizedUser(ctxInfo.participant) : '';
            const selfIds = new Set(
                [
                    ...(sock.neekoIds || []),
                    sock.neekoJid,
                    sock.neekoLid,
                    sock.user?.id ? jidNormalizedUser(sock.user.id) : null,
                    sock.user?.lid ? jidNormalizedUser(sock.user.lid) : null,
                    sock.user?.phoneNumber ? jidNormalizedUser(sock.user.phoneNumber) : null
                ].filter(Boolean)
            );
            const isFromMe = Boolean(quotedParticipant && selfIds.has(quotedParticipant));

            const quotedKey = {
                remoteJid: chatId,
                fromMe: isFromMe,
                id: ctxInfo.stanzaId,
                participant: ctxInfo.participant
            };

            const webpBuffer = await downloadMediaMessage(
                {
                    key: quotedKey,
                    message: { ...mensajeCitado, stickerMessage: stickerCitado }
                },
                'buffer',
                {},
                {
                    logger: pino({ level: 'silent' }),
                    reuploadRequest: sock.updateMediaMessage
                }
            );

            if (!esContenedorWebp(webpBuffer)) {
                await actualizarPresenciaSegura(sock, chatId, 'paused');
                await safelyResponse(
                    sock,
                    msg,
                    'Ese sticker usa formato vectorial (Lottie) y no se puede convertir a video.',
                    true
                );
                return;
            }

            const audioResuelto = await resolverAudioParaSticker(sock, {
                quotedKey,
                stanzaId: ctxInfo.stanzaId,
                stickerCitado,
                webpBuffer
            });

            const esAnimado = esWebpAnimado(webpBuffer) || Boolean(stickerCitado.isAnimated);

            console.log('[ToVid Debug] Iniciando conversión:', {
                esAnimado,
                colorFondo,
                conAudio: Boolean(audioResuelto?.audioBuffer),
                origenAudio: audioResuelto?.source || null,
                audioBytes: audioResuelto?.audioBuffer?.length || 0
            });

            if (!esAnimado && !audioResuelto?.audioBuffer) {
                await actualizarPresenciaSegura(sock, chatId, 'paused');
                await safelyResponse(
                    sock,
                    msg,
                    'Ese sticker es estático. Usa *!toimg* para convertirlo en imagen.',
                    true
                );
                return;
            }

            let audioPath = null;
            let duracionAudioSeg = 0;

            if (audioResuelto?.audioBuffer) {
                audioPath = path.join(tempDir, 'audio.ogg');
                await fs.writeFile(audioPath, audioResuelto.audioBuffer);
                duracionAudioSeg = await obtenerDuracionAudioArchivo(
                    audioPath,
                    audioResuelto.audioDuration || 5
                );
            }

            // Caso 1: Sticker estático con pista de audio
            if (!esAnimado && audioPath) {
                const staticWebpPath = path.join(tempDir, 'static.webp');
                const staticPngPath = path.join(tempDir, 'static.png');
                await fs.writeFile(staticWebpPath, webpBuffer);

                await execFileAsync(
                    'ffmpeg',
                    ['-y', '-i', staticWebpPath, '-frames:v', '1', staticPngPath],
                    { timeout: 15_000 }
                );

                await execFileAsync(
                    'ffmpeg',
                    [
                        '-y',
                        '-loop', '1',
                        '-t', String(duracionAudioSeg),
                        '-i', staticPngPath,
                        '-i', audioPath,
                        '-vf', `format=rgba,split[fg][bg];[bg]drawbox=c=${colorFondo}@1.0:t=fill:replace=1[bg_solid];[bg_solid][fg]overlay=format=rgb,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p`,
                        '-c:v', 'libx264',
                        '-preset', 'veryfast',
                        '-crf', '23',
                        '-pix_fmt', 'yuv420p',
                        '-c:a', 'aac',
                        '-b:a', '128k',
                        '-ac', '2',
                        '-ar', '44100',
                        '-shortest',
                        '-movflags', '+faststart',
                        mp4Path
                    ],
                    { timeout: 45_000, maxBuffer: 15 * 1024 * 1024 }
                );

                const videoBuffer = await fs.readFile(mp4Path);
                await actualizarPresenciaSegura(sock, chatId, 'paused');

                await sock.sendMessage(
                    chatId,
                    {
                        video: videoBuffer,
                        mimetype: 'video/mp4',
                        gifPlayback: false
                    },
                    { quoted: msg }
                );
                return;
            }

            // Caso 2: Sticker animado (con o sin audio)
            const meta = analizarFramesWebp(webpBuffer);

            const img = new WebP.Image();
            await img.load(webpBuffer);
            await img.demux({ path: tempDir, prefix: 'frame' });

            const archivos = await fs.readdir(tempDir);
            const frameFiles = archivos
                .map((nombre) => {
                    const match = nombre.match(/^frame_?(\d+)\.webp$/i);
                    return match ? { nombre, index: Number(match[1]) } : null;
                })
                .filter(Boolean)
                .sort((a, b) => a.index - b.index)
                .map((item) => path.join(tempDir, item.nombre));

            if (frameFiles.length === 0) {
                throw new Error('No se pudieron extraer fotogramas del sticker animado.');
            }

            const tieneFramesDelta = meta.frames.some(
                (f) =>
                    f.x > 0 ||
                    f.y > 0 ||
                    f.width !== meta.canvasWidth ||
                    f.height !== meta.canvasHeight
            );

            const rutasFinales = tieneFramesDelta
                ? await compositarFramesDelta(tempDir, frameFiles, meta, colorFondo)
                : frameFiles;

            const duracionCicloMs = rutasFinales.reduce(
                (acc, _, idx) => acc + (meta.frames[idx]?.delayMs ?? 80),
                0
            );
            const duracionCicloSeg = Math.max(0.2, duracionCicloMs / 1000);
            const repeticiones =
                audioPath && duracionAudioSeg > duracionCicloSeg
                    ? Math.min(40, Math.ceil(duracionAudioSeg / duracionCicloSeg))
                    : 1;

            const lineasConcat = ['ffconcat version 1.0'];
            for (let rep = 0; rep < repeticiones; rep++) {
                for (let i = 0; i < rutasFinales.length; i++) {
                    const delayMs = meta.frames[i]?.delayMs ?? 80;
                    const duracionSeg = (delayMs / 1000).toFixed(3);
                    const rutaEscapada = rutasFinales[i].replace(/'/g, "'\\''");
                    lineasConcat.push(`file '${rutaEscapada}'`);
                    lineasConcat.push(`duration ${duracionSeg}`);
                }
            }
            const ultimaRuta = rutasFinales[rutasFinales.length - 1].replace(/'/g, "'\\''");
            lineasConcat.push(`file '${ultimaRuta}'`);

            await fs.writeFile(concatPath, `${lineasConcat.join('\n')}\n`, 'utf8');

            const ffmpegArgs = [
                '-y',
                '-f', 'concat',
                '-safe', '0',
                '-i', concatPath
            ];

            if (audioPath) {
                ffmpegArgs.push('-i', audioPath);
            }

            const filtroVideo = tieneFramesDelta
                ? 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p'
                : `format=rgba,split[fg][bg];[bg]drawbox=c=${colorFondo}@1.0:t=fill:replace=1[bg_solid];[bg_solid][fg]overlay=format=rgb,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p`;

            ffmpegArgs.push(
                '-vf', filtroVideo,
                '-fps_mode', 'vfr',
                '-c:v', 'libx264',
                '-preset', 'veryfast',
                '-crf', '23',
                '-pix_fmt', 'yuv420p',
                '-movflags', '+faststart'
            );

            if (audioPath) {
                ffmpegArgs.push('-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-ar', '44100', '-shortest');
            } else {
                ffmpegArgs.push('-an');
            }

            ffmpegArgs.push(mp4Path);

            await execFileAsync('ffmpeg', ffmpegArgs, {
                timeout: 45_000,
                maxBuffer: 15 * 1024 * 1024
            });

            const videoBuffer = await fs.readFile(mp4Path);
            await actualizarPresenciaSegura(sock, chatId, 'paused');

            await sock.sendMessage(
                chatId,
                {
                    video: videoBuffer,
                    mimetype: 'video/mp4',
                    gifPlayback: !audioPath
                },
                { quoted: msg }
            );
        } catch (error) {
            console.error('Error en comando !tovid:', error?.stderr || error);
            await actualizarPresenciaSegura(sock, chatId, 'paused');
            await safelyResponse(
                sock,
                msg,
                'No pude convertir ese sticker animado a video.',
                true
            );
        } finally {
            await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
        }
    }
};