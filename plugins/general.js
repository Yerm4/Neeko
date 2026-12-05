import fs from 'node:fs';
import path from 'node:path';
import { safelyResponse } from '#core/response.js';

const CANAL_CODE = '0029VbECk1EFSAt7sWsPrc1f';
const CANAL_URL = `https://whatsapp.com/channel/${CANAL_CODE}`;
const GITHUB_URL = 'https://github.com/Yerm4/Neeko';
const THUMB_PATH = path.resolve('assets', 'media', 'img', 'neeko.jpg');

// Opcional: si subes la imagen a GitHub u otro hosting HTTPS y pones aquí su URL directa,
// podrás activar renderLargerThumbnail: true sin límite de 32KB.
const THUMBNAIL_URL = '';

let cachedThumb;
let cachedNewsletter = null;

function obtenerMiniatura() {
    if (cachedThumb !== undefined) return cachedThumb || undefined;

    try {
        const buffer = fs.readFileSync(THUMB_PATH);
        if (buffer.length > 32 * 1024) {
            console.warn(
                `[General] ${THUMB_PATH} pesa ${Math.round(buffer.length / 1024)}KB; WhatsApp suele rechazar thumbnails locales >32KB.`
            );
        }
        cachedThumb = buffer;
        return buffer;
    } catch {
        console.warn(`[General] No se encontró la miniatura en: ${THUMB_PATH}`);
        cachedThumb = null;
        return undefined;
    }
}

async function obtenerInfoCanal(sock) {
    if (cachedNewsletter) return cachedNewsletter;

    try {
        const meta = await sock.newsletterMetadata('invite', CANAL_CODE);
        if (meta?.id) {
            cachedNewsletter = {
                newsletterJid: meta.id,
                newsletterName: meta.name || 'Neeko Bot • Canal Oficial',
                serverMessageId: 1
            };
            return cachedNewsletter;
        }
    } catch {
        // Si falla la consulta, se envía solo con externalAdReply
    }

    return null;
}

async function construirPreviewCanal(sock) {
    const thumbnail = obtenerMiniatura();
    const newsletterInfo = await obtenerInfoCanal(sock);
    const usarUrlRemota = Boolean(THUMBNAIL_URL);

    return {
        contextInfo: {
            ...(newsletterInfo ? { forwardedNewsletterMessageInfo: newsletterInfo } : {}),
            externalAdReply: {
                title: newsletterInfo?.newsletterName || 'Neeko Bot • Canal Oficial',
                body: 'Novedades, actualizaciones y avisos',
                mediaType: 1,
                renderLargerThumbnail: usarUrlRemota,
                ...(usarUrlRemota
                    ? { thumbnailUrl: THUMBNAIL_URL }
                    : thumbnail
                      ? { thumbnail }
                      : {}),
                sourceUrl: CANAL_URL
            }
        }
    };
}

export const infoCmd = {
    name: 'info',
    triggers: ['!info'],
    cooldown: 3 * 1000,
    onlyAdmin: false,
    onlyGroup: false,

    async execute(ctx) {
        const { sock, msg } = ctx;
        const texto =
`*Canal de WhatsApp:* ${CANAL_URL}
*GitHub:* ${GITHUB_URL}
¿Encontraste un bug o te gustaría una nueva función? Escríbeme, me ayudas un montón: +584121569143`;

        const preview = await construirPreviewCanal(sock);
        await safelyResponse(sock, msg, texto, true, preview);
    }
};

export const helpCmd = {
    name: 'help',
    triggers: ['!help'],
    cooldown: 5 * 1000,
    onlyAdmin: false,
    onlyGroup: false,

    async execute(ctx) {
        const { sock, msg } = ctx;
        const texto =
`*General*
- *!help* — Muestra este menú de ayuda
- *!info* — Información del bot y creador
- *!s* — Crea un sticker
- *!sa* — Crea un sticker con audio (enviar video)
- *!say* — Repite un mensaje
- *!ai / !neeko* — Habla con Neeko

*Descargas*
- *!tt / !tik* — Descarga videos de TikTok
- *!yt / !ytmp4* — Descarga videos de YouTube
- *!ytmp3* — Descarga audio de YouTube
- *!ig / !reel* — Descarga videos/Reels de Instagram
- *!x / !tw* — Descarga videos de X (Twitter)
- *!fb* — Descarga videos de Facebook
- *!gelbooru* + tags — Descarga imágenes de Gelbooru

*Solo Grupos*
- *!cache* — Estado/gestión de caché de admins
- *!welcome on / off* — Activa o desactiva las bienvenidas
- *!goodbye on / off* — Activa o desactiva las despedidas
- *!setwelcome* — Personalizar texto de bienvenida
- *!setgoodbye* — Personalizar texto de despedida
- *!setkick* — Personalizar texto de expulsión
- *!test.welcome @mencion* — Probar mensaje de bienvenida (también *goodbye*, *kick* y *llegada*)

*Solo Admins*
- *!del* — Borra un mensaje
- *!ban* — Expulsa a un usuario del grupo
- *!add* — Añade un usuario al grupo

*Canal de WhatsApp:* ${CANAL_URL}`;

        const preview = await construirPreviewCanal(sock);
        await safelyResponse(sock, msg, texto, true, preview);
    }
};