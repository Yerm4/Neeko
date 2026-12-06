import { jidNormalizedUser } from '@whiskeysockets/baileys';
import { safelyResponse } from '#core/response.js';
import { getContextInfo } from '#core/helpers.js';

/**
 * Convierte un número de teléfono o JID escrito en texto a un JID válido de WhatsApp.
 * Soporta formatos como:
 * - 584121234567
 * - +58 412-123 4567
 * - 04121234567 (lo normaliza a 584121234567)
 * - 584121234567@s.whatsapp.net
 */
export function normalizarNumeroAJid(entrada) {
    if (!entrada) return null;
    const texto = entrada.trim();
    if (!texto) return null;

    if (texto.includes('@')) {
        const jid = jidNormalizedUser(texto);
        return jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid') ? jid : null;
    }

    let digitos = texto.replace(/\D/g, '');
    if (!digitos) return null;

    // Formato local venezolano (ej. 04121234567 -> 584121234567)
    if (digitos.length === 11 && digitos.startsWith('0')) {
        digitos = `58${digitos.slice(1)}`;
    }

    if (digitos.length < 7 || digitos.length > 15) {
        return null;
    }

    return `${digitos}@s.whatsapp.net`;
}

/**
 * Determina el JID objetivo según el contexto del mensaje:
 * 1. Primera persona etiquetada (@mención)
 * 2. Número de teléfono o JID pasado como argumento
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

    // 2. Si escribió un número o JID como argumento (ignorando tokens @mencion)
    const argsSinMencion = rawText
        .trim()
        .split(/\s+/)
        .slice(1)
        .filter((token) => !token.startsWith('@'))
        .join('');

    if (argsSinMencion) {
        const jidNumero = normalizarNumeroAJid(argsSinMencion);
        if (!jidNumero) {
            return {
                error: 'Número o JID inválido.\nEjemplo: *!pfp 584121234567* o *!pfp +58 412-1234567*'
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

        let { jid: targetJid, esExterno } = objetivo;

        try {
            await sock.readMessages([msg.key]);
            await sock.sendPresenceUpdate('composing', chatId);

            // Si es un número externo, verificar primero si existe en WhatsApp
            if (esExterno && targetJid.endsWith('@s.whatsapp.net')) {
                const [registro] = await sock.onWhatsApp(targetJid).catch(() => []);
                if (registro && registro.exists === false) {
                    await sock.sendPresenceUpdate('paused', chatId);
                    await safelyResponse(sock, msg, 'Ese número no está registrado en WhatsApp.', true);
                    return;
                }
                if (registro?.jid) {
                    targetJid = jidNormalizedUser(registro.jid);
                }
            }

            const fotoUrl = await extraerFotoPerfil(sock, targetJid);
            await sock.sendPresenceUpdate('paused', chatId);

            if (!fotoUrl) {
                await safelyResponse(
                    sock,
                    msg,
                    'No pude obtener la foto de perfil (no tiene foto o su privacidad está restringida).',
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
