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

export function extraerStickerDeMensaje(mensajeObj) {
    const contenido = extraerContenidoMensaje(mensajeObj);
    return (
        contenido.stickerMessage ||
        contenido.lottieStickerMessage?.message?.stickerMessage ||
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
                    audioBuffer = downloadedAudio;
                    audioDuration = Number(audioMessage.seconds) > 0
                        ? Number(audioMessage.seconds)
                        : null;
                }
            } catch (err) {
                console.warn('No se pudo descargar la pista de audio del sound sticker citado:', err.message);
            }
        }

        if (!audioBuffer) {
            const audioPrevio = obtenerAudioStickerPorBuffer(bufferMedia);
            if (audioPrevio?.audioBuffer) {
                audioBuffer = audioPrevio.audioBuffer;
                audioDuration = audioPrevio.audioDuration;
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

        const esAnimado = Boolean(
            stickerCitado.isAnimated ||
            stickerCitado.isLottie ||
            esWebpAnimado(bufferMedia) ||
            audioBuffer
        );

        const exifData = construirExifWhatsApp(packName, authorName);
        const bufferReetiquetado = inyectarExifDirecto(bufferMedia, exifData);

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