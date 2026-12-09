import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { downloadMediaMessage, jidNormalizedUser } from '@whiskeysockets/baileys';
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
import { guardarSticker, obtenerAudioStickerPorBuffer } from '#core/database.js';
import {
    DEFAULT_PACK_NAME,
    construirExifWhatsApp,
    inyectarExifDirecto,
    esWebpAnimado
} from '#core/stickerExif.js';
import {
    sendSoundSticker,
    obtenerAudioDeSoundStickerEntrante
} from '#core/soundSticker.js';

function obtenerDuracionWebpSegundos(webpBuffer, fallbackSeg = 5) {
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

async function asegurarAudioOggOpus(rawAudioBuffer, duracionSeg = 5) {
    if (!Buffer.isBuffer(rawAudioBuffer) || rawAudioBuffer.length < 16) return null;

    if (rawAudioBuffer.subarray(0, 4).toString('ascii') === 'OggS') {
        return rawAudioBuffer;
    }

    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neeko-steal-audio-'));
    const inputPath = path.join(tempDir, 'in.bin');
    const outputPath = path.join(tempDir, 'out.ogg');
    const maxDur = Math.min(10, Math.max(1, Number(duracionSeg) || 5));

    try {
        await fs.writeFile(inputPath, rawAudioBuffer);

        await new Promise((resolve, reject) => {
            const proc = spawn(
                'ffmpeg',
                [
                    '-y',
                    '-i', inputPath,
                    '-t', String(maxDur),
                    '-vn',
                    '-c:a', 'libopus',
                    '-ac', '1',
                    '-ar', '48000',
                    '-b:a', '48k',
                    '-vbr', 'off',
                    '-frame_duration', '20',
                    '-application', 'audio',
                    outputPath
                ],
                { stdio: ['ignore', 'ignore', 'pipe'] }
            );

            const timer = setTimeout(() => proc.kill('SIGKILL'), 20_000);
            proc.on('error', (err) => {
                clearTimeout(timer);
                reject(err);
            });
            proc.on('close', (code) => {
                clearTimeout(timer);
                if (code === 0) resolve();
                else reject(new Error(`ffmpeg terminó con código ${code}`));
            });
        });

        const oggBuffer = await fs.readFile(outputPath);
        return oggBuffer.length > 64 && oggBuffer.subarray(0, 4).toString('ascii') === 'OggS'
            ? oggBuffer
            : null;
    } catch {
        return null;
    } finally {
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
}

export function extraerStickerDeMensaje(mensajeObj) {
    const contenido = extraerContenidoMensaje(mensajeObj);
    return (
        contenido.stickerMessage ||
        contenido.lottieStickerMessage?.message?.stickerMessage ||
        contenido.associatedChildMessage?.message?.stickerMessage ||
        contenido.groupStatusMessageV2?.message?.stickerMessage ||
        null
    );
}

export function obtenerStickerCitado(msg) {
    const ctxInfo = getContextInfo(msg);
    const mensajeCitado = ctxInfo?.quotedMessage;
    if (!mensajeCitado) return null;

    const stickerCitado = extraerStickerDeMensaje(mensajeCitado);
    if (!stickerCitado) return null;

    return { ctxInfo, mensajeCitado, stickerCitado };
}

export async function robarSticker(ctx, { ctxInfo, mensajeCitado, stickerCitado }) {
    const { sock, msg, chatId } = ctx;
    const loggerDescarga = pino({ level: 'silent' });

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

        const bufferMedia = await downloadMediaMessage(
            {
                key: quotedKey,
                message: { ...mensajeCitado, stickerMessage: stickerCitado }
            },
            'buffer',
            {},
            {
                logger: loggerDescarga,
                reuploadRequest: sock.updateMediaMessage
            }
        );

        let audioBuffer = null;
        let audioDuration = null;

        const audioMessage = obtenerAudioDeSoundStickerEntrante(ctxInfo.stanzaId, stickerCitado);
        if (audioMessage) {
            try {
                const downloadedAudio = await downloadMediaMessage(
                    {
                        key: quotedKey,
                        message: { audioMessage }
                    },
                    'buffer',
                    {},
                    {
                        logger: loggerDescarga,
                        reuploadRequest: sock.updateMediaMessage
                    }
                );

                if (Buffer.isBuffer(downloadedAudio) && downloadedAudio.length > 0) {
                    const duracionDetectada = Number(audioMessage.seconds) > 0
                        ? Number(audioMessage.seconds)
                        : obtenerDuracionWebpSegundos(bufferMedia, 5);

                    audioBuffer = await asegurarAudioOggOpus(downloadedAudio, duracionDetectada);
                    if (audioBuffer) {
                        audioDuration = duracionDetectada;
                    }
                }
            } catch (err) {
                console.warn('No se pudo descargar la pista de audio del sound sticker citado:', err.message);
            }
        }

        const rawPushName = (msg.pushName || '').trim();
        const rawSender = ctx.senderId || msg.key?.participant || msg.key?.remoteJid || 'Yer';
        const rawSenderAlt = ctx.senderAlt || msg.key?.participantAlt || msg.key?.remoteJidAlt || null;
        const { pn } = await obtenerVariantesUsuario(sock, rawSender, rawSenderAlt);
        const senderId = pn || rawSender;

        const fallbackId = senderId.split('@')[0].slice(-6);
        const packName = DEFAULT_PACK_NAME;
        const authorName = `User: ${rawPushName || fallbackId || 'Usuario'}`;

        const exifData = construirExifWhatsApp(packName, authorName);
        const bufferReetiquetado = inyectarExifDirecto(bufferMedia, exifData);

        if (!audioBuffer) {
            const audioPrevio =
                obtenerAudioStickerPorBuffer(bufferMedia) ||
                obtenerAudioStickerPorBuffer(bufferReetiquetado);
            if (audioPrevio?.audioBuffer) {
                audioBuffer = audioPrevio.audioBuffer;
                audioDuration = audioPrevio.audioDuration;
            }
        }

        const esAnimado = Boolean(
            stickerCitado.isAnimated ||
            stickerCitado.isLottie ||
            esWebpAnimado(bufferMedia) ||
            audioBuffer
        );

        if (audioBuffer && !audioDuration) {
            audioDuration = obtenerDuracionWebpSegundos(bufferReetiquetado, 5);
        }

        guardarSticker(bufferReetiquetado, {
            isAnimated: esAnimado,
            createdBy: senderId,
            audioBuffer: audioBuffer || null,
            audioDuration: audioDuration || null
        });

        await actualizarPresenciaSegura(sock, chatId, 'paused');

        if (audioBuffer) {
            try {
                await sendSoundSticker(sock, chatId, bufferReetiquetado, audioBuffer, {
                    quoted: msg,
                    durationSec: audioDuration || undefined
                });
                return;
            } catch (err) {
                console.error('Falló envío de sound sticker re-etiquetado, enviando como animado:', err);
            }
        }

        await sock.sendMessage(
            chatId,
            { sticker: bufferReetiquetado, isAnimated: esAnimado },
            { quoted: msg }
        );
    } catch (error) {
        console.error('Error al robar sticker:', error);
        await actualizarPresenciaSegura(sock, chatId, 'paused');
        await safelyResponse(
            sock,
            msg,
            'No pude guardar o re-etiquetar ese sticker.',
            true
        );
    }
}