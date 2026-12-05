import fs from 'node:fs';
import path from 'node:path';
import { SETTINGS } from '#config/settings.js';

const esperar = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const THUMB_PATH = path.resolve('assets', 'media', 'img', 'neeko.jpg');

let cachedThumb;
let cachedNewsletterMeta = null;
let cachedNewsletterPromise = null;

function obtenerMiniatura() {
    if (cachedThumb !== undefined) return cachedThumb || undefined;

    try {
        const buffer = fs.readFileSync(THUMB_PATH);
        if (buffer.length > 64 * 1024) {
            console.warn('[Response] neeko.jpg supera 64 KB; se omitirá la miniatura en linkPreview.');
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

async function obtenerMetadataCanal(sock, canalUrl) {
    if (cachedNewsletterMeta) return cachedNewsletterMeta;
    if (cachedNewsletterPromise) return cachedNewsletterPromise;

    cachedNewsletterPromise = (async () => {
        const inviteCode = canalUrl?.split('/').filter(Boolean).pop();
        if (!inviteCode) {
            throw new Error('URL de canal inválida en SETTINGS.links.canal');
        }

        const meta = await sock.newsletterMetadata('invite', inviteCode);
        if (!meta?.id) {
            throw new Error('WhatsApp no devolvió un JID @newsletter válido');
        }

        const idManual = Number(SETTINGS.links?.canalPostId);
        const serverMessageId = Number.isInteger(idManual) && idManual > 0 ? idManual : undefined;

        cachedNewsletterMeta = {
            id: meta.id,
            name: meta.name || meta.thread_metadata?.name?.text || `${SETTINGS.botName || 'Neeko'} Bot • Canal Oficial`,
            serverMessageId
        };

        return cachedNewsletterMeta;
    })();

    try {
        return await cachedNewsletterPromise;
    } finally {
        cachedNewsletterPromise = null;
    }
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
                    ...(canal.serverMessageId ? { serverMessageId: canal.serverMessageId } : {})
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