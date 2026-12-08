import { fork, spawn } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { downloadMediaMessage } from '@whiskeysockets/baileys';
import pino from 'pino';
import {
    safelyResponse,
    marcarLeidoSeguro,
    actualizarPresenciaSegura
} from '#core/response.js';
import {
    getContextInfo,
    extraerContenidoMensaje,
    obtenerVariantesUsuario
} from '#core/helpers.js';
import { sendSoundSticker } from '#core/soundSticker.js';
import { guardarSticker } from '#core/database.js';
import { obtenerStickerCitado, robarSticker } from '#core/steal.js';

const MAX_AUDIO_BYTES = 950 * 1024;
const TARGET_MAX_DURATION_SEC = 10;

function convertirStickerWorker(bufferMedia, metadata = {}) {
    return new Promise((resolve, reject) => {
        const child = fork(new URL('../workers/convertirSticker.js', import.meta.url), [], {
            stdio: ['ignore', 'ignore', 'inherit', 'ipc']
        });

        let terminado = false;
        const timer = setTimeout(() => {
            if (!terminado) {
                terminado = true;
                child.kill('SIGKILL');
                reject(new Error('Tiempo de espera agotado al convertir el video'));
            }
        }, 50000);

        child.on('message', (data) => {
            if (terminado) return;
            terminado = true;
            clearTimeout(timer);

            if (data?.ok && data?.bufferBase64) {
                resolve(Buffer.from(data.bufferBase64, 'base64'));
            } else {
                reject(new Error(data?.error || 'No se pudo convertir el video'));
            }
        });

        child.on('error', (err) => {
            if (!terminado) {
                terminado = true;
                clearTimeout(timer);
                reject(err);
            }
        });

        child.on('exit', (code, signal) => {
            if (!terminado) {
                terminado = true;
                clearTimeout(timer);
                reject(new Error(`El worker terminó inesperadamente (code=${code}, signal=${signal})`));
            }
        });

        child.send({
            bufferBase64: bufferMedia.toString('base64'),
            esVideo: true,
            maxDuration: metadata.maxDuration || TARGET_MAX_DURATION_SEC,
            durationHint: metadata.durationHint,
            packName: metadata.packName || 'Neeko || Bot',
            authorName: metadata.authorName || 'Made by neeko uwu'
        });
    });
}

function obtenerDuracionWebpSegundos(webpBuffer, fallbackSeg = TARGET_MAX_DURATION_SEC) {
    if (!Buffer.isBuffer(webpBuffer) || webpBuffer.length < 12) return fallbackSeg;
    if (webpBuffer.toString('ascii', 0, 4) !== 'RIFF' || webpBuffer.toString('ascii', 8, 12) !== 'WEBP') {
        return fallbackSeg;
    }

    let offset = 12;
    let totalMs = 0;

    while (offset + 8 <= webpBuffer.length) {
        const tag = webpBuffer.toString('ascii', offset, offset + 4);
        const size = webpBuffer.readUInt32LE(offset + 4);
        if (offset + 8 + size > webpBuffer.length) break;

        if (tag === 'ANMF' && size >= 16) {
            const start = offset + 8;
            const frameMs =
                webpBuffer[start + 12] |
                (webpBuffer[start + 13] << 8) |
                (webpBuffer[start + 14] << 16);
            totalMs += frameMs;
        }

        offset += 8 + size + (size & 1);
    }

    if (totalMs <= 0) return fallbackSeg;
    return Math.min(10, Math.max(1, Number((totalMs / 1000).toFixed(2))));
}

function obtenerDuracionAudioOgg(oggPath) {
    return new Promise((resolve) => {
        const proc = spawn(
            'ffprobe',
            [
                '-v', 'error',
                '-select_streams', 'a:0',
                '-show_entries', 'stream=codec_name:format=duration',
                '-of', 'default=noprint_wrappers=1',
                oggPath
            ],
            { stdio: ['ignore', 'pipe', 'ignore'] }
        );

        let stdout = '';
        const timer = setTimeout(() => {
            proc.kill('SIGKILL');
            resolve(null);
        }, 8000);

        proc.stdout.on('data', (chunk) => {
            stdout += chunk.toString();
        });

        proc.on('error', () => {
            clearTimeout(timer);
            resolve(null);
        });

        proc.on('close', (code) => {
            clearTimeout(timer);
            if (code !== 0) return resolve(null);

            const lines = stdout.trim().split('\n');
            let codec = '';
            let duration = 0;

            for (const line of lines) {
                const [k, v] = line.split('=');
                if (k === 'codec_name') codec = (v || '').trim();
                if (k === 'duration') duration = Number.parseFloat((v || '').trim());
            }

            if (codec !== 'opus' || !Number.isFinite(duration) || duration < 0.3) {
                return resolve(null);
            }

            resolve(Math.min(TARGET_MAX_DURATION_SEC, Number(duration.toFixed(2))));
        });
    });
}

async function extraerAudioOpus(videoBuffer, duracionSeg) {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neeko-sa-'));
    const inputPath = path.join(tempDir, 'input.mp4');
    const outputPath = path.join(tempDir, 'audio.ogg');

    try {
        await fs.writeFile(inputPath, videoBuffer);

        const filtroAudio = [
            'aresample=48000:async=1:first_pts=0',
            `apad=whole_dur=${duracionSeg}`,
            'asetpts=PTS-STARTPTS'
        ].join(',');

        await new Promise((res, rej) => {
            const args = [
                '-y',
                '-fflags', '+genpts+igndts',
                '-i', inputPath,
                '-t', String(duracionSeg),
                '-vn',
                '-map', '0:a:0',
                '-af', filtroAudio,
                '-c:a', 'libopus',
                '-ac', '1',
                '-ar', '48000',
                '-b:a', '48k',
                '-vbr', 'off',
                '-frame_duration', '20',
                '-application', 'audio',
                outputPath
            ];

            const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
            let stderr = '';
            const timer = setTimeout(() => proc.kill('SIGKILL'), 35000);

            proc.stderr.on('data', (chunk) => {
                stderr = (stderr + chunk.toString()).slice(-3000);
            });

            proc.on('error', (err) => {
                clearTimeout(timer);
                rej(err);
            });

            proc.on('close', (code) => {
                clearTimeout(timer);
                if (code === 0) return res();
                if (stderr.includes('matches no streams') || stderr.includes('does not contain any stream')) {
                    return rej(new Error('SIN_AUDIO'));
                }
                rej(new Error(stderr.trim().split('\n').slice(-2).join(' ') || 'Error ejecutando ffmpeg'));
            });
        });

        const audioBuffer = await fs.readFile(outputPath);
        const tieneCabeceraOgg =
            audioBuffer.length > 64 &&
            audioBuffer.subarray(0, 4).toString('ascii') === 'OggS';

        if (!tieneCabeceraOgg) {
            return null;
        }

        if (audioBuffer.length > MAX_AUDIO_BYTES) {
            throw new Error('AUDIO_MUY_PESADO');
        }

        const duracionReal = await obtenerDuracionAudioOgg(outputPath);
        if (!duracionReal) {
            return null;
        }

        return {
            buffer: audioBuffer,
            durationSec: duracionReal
        };
    } catch (err) {
        if (err.message === 'SIN_AUDIO') {
            return null;
        }
        throw err;
    } finally {
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
}

export const saCmd = {
    name: 'sa',
    triggers: ['!sa', '!stickeraudio'],
    cooldown: 6 * 1000,
    onlyAuthorized: false,
    onlyGroup: false,

    async execute(ctx) {
        const { sock, msg, chatId } = ctx;

        const mensajePropio = extraerContenidoMensaje(msg.message || {});
        const tieneVideoPropio = Boolean(mensajePropio.videoMessage);

        if (!tieneVideoPropio) {
            const stickerCitadoInfo = obtenerStickerCitado(msg);
            if (stickerCitadoInfo) {
                await robarSticker(ctx, stickerCitadoInfo);
                return;
            }
        }

        const ctxInfo = getContextInfo(msg);
        const mensajeCitado = ctxInfo?.quotedMessage;
        const usarCitado = !tieneVideoPropio && Boolean(mensajeCitado);
        const mensajeObjetivo = usarCitado
            ? extraerContenidoMensaje(mensajeCitado)
            : mensajePropio;

        if (!mensajeObjetivo.videoMessage) {
            await safelyResponse(
                sock,
                msg,
                'Envía un video con *!sa*, o responde a un video o sticker con *!sa*.',
                true
            );
            return;
        }

        try {
            await marcarLeidoSeguro(sock, msg);
            await actualizarPresenciaSegura(sock, chatId, 'composing');

            const msgParaDescargar = usarCitado
                ? {
                    key: {
                        remoteJid: chatId,
                        fromMe: false,
                        id: ctxInfo.stanzaId,
                        participant: ctxInfo.participant
                    },
                    message: mensajeCitado
                }
                : msg;

            const bufferVideo = await downloadMediaMessage(
                msgParaDescargar,
                'buffer',
                {},
                {
                    logger: pino({ level: 'silent' }),
                    reuploadRequest: sock.updateMediaMessage
                }
            );

            const rawPushName = (msg.pushName || '').trim();
            const rawSender = ctx.senderId || msg.key?.participant || msg.key?.remoteJid || 'Yer';
            const rawSenderAlt = ctx.senderAlt || msg.key?.participantAlt || msg.key?.remoteJidAlt || null;
            const { pn } = await obtenerVariantesUsuario(sock, rawSender, rawSenderAlt);
            const senderId = pn || rawSender;

            const fallbackId = senderId.split('@')[0].slice(-6);
            const authorName = `User: ${rawPushName || fallbackId || 'Usuario'}`;

            const durationHint = Number(mensajeObjetivo.videoMessage?.seconds) || undefined;

            const bufferWebp = await convertirStickerWorker(bufferVideo, {
                packName: 'Neeko || Bot',
                authorName,
                maxDuration: TARGET_MAX_DURATION_SEC,
                durationHint
            });

            const duracionSeg = obtenerDuracionWebpSegundos(bufferWebp, TARGET_MAX_DURATION_SEC);
            const audioResultado = await extraerAudioOpus(bufferVideo, duracionSeg);

            guardarSticker(bufferWebp, {
                isAnimated: true,
                createdBy: senderId,
                audioBuffer: audioResultado?.buffer || null,
                audioDuration: audioResultado?.durationSec || null
            });

            await actualizarPresenciaSegura(sock, chatId, 'paused');

            if (!audioResultado) {
                await sock.sendMessage(
                    chatId,
                    { sticker: bufferWebp, isAnimated: true },
                    { quoted: msg }
                );
                return;
            }

            try {
                await sendSoundSticker(sock, chatId, bufferWebp, audioResultado.buffer, {
                    quoted: msg,
                    durationSec: audioResultado.durationSec
                });
            } catch (nativeErr) {
                console.error('Falló el envío nativo de sticker con audio:', nativeErr);
                await sock.sendMessage(
                    chatId,
                    { sticker: bufferWebp, isAnimated: true },
                    { quoted: msg }
                );
                await safelyResponse(
                    sock,
                    msg,
                    'No pude adjuntar el audio al sticker, así que lo envié sin sonido.',
                    true
                );
            }
        } catch (error) {
            console.error('Error en comando !sa:', error);
            await actualizarPresenciaSegura(sock, chatId, 'paused');

            const msgError = error?.message || '';
            let motivo = 'No pude convertir ese video a sticker con audio.';

            if (msgError === 'AUDIO_MUY_PESADO') {
                motivo = 'El audio extraído supera el límite permitido por WhatsApp.';
            } else if (msgError.startsWith('STICKER_MUY_PESADO:')) {
                motivo = msgError.replace('STICKER_MUY_PESADO:', '');
            }

            await safelyResponse(sock, msg, motivo, true);
        }
    }
};