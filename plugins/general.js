import fs from 'node:fs';
import path from 'node:path';
import { safelyResponse } from '#core/response.js';
import { SETTINGS } from '#config/settings.js';

const THUMB_PATH = path.resolve('assets', 'media', 'img', 'neeko.jpg');

let cachedThumb;
let cachedNewsletterMeta = null;

function obtenerMiniatura() {
    if (cachedThumb !== undefined) return cachedThumb || undefined;

    try {
        const buffer = fs.readFileSync(THUMB_PATH);
        const kb = (buffer.length / 1024).toFixed(1);
        console.log(`[Test2] Miniatura cargada (${kb} KB): ${THUMB_PATH}`);

        // WhatsApp suele descartar previews si la miniatura incrustada es muy pesada
        if (buffer.length > 64 * 1024) {
            console.warn(`[Test2] neeko.jpg pesa ${kb} KB (> 64 KB); se enviará tarjeta sin imagen.`);
            cachedThumb = null;
            return undefined;
        }

        cachedThumb = buffer;
        return buffer;
    } catch {
        console.warn(`[Test2] No se encontró la miniatura en: ${THUMB_PATH}`);
        cachedThumb = null;
        return undefined;
    }
}

async function obtenerMetadataCanal(sock, canalUrl) {
    if (cachedNewsletterMeta) return cachedNewsletterMeta;

    const inviteCode = canalUrl?.split('/').filter(Boolean).pop();
    if (!inviteCode) {
        throw new Error('No se pudo extraer el código de invitación del enlace del canal.');
    }

    const meta = await sock.newsletterMetadata('invite', inviteCode);
    console.log('[Test1] Metadata del canal obtenida:', meta);

    if (!meta?.id) {
        throw new Error('WhatsApp no devolvió un JID @newsletter válido.');
    }

    cachedNewsletterMeta = {
        id: meta.id,
        name: meta.name || meta.thread_metadata?.name?.text || `${SETTINGS.botName} Bot • Canal Oficial`
    };

    return cachedNewsletterMeta;
}

// ==========================================
// MÉTODO 1 (!test1): Encabezado nativo de Canal (SIN URL en el texto)
// ==========================================
export const infoCmd = {
    name: 'info',
    triggers: ['!test1'],
    cooldown: 3 * 1000,
    onlyAdmin: false,
    onlyGroup: false,

    async execute(ctx) {
        const { sock, msg } = ctx;
        const canalUrl = SETTINGS.links?.canal;

        try {
            const canal = await obtenerMetadataCanal(sock, canalUrl);

            const texto =
`*Prueba 1 — Encabezado nativo de Canal*
Este mensaje no lleva ninguna URL escrita en el texto, pero debería mostrar arriba la etiqueta clicable de *${canal.name}*.`;

            await safelyResponse(sock, msg, texto, true, {
                contextInfo: {
                    isForwarded: true,
                    forwardingScore: 1,
                    forwardedNewsletterMessageInfo: {
                        newsletterJid: canal.id,
                        newsletterName: canal.name,
                        serverMessageId: 100
                    }
                }
            });
        } catch (error) {
            console.error('[Test1] Error:', error);
            await safelyResponse(sock, msg, `Falló *!test1*: ${error.message}`, true);
        }
    }
};

// ==========================================
// MÉTODO 2 (!test2): Tarjeta inferior linkPreview (CON URL en el texto)
// ==========================================
export const helpCmd = {
    name: 'help',
    triggers: ['!test2'],
    cooldown: 3 * 1000,
    onlyAdmin: false,
    onlyGroup: false,

    async execute(ctx) {
        const { sock, msg } = ctx;
        const canalUrl = SETTINGS.links?.canal;
        const jpegThumbnail = obtenerMiniatura();

        const texto =
`*Prueba 2 — Tarjeta inferior linkPreview*
Este método requiere incluir el enlace del canal en el texto para renderizar la tarjeta abajo:

*Canal de WhatsApp:* ${canalUrl}`;

        await safelyResponse(sock, msg, texto, true, {
            linkPreview: {
                'canonical-url': canalUrl,
                'matched-text': canalUrl,
                title: `${SETTINGS.botName} Bot • Canal Oficial`,
                description: 'Novedades, actualizaciones y avisos',
                ...(jpegThumbnail ? { jpegThumbnail } : {})
            }
        });
    }
};