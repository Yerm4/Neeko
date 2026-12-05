import fs from 'node:fs';
import path from 'node:path';
import { SETTINGS } from '#config/settings.js';

const esperar = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const THUMB_PATH = path.resolve('assets', 'media', 'img', 'neeko.jpg');

let cachedThumb;

function obtenerMiniatura() {
    if (cachedThumb !== undefined) return cachedThumb || undefined;

    try {
        const buffer = fs.readFileSync(THUMB_PATH);
        cachedThumb = buffer;
        return buffer;
    } catch {
        console.warn(`[Response] No se encontró la miniatura en: ${THUMB_PATH}`);
        cachedThumb = null;
        return undefined;
    }
}

export function construirLinkPreview(canalUrl = SETTINGS.links?.canal) {
    if (!canalUrl) return {};
    const jpegThumbnail = obtenerMiniatura();

    return {
        linkPreview: {
            'canonical-url': canalUrl,
            'matched-text': canalUrl,
            title: `${SETTINGS.botName || 'Neeko'} Bot • Canal Oficial`,
            description: 'Novedades, actualizaciones y avisos',
            ...(jpegThumbnail ? { jpegThumbnail } : {})
        }
    };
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
 * Envía una respuesta con la tarjeta de vista previa del canal oficial.
 * Si el texto aún no contiene la URL del canal, la añade al final automáticamente
 * para que WhatsApp renderice el linkPreview correctamente.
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

    const textoConCanal = textRespuesta.includes(canalUrl)
        ? textRespuesta
        : `${textRespuesta}\n\n*Canal oficial:* ${canalUrl}`;

    return await safelyResponse(sock, msg, textoConCanal, citarMensaje, {
        ...construirLinkPreview(canalUrl),
        ...extraPayload
    });
}