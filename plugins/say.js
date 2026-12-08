import { downloadMediaMessage, jidNormalizedUser } from '@whiskeysockets/baileys';
import pino from 'pino';
import {
    safelyResponse,
    marcarLeidoSeguro,
    actualizarPresenciaSegura
} from '#core/response.js';
import {
    extractQuotedText,
    getContextInfo,
    extraerContenidoMensaje
} from '#core/helpers.js';

const loggerDescarga = pino({ level: 'silent' });

function esMensajePropioCitado(sock, ctxInfo) {
    const quotedParticipant = ctxInfo?.participant ? jidNormalizedUser(ctxInfo.participant) : '';
    if (!quotedParticipant) return false;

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

    return selfIds.has(quotedParticipant);
}

export const sayCmd = {
    name: 'say',
    triggers: ['!say'],
    cooldown: 5 * 1000,
    onlyAuthorized: false,
    onlyGroup: false,

    async execute(ctx) {
        const { sock, msg, chatId, rawText } = ctx;
        const contextInfo = getContextInfo(msg);
        const quotedMsg = contextInfo?.quotedMessage;
        const contenidoCitado = quotedMsg ? extraerContenidoMensaje(quotedMsg) : {};

        // 1. Sticker citado: se reenvía directamente e ignora cualquier texto tras !say
        const stickerMsg =
            contenidoCitado.stickerMessage ||
            contenidoCitado.lottieStickerMessage?.message?.stickerMessage ||
            null;

        if (stickerMsg) {
            try {
                await marcarLeidoSeguro(sock, msg);
                await actualizarPresenciaSegura(sock, chatId, 'composing');

                const msgParaDescargar = {
                    key: {
                        remoteJid: chatId,
                        fromMe: esMensajePropioCitado(sock, contextInfo),
                        id: contextInfo.stanzaId,
                        participant: contextInfo.participant
                    },
                    message: { ...quotedMsg, stickerMessage: stickerMsg }
                };

                const bufferSticker = await downloadMediaMessage(
                    msgParaDescargar,
                    'buffer',
                    {},
                    {
                        logger: loggerDescarga,
                        reuploadRequest: sock.updateMediaMessage
                    }
                );

                await actualizarPresenciaSegura(sock, chatId, 'paused');
                await sock.sendMessage(chatId, {
                    sticker: bufferSticker,
                    mimetype: stickerMsg?.mimetype || 'image/webp'
                });
            } catch (error) {
                console.error('Error en comando say (sticker):', error);
                await actualizarPresenciaSegura(sock, chatId, 'paused');
                await safelyResponse(sock, msg, 'No pude reenviar el sticker.', true);
            }
            return;
        }

        // Texto escrito directamente tras !say
        const coinc = rawText.match(/^!say\s+(.+)/is);
        const typedText = coinc ? coinc[1].trim().replace(/^!+\s*/, '') : '';

        // 2. Imagen citada (activo)
        const imageMsg = contenidoCitado.imageMessage;
        if (imageMsg) {
            const quotedCaption = (imageMsg?.caption || '').trim();
            const finalCaption = typedText || quotedCaption;

            try {
                await marcarLeidoSeguro(sock, msg);
                await actualizarPresenciaSegura(sock, chatId, 'composing');

                const msgParaDescargar = {
                    key: {
                        remoteJid: chatId,
                        fromMe: esMensajePropioCitado(sock, contextInfo),
                        id: contextInfo.stanzaId,
                        participant: contextInfo.participant
                    },
                    message: { ...quotedMsg, imageMessage: imageMsg }
                };

                const bufferMedia = await downloadMediaMessage(
                    msgParaDescargar,
                    'buffer',
                    {},
                    {
                        logger: loggerDescarga,
                        reuploadRequest: sock.updateMediaMessage
                    }
                );

                await actualizarPresenciaSegura(sock, chatId, 'paused');
                await sock.sendMessage(chatId, {
                    image: bufferMedia,
                    mimetype: imageMsg?.mimetype || 'image/jpeg',
                    ...(finalCaption ? { caption: finalCaption } : {})
                });
            } catch (error) {
                console.error('Error en comando say (imagen):', error);
                await actualizarPresenciaSegura(sock, chatId, 'paused');
                await safelyResponse(sock, msg, 'No pude reenviar la imagen.', true);
            }
            return;
        }

        // 3. Texto citado o texto directo en !say
        const quotedText = extractQuotedText(msg);
        const finalMessage = typedText || quotedText;

        if (!finalMessage) {
            await safelyResponse(
                sock,
                msg,
                'Envía texto o responde a un mensaje de texto, imagen o sticker.',
                true
            );
            return;
        }

        await safelyResponse(sock, msg, finalMessage, false);
    }
};