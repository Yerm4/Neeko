import { jidNormalizedUser } from '@whiskeysockets/baileys';
import { safelyResponse } from '#core/response.js';
import { getContextInfo } from '#core/helpers.js';

/**
 * Determina el JID objetivo según el contexto del mensaje:
 * 1. Primera persona etiquetada (@mención)
 * 2. Autor del mensaje respondido (cita)
 * 3. Usuario que envió el comando
 */
export function obtenerObjetivoFoto(sock, msg, chatId) {
    const ctxInfo = getContextInfo(msg);

    // 1. Si etiquetó a alguien
    const mencionados = ctxInfo?.mentionedJid;
    if (Array.isArray(mencionados) && mencionados.length > 0) {
        return jidNormalizedUser(mencionados[0]);
    }

    // 2. Si respondió a un mensaje
    if (ctxInfo?.quotedMessage) {
        const citado = ctxInfo.participant || (!chatId.endsWith('@g.us') ? chatId : null);
        if (citado) {
            return jidNormalizedUser(citado);
        }
    }

    // 3. Si no etiquetó ni respondió a nadie, usa al remitente
    const remitente = msg.key?.fromMe
        ? (sock.neekoJid || sock.user?.id)
        : (msg.key?.participant || msg.participant || chatId);

    return remitente ? jidNormalizedUser(remitente) : null;
}

/**
 * Extrae la URL de la foto de perfil en alta resolución (con respaldo a preview).
 * Devuelve null si no tiene foto o si su configuración de privacidad la oculta.
 */
export async function extraerFotoPerfil(sock, jid) {
    try {
        return await sock.profilePictureUrl(jid, 'image');
    } catch (err) {
        const status = err?.data || err?.output?.statusCode;
        if (status === 401 || status === 404) {
            return null;
        }

        try {
            return await sock.profilePictureUrl(jid, 'preview');
        } catch {
            return null;
        }
    }
}

export const pfpCmd = {
    name: 'pfp',
    triggers: ['!pfp', '!avatar', '!foto'],
    cooldown: 5 * 1000,
    onlyAdmin: false,
    onlyGroup: false,

    async execute(ctx) {
        const { sock, msg, chatId } = ctx;
        const targetJid = obtenerObjetivoFoto(sock, msg, chatId);

        if (!targetJid) {
            await safelyResponse(sock, msg, 'No pude identificar el usuario objetivo.', true);
            return;
        }

        try {
            await sock.readMessages([msg.key]);
            await sock.sendPresenceUpdate('composing', chatId);

            const fotoUrl = await extraerFotoPerfil(sock, targetJid);
            await sock.sendPresenceUpdate('paused', chatId);

            if (!fotoUrl) {
                await safelyResponse(
                    sock,
                    msg,
                    'No pude obtener la foto de perfil (es posible que no tenga foto o su privacidad esté restringida).',
                    true
                );
                return;
            }

            const numero = targetJid.split('@')[0];

            await sock.sendMessage(
                chatId,
                {
                    image: { url: fotoUrl },
                    caption: `Foto de perfil de @${numero}`,
                    mentions: [targetJid]
                },
                { quoted: msg }
            );
        } catch (error) {
            console.error('Error en comando !pfp:', error);
            await sock.sendPresenceUpdate('paused', chatId);
            await safelyResponse(sock, msg, 'Ocurrió un error al intentar descargar la foto de perfil.', true);
        }
    }
};