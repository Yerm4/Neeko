import { fork, spawn } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { downloadMediaMessage } from '@whiskeysockets/baileys';
import pino from 'pino';
import { safelyResponse } from '#core/response.js';
import { getContextInfo } from '#core/helpers.js';
import { sendSoundSticker } from '#core/soundSticker.js';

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
            packName: metadata.packName || 'Made by neeko uwu',
            authorName: metadata.authorName || 'User: Desconocido'
        });
    });
}

// Lee los chunks ANMF del WebP para calcular su duración real y sincronizar el audio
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

function extraerAudioOpus(videoBuffer, duracionSeg) {
    return new Promise(async (resolve, reject) => {
        const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neeko-sa-'));
        const inputPath = path.join(tempDir, 'input.mp4');
        const outputPath = path.join(tempDir, 'audio.ogg');

        try {
            await fs.writeFile(inputPath, videoBuffer);

            await new Promise((res, rej) => {
                const args = [
                    '-y',
                    '-i', inputPath,
                    '-t', String(duracionSeg),
                    '-vn',
                    '-map', '0:a:0',
                    '-c:a', 'libopus',
                    '-ac', '1',
                    '-ar', '48000',
                    '-b:a', '48k',
                    '-vbr', 'on',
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
            const esOggValido =
                audioBuffer.length > 450 &&
                audioBuffer.subarray(0, 4).toString('ascii') === 'OggS';

            if (!esOggValido) {
                resolve(null);
            } else if (audioBuffer.length > MAX_AUDIO_BYTES) {
                reject(new Error('AUDIO_MUY_PESADO'));
            } else {
                resolve(audioBuffer);
            }
        } catch (err) {
            if (err.message === 'SIN_AUDIO') {
                resolve(null);
            } else {
                reject(err);
            }
        } finally {
            await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
        }
    });
}

export const saCmd = {
    name: 'sa',
    triggers: ['!sa', '!stickeraudio'],
    cooldown: 6 * 1000,
    onlyAdmin: false,
    onlyGroup: false,

    async execute(ctx) {
        const { sock, msg, chatId } = ctx;

        const mensajePropio = msg.message || {};
        const tieneVideoPropio = Boolean(mensajePropio.videoMessage);

        const ctxInfo = getContextInfo(msg);
        const mensajeCitado = ctxInfo?.quotedMessage;
        const usarCitado = !tieneVideoPropio && Boolean(mensajeCitado);
        const mensajeObjetivo = usarCitado ? mensajeCitado : mensajePropio;

        if (!mensajeObjetivo.videoMessage) {
            await safelyResponse(
                sock,
                msg,
                'Envía un video con *!sa* o responde a un video con *!sa*.',
                true
            );
            return;
        }

        try {
            await sock.readMessages([msg.key]);
            await sock.sendPresenceUpdate('composing', chatId);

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
            const fallbackId = (msg.key?.participant || msg.key?.remoteJid || '')
                .split('@')[0]
                .slice(-6);
            const authorName = `User: ${rawPushName || fallbackId || 'Usuario'}`;

            const durationHint = Number(mensajeObjetivo.videoMessage?.seconds) || undefined;

            const bufferWebp = await convertirStickerWorker(bufferVideo, {
                packName: 'Made by neeko uwu',
                authorName,
                maxDuration: TARGET_MAX_DURATION_SEC,
                durationHint
            });

            const duracionSeg = obtenerDuracionWebpSegundos(bufferWebp, TARGET_MAX_DURATION_SEC);
            const bufferAudio = await extraerAudioOpus(bufferVideo, duracionSeg);

            await sock.sendPresenceUpdate('paused', chatId);

            if (!bufferAudio) {
                await sock.sendMessage(chatId, { sticker: bufferWebp }, { quoted: msg });
                await safelyResponse(
                    sock,
                    msg,
                    'Ese video no tiene pista de audio válida, así que lo envié como sticker animado normal.',
                    true
                );
                return;
            }

            try {
                await sendSoundSticker(sock, chatId, bufferWebp, bufferAudio, {
                    quoted: msg,
                    durationSec: duracionSeg
                });
            } catch (nativeErr) {
                console.error('Falló el envío nativo de sticker con audio:', nativeErr);
                await sock.sendMessage(chatId, { sticker: bufferWebp }, { quoted: msg });
                await safelyResponse(
                    sock,
                    msg,
                    'No pude adjuntar el audio al sticker, así que lo envié sin sonido.',
                    true
                );
            }
        } catch (error) {
            console.error('Error en comando !sa:', error);
            await sock.sendPresenceUpdate('paused', chatId);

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
