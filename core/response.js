import fs from 'node:fs';
import path from 'node:path';
import { SETTINGS } from '#config/settings.js';

const esperar = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const THUMB_PATH = path.resolve('assets', 'media', 'img', 'neeko.jpg');

let cachedThumb;
let cachedNewsletterMeta = null;

function obtenerMiniatura() {
    if (cachedThumb !== undefined) return cachedThumb || undefined;

    try {
        const buffer = fs.readFileSync(THUMB_PATH);
        if (buffer.length > 64 * 1024) {
            console.warn(`[Response] neeko.jpg supera 64 KB; se omitirá la miniatura en linkPreview.`);
            cachedThumb = null;
            return undefined;
        }
        cachedThumb = buffer;
        return buffer;
    } catch {
        console.warn(`[Response] No se encontró la miniatura en: ${THUMB_PATH}`);
        cachedThumb = null;
        return undefined;
    }
}

async function detectarUltimoPostId(sock, newsletterJid) {
    const idManual = Number(SETTINGS.links?.canalPostId);
    if (Number.isInteger(idManual) && idManual > 0) {
        return idManual;
    }

    try {
        const mensajes = await sock.newsletterFetchMessages('jid', newsletterJid, 10);
        if (Array.isArray(mensajes) && mensajes.length > 0) {
            const ids = mensajes
                .map((m) => Number(m?.messageServerId ?? m?.serverId ?? m?.key?.serverId))
                .filter((id) => Number.isInteger(id) && id > 0);

            if (ids.length > 0) {
                return Math.max(...ids);
            }
        }
    } catch (err) {
        console.warn('[Response] No se pudo auto-detectar el serverMessageId del canal:', err.message);
    }

    return 1;
}

async function obtenerMetadataCanal(sock, canalUrl) {
    if (cachedNewsletterMeta) return cachedNewsletterMeta;

    const inviteCode = canalUrl?.split('/').filter(Boolean).pop();
    if (!inviteCode) {
        throw new Error('URL de canal inválida en SETTINGS.links.canal');
    }

    const meta = await sock.newsletterMetadata('invite', inviteCode);
    if (!meta?.id) {
        throw new Error('WhatsApp no devolvió un JID @newsletter válido');
    }

    const serverMessageId = await detectarUltimoPostId(sock, meta.id);

    cachedNewsletterMeta = {
        id: meta.id,
        name: meta.name || meta.thread_metadata?.name?.text || `${SETTINGS.botName || 'Neeko'} Bot • Canal Oficial`,
        serverMessageId
    };

    return cachedNewsletterMeta;
}

export async function safelyResponse(
    sock,
    msg,
    textRespuesta,
    citarMensaje = true,
    extraPayload = {}
) {
    const chatId = msg.key.remoteJid;

    await sock.readMessages([msg.key]);
    await sock.sendPresenceUpdate('composing', chatId);

    const retraso = Math.floor(Math.random() * 1000) + 1500;
    await esperar(retraso);

    await sock.sendPresenceUpdate('paused', chatId);
    return await sock.sendMessage(
        chatId,
        {
            text: textRespuesta,
            ...extraPayload
        },
        citarMensaje ? { quoted: msg } : {}
    );
}

/**
 * Método 1: Encabezado superior nativo de Canal (SIN URL en el texto).
 * Si falla la consulta de metadata del canal, envía el mensaje normal como respaldo.
 */
export async function channelHeaderResponse(
    sock,
    msg,
    textRespuesta,
    citarMensaje = true,
    extraPayload = {}
) {
    const canalUrl = SETTINGS.links?.canal;
    if (!canalUrl) {
        return await safelyResponse(sock, msg, textRespuesta, citarMensaje, extraPayload);
    }

    try {
        const canal = await obtenerMetadataCanal(sock, canalUrl);

        return await safelyResponse(sock, msg, textRespuesta, citarMensaje, {
            ...extraPayload,
            contextInfo: {
                isForwarded: true,
                forwardingScore: 1,
                forwardedNewsletterMessageInfo: {
                    newsletterJid: canal.id,
                    newsletterName: canal.name,
                    serverMessageId: canal.serverMessageId
                },
                ...extraPayload.contextInfo
            }
        });
    } catch (err) {
        console.warn('[Response] Fallback a respuesta normal en channelHeaderResponse:', err.message);
        return await safelyResponse(sock, msg, textRespuesta, citarMensaje, extraPayload);
    }
}

/**
 * Método 2: Tarjeta visual inferior linkPreview (CON URL en el texto).
 * Garantiza que el enlace del canal esté presente para que WhatsApp renderice la tarjeta.
 */
export async function channelPreviewResponse(
    sock,
    msg,
    textRespuesta,
    citarMensaje = true,
    extraPayload = {}
) {
    const canalUrl = SETTINGS.links?.canal;
    if (!canalUrl) {
        return await safelyResponse(sock, msg, textRespuesta, citarMensaje, extraPayload);
    }

    const jpegThumbnail = obtenerMiniatura();
    const textoConCanal = textRespuesta.includes(canalUrl)
        ? textRespuesta
        : `${textRespuesta}\n\n*Canal de WhatsApp:* ${canalUrl}`;

    return await safelyResponse(sock, msg, textoConCanal, citarMensaje, {
        ...extraPayload,
        linkPreview: {
            'canonical-url': canalUrl,
            'matched-text': canalUrl,
            title: `${SETTINGS.botName || 'Neeko'} Bot • Canal Oficial`,
            description: 'Novedades, actualizaciones y avisos',
            ...(jpegThumbnail ? { jpegThumbnail } : {})
        }
    });
}