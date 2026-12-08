import { downloadMediaMessage } from '@whiskeysockets/baileys';
import pino from 'pino';
import { safelyResponse } from '#core/response.js';
import { extractQuotedText, getContextInfo } from '#core/helpers.js';

const loggerDescarga = pino({ level: 'silent' });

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

        // 1. Sticker citado: se reenvía directamente e ignora cualquier texto tras !say
        const stickerMsg = quotedMsg?.stickerMessage;
        if (stickerMsg) {
            try {
                await sock.readMessages([msg.key]);
                await sock.sendPresenceUpdate('composing', chatId);

                const msgParaDescargar = {
                    key: {
                        remoteJid: chatId,
                        fromMe: false,
                        id: contextInfo.stanzaId,
                        participant: contextInfo.participant
                    },
                    message: quotedMsg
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

                await sock.sendPresenceUpdate('paused', chatId);
                await sock.sendMessage(chatId, {
                    sticker: bufferSticker,
                    mimetype: stickerMsg?.mimetype || 'image/webp'
                });
            } catch (error) {
                console.error('Error en comando say (sticker):', error);
                await sock.sendPresenceUpdate('paused', chatId);
                await safelyResponse(sock, msg, 'No pude reenviar el sticker.', true);
            }
            return;
        }

        // Texto escrito directamente tras !say
        const coinc = rawText.match(/^!say\s+(.+)/is);
        const typedText = coinc ? coinc[1].trim().replace(/^!+\s*/, '') : '';

        // 2. Imagen citada (activo)
        const imageMsg = quotedMsg?.imageMessage;
        if (imageMsg) {
            const quotedCaption = (imageMsg?.caption || '').trim();
            const finalCaption = typedText || quotedCaption;

            try {
                await sock.readMessages([msg.key]);
                await sock.sendPresenceUpdate('composing', chatId);

                const msgParaDescargar = {
                    key: {
                        remoteJid: chatId,
                        fromMe: false,
                        id: contextInfo.stanzaId,
                        participant: contextInfo.participant
                    },
                    message: quotedMsg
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

                await sock.sendPresenceUpdate('paused', chatId);
                await sock.sendMessage(chatId, {
                    image: bufferMedia,
                    mimetype: imageMsg?.mimetype || 'image/jpeg',
                    ...(finalCaption ? { caption: finalCaption } : {})
                });
            } catch (error) {
                console.error('Error en comando say (imagen):', error);
                await sock.sendPresenceUpdate('paused', chatId);
                await safelyResponse(sock, msg, 'No pude reenviar la imagen.', true);
            }
            return;
        }

        /*
        // 3. Video citado (comentado hasta tener una mejor estrategia para videos)
        const videoMsg = quotedMsg?.videoMessage;
        if (videoMsg) {
            const quotedCaption = (videoMsg?.caption || '').trim();
            const finalCaption = typedText || quotedCaption;

            try {
                await sock.readMessages([msg.key]);
                await sock.sendPresenceUpdate('composing', chatId);

                const msgParaDescargar = {
                    key: {
                        remoteJid: chatId,
                        fromMe: false,
                        id: contextInfo.stanzaId,
                        participant: contextInfo.participant
                    },
                    message: quotedMsg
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

                await sock.sendPresenceUpdate('paused', chatId);
                await sock.sendMessage(chatId, {
                    video: bufferMedia,
                    mimetype: videoMsg?.mimetype || 'video/mp4',
                    ...(finalCaption ? { caption: finalCaption } : {})
                });
            } catch (error) {
                console.error('Error en comando say (video):', error);
                await sock.sendPresenceUpdate('paused', chatId);
                await safelyResponse(sock, msg, 'No pude reenviar el video.', true);
            }
            return;
        }
        */

        // 4. Texto citado o texto directo en !say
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