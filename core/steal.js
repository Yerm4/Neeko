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
import { guardarSticker, vincularAudioAWebp } from '#core/database.js';
import {
    DEFAULT_PACK_NAME,
    construirExifWhatsApp,
    inyectarExifDirecto,
    esWebpAnimado
} from '#core/stickerExif.js';
import {
    sendSoundSticker,
    resolverAudioParaSticker,
    obtenerDuracionWebpSegundos,
    normalizarSha256Hex
} from '#core/soundSticker.js';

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

        console.log('[Steal Debug] Iniciando robo de sticker:', {
            chatId,
            stanzaId: ctxInfo.stanzaId || null,
            quotedParticipant: quotedParticipant || null,
            isFromMe,
            tieneAudioDirecto: Boolean(stickerCitado?.audioMessage),
            sha256CitadoHex: normalizarSha256Hex(stickerCitado?.fileSha256)
        });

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

        const audioResuelto = await resolverAudioParaSticker(sock, {
            quotedKey,
            stanzaId: ctxInfo.stanzaId,
            stickerCitado,
            webpBuffer: bufferMedia,
            extraWebpBuffers: [bufferReetiquetado]
        });

        const audioBuffer = audioResuelto?.audioBuffer || null;
        const audioDuration = audioBuffer
            ? audioResuelto.audioDuration || obtenerDuracionWebpSegundos(bufferReetiquetado, 5)
            : null;

        if (audioBuffer) {
            vincularAudioAWebp(bufferMedia, audioBuffer, audioDuration);
            vincularAudioAWebp(bufferReetiquetado, audioBuffer, audioDuration);
        }

        const esAnimado = Boolean(
            stickerCitado.isAnimated ||
            stickerCitado.isLottie ||
            esWebpAnimado(bufferMedia) ||
            audioBuffer
        );

        guardarSticker(bufferReetiquetado, {
            isAnimated: esAnimado,
            createdBy: senderId,
            audioBuffer,
            audioDuration
        });

        await actualizarPresenciaSegura(sock, chatId, 'paused');

        console.log('[Steal Debug] Enviando sticker robado:', {
            conAudio: Boolean(audioBuffer),
            origenAudio: audioResuelto?.source || null,
            audioBytes: audioBuffer?.length || 0,
            audioDuration,
            esAnimado
        });

        if (audioBuffer) {
            try {
                await sendSoundSticker(sock, chatId, bufferReetiquetado, audioBuffer, {
                    quoted: msg,
                    durationSec: audioDuration || undefined
                });
                return;
            } catch (err) {
                console.error('[Steal Debug] Falló envío de sound sticker re-etiquetado:', err);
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