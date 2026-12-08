import fs from 'node:fs';
import path from 'node:path';
import { SETTINGS } from '#config/settings.js';

const esperar = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const THUMB_PATH = path.resolve('assets', 'media', 'img', 'neeko.jpg');

const MAX_READ_CACHE = 500;
const PRESENCE_THROTTLE_MS = 4000;
const NEWSLETTER_ERROR_COOLDOWN_MS = 5 * 60 * 1000;

const readMessageIds = new Set();
const lastPresenceByChat = new Map();

let cachedThumb;
let cachedNewsletterMeta = null;
let cachedNewsletterPromise = null;
let newsletterFailedUntil = 0;

function registrarLeido(msgId) {
    if (!msgId) return;
    if (readMessageIds.size >= MAX_READ_CACHE) {
        readMessageIds.delete(readMessageIds.keys().next().value);
    }
    readMessageIds.add(msgId);
}

export async function marcarLeidoSeguro(sock, msg) {
    const msgId = msg?.key?.id;
    if (!msgId || msg?.key?.fromMe || readMessageIds.has(msgId)) return;

    registrarLeido(msgId);
    await sock.readMessages([msg.key]).catch(() => {});
}

export async function actualizarPresenciaSegura(sock, chatId, state) {
    if (!chatId || !state) return;

    const now = Date.now();
    const prev = lastPresenceByChat.get(chatId);
    if (state === 'composing' && prev?.state === 'composing' && now - prev.at < PRESENCE_THROTTLE_MS) {
        return;
    }

    lastPresenceByChat.set(chatId, { state, at: now });
    await sock.sendPresenceUpdate(state, chatId).catch(() => {});
}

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
    if (Date.now() < newsletterFailedUntil) {
        throw new Error('Metadata de canal en enfriamiento temporal tras error previo');
    }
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
    } catch (err) {
        newsletterFailedUntil = Date.now() + NEWSLETTER_ERROR_COOLDOWN_MS;
        throw err;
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

    await marcarLeidoSeguro(sock, msg);
    await actualizarPresenciaSegura(sock, chatId, 'composing');

    const retraso = Math.floor(Math.random() * 1000) + 1500;
    await esperar(retraso);

    await actualizarPresenciaSegura(sock, chatId, 'paused');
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