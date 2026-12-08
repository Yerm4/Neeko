import { jidNormalizedUser } from '@whiskeysockets/baileys';
import { safelyResponse } from '#core/response.js';
import { getContextInfo, normalizarDestino } from '#core/helpers.js';

/**
 * Determina el JID objetivo según el contexto del mensaje:
 * 1. Primera persona etiquetada (@mención real)
 * 2. Número de teléfono o JID escrito como argumento (incluyendo @numero, espacios o guiones)
 * 3. Autor del mensaje respondido (cita)
 * 4. Usuario que envió el comando
 */
export function obtenerObjetivoFoto(sock, msg, chatId, rawText = '') {
    const ctxInfo = getContextInfo(msg);

    // 1. Si etiquetó a alguien en el grupo
    const mencionados = ctxInfo?.mentionedJid;
    if (Array.isArray(mencionados) && mencionados.length > 0) {
        return {
            jid: jidNormalizedUser(mencionados[0]),
            esExterno: false
        };
    }

    // 2. Si escribió un número, @numero o JID como argumento
    const argsTexto = rawText.trim().split(/\s+/).slice(1).join(' ');
    if (argsTexto) {
        const jidNumero = normalizarDestino(argsTexto);
        if (!jidNumero) {
            return {
                error: 'Número o JID inválido.\nEjemplo: *!pfp 584121234567* o *!pfp +58 412-123 4567*'
            };
        }
        return {
            jid: jidNumero,
            esExterno: true
        };
    }

    // 3. Si respondió a un mensaje
    if (ctxInfo?.quotedMessage) {
        const citado = ctxInfo.participant || (!chatId.endsWith('@g.us') ? chatId : null);
        if (citado) {
            return {
                jid: jidNormalizedUser(citado),
                esExterno: false
            };
        }
    }

    // 4. Si no pasó nada, usa al remitente
    const remitente = msg.key?.fromMe
        ? (sock.neekoJid || sock.user?.id)
        : (msg.key?.participant || msg.participant || chatId);

    return remitente
        ? { jid: jidNormalizedUser(remitente), esExterno: false }
        : { error: 'No pude identificar el usuario objetivo.' };
}

/**
 * Extrae la URL de la foto de perfil en alta resolución (con respaldo a preview).
 * Devuelve null si no existe o si la privacidad la oculta.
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
    triggers: ['!pfp', '!pfpnum', '!avatar', '!foto'],
    cooldown: 5 * 1000,
    onlyAdmin: false,
    onlyGroup: false,

    async execute(ctx) {
        const { sock, msg, chatId, rawText } = ctx;
        const objetivo = obtenerObjetivoFoto(sock, msg, chatId, rawText);

        if (objetivo.error) {
            await safelyResponse(sock, msg, objetivo.error, true);
            return;
        }

        const { jid: targetJid, esExterno } = objetivo;

        try {
            await sock.readMessages([msg.key]);
            await sock.sendPresenceUpdate('composing', chatId);

            let fotoUrl = await extraerFotoPerfil(sock, targetJid);

            // Si no devolvió foto y estamos en un grupo, probar variantes (id / lid / phoneNumber) del miembro
            if (!fotoUrl && chatId.endsWith('@g.us')) {
                const meta = await sock.groupMetadata(chatId).catch(() => null);
                const miembro = (meta?.participants || []).find((p) =>
                    [p?.id, p?.lid, p?.phoneNumber]
                        .filter(Boolean)
                        .map(jidNormalizedUser)
                        .includes(targetJid)
                );

                if (miembro) {
                    const alternativas = [miembro.id, miembro.lid, miembro.phoneNumber]
                        .filter(Boolean)
                        .map(jidNormalizedUser)
                        .filter((id) => id !== targetJid);

                    for (const altId of alternativas) {
                        fotoUrl = await extraerFotoPerfil(sock, altId);
                        if (fotoUrl) break;
                    }
                }
            }

            await sock.sendPresenceUpdate('paused', chatId);

            if (!fotoUrl) {
                await safelyResponse(
                    sock,
                    msg,
                    'No pude obtener la foto de perfil (no existe el número, no tiene foto o su privacidad está restringida).',
                    true
                );
                return;
            }

            const numero = targetJid.split('@')[0];

            await sock.sendMessage(
                chatId,
                {
                    image: { url: fotoUrl },
                    caption: esExterno ? `Foto de perfil de +${numero}` : `Foto de perfil de @${numero}`,
                    ...(esExterno ? {} : { mentions: [targetJid] })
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