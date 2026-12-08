/*import { downloadMediaMessage, jidNormalizedUser } from '@whiskeysockets/baileys';
import pino from 'pino';
import { safelyResponse } from '#core/response.js';
import { getContextInfo } from '#core/helpers.js';

export function desempaquetarViewOnce(message) {
    let actual = message;
    let profundidad = 0;

    while (actual && profundidad < 8) {
        const envoltorio =
            actual.viewOnceMessage?.message ||
            actual.viewOnceMessageV2?.message ||
            actual.viewOnceMessageV2Extension?.message ||
            actual.ephemeralMessage?.message ||
            actual.editedMessage?.message ||
            actual.deviceSentMessage?.message;

        if (!envoltorio) break;
        actual = envoltorio;
        profundidad += 1;
    }

    return actual || {};
}

function tieneMediaKeyValida(mediaKey) {
    if (!mediaKey) return false;
    if (Buffer.isBuffer(mediaKey) || mediaKey instanceof Uint8Array) {
        return mediaKey.length > 0;
    }
    if (typeof mediaKey === 'object') {
        return Object.keys(mediaKey).length > 0;
    }
    return false;
}

function extraerMedioDescargable(message) {
    const contenido = desempaquetarViewOnce(message);
    const mediaObj = contenido.imageMessage || contenido.videoMessage || null;
    const esImagen = Boolean(contenido.imageMessage);
    const esVideo = Boolean(contenido.videoMessage);

    return {
        contenido,
        mediaObj,
        esImagen,
        esVideo,
        valido: Boolean(mediaObj && (esImagen || esVideo)),
        tieneKey: tieneMediaKeyValida(mediaObj?.mediaKey)
    };
}

export const viewCmd = {
    name: 'view',
    triggers: ['!view', '!ver', '!vv'],
    cooldown: 4 * 1000,
    onlyAuthorized: false,
    onlyGroup: false,

    async execute(ctx) {
        const { sock, msg, chatId, botState } = ctx;
        const ctxInfo = getContextInfo(msg);
        const mensajeCitado = ctxInfo?.quotedMessage;

        if (!mensajeCitado) {
            await safelyResponse(
                sock,
                msg,
                'Responde a una imagen o video de una sola vez con *!ver*.',
                true
            );
            return;
        }

        let candidato = extraerMedioDescargable(mensajeCitado);
        let msgOriginalCacheado = null;

        if (!candidato.valido || !candidato.tieneKey) {
            const stanzaId = ctxInfo?.stanzaId;
            const cachedMsg = stanzaId ? botState?.messagesById?.get(stanzaId) : null;

            if (cachedMsg?.message) {
                const desdeCache = extraerMedioDescargable(cachedMsg.message);
                if (desdeCache.valido && desdeCache.tieneKey) {
                    candidato = desdeCache;
                    msgOriginalCacheado = cachedMsg;
                }
            }
        }

        if (!candidato.valido) {
            await safelyResponse(
                sock,
                msg,
                'El mensaje al que respondiste no contiene una imagen o video descargable.',
                true
            );
            return;
        }

        if (!candidato.tieneKey) {
            await safelyResponse(
                sock,
                msg,
                'Ese mensaje no trae *mediaKey* completa y no está en la caché reciente del bot.',
                true
            );
            return;
        }

        try {
            await sock.readMessages([msg.key]);
            await sock.sendPresenceUpdate('composing', chatId);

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

            const msgParaDescargar = msgOriginalCacheado
                ? {
                    ...msgOriginalCacheado,
                    message: candidato.contenido
                }
                : {
                    key: {
                        remoteJid: chatId,
                        fromMe: isFromMe,
                        i[Bd: ctxInfo.stanzaId,
                        participant: ctxInfo.participant
                    },
                    message: candidato.contenido
                };

            const loggerDescarga = pino({ level: 'silent' });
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

            if (candidato.esImagen) {
                const caption = candidato.contenido.imageMessage?.caption || '';
                await sock.sendMessage(
                    chatId,
                    { image: bufferMedia, caption },
                    { quoted: msg }
                );
            } else {
                const caption = candidato.contenido.videoMessage?.caption || '';
                await sock.sendMessage(
                    chatId,
                    { video: bufferMedia, caption },
                    { quoted: msg }
                );
            }
        } catch (error) {
            console.error('Error al revelar medio viewOnce:', error);
            await sock.sendPresenceUpdate('paused', chatId);
            await safelyResponse(
                sock,
                msg,
                'No pude descargar ese archivo. Puede que ya haya expirado o el bot no lo recibió al momento.',
                true
            );
        }
    }
}
*/