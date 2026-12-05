import fs from 'node:fs';
import path from 'node:path';
import { safelyResponse } from '#core/response.js';

const CANAL_URL = 'https://whatsapp.com/channel/0029VbECk1EFSAt7sWsPrc1f';
const GITHUB_URL = 'https://github.com/Yerm4/Neeko';
const THUMB_PATH = path.resolve('assets', 'media', 'img', 'neeko.jpg');

let cachedThumb;

function obtenerMiniatura() {
    if (cachedThumb !== undefined) return cachedThumb || undefined;

    try {
        const buffer = fs.readFileSync(THUMB_PATH);
        if (buffer.length > 100 * 1024) {
            console.warn(`[General] ${THUMB_PATH} pesa ${Math.round(buffer.length / 1024)}KB; WhatsApp puede rechazar miniaturas >100KB.`);
        }
        cachedThumb = buffer;
        return buffer;
    } catch {
        console.warn(`[General] No se encontró la miniatura en: ${THUMB_PATH}`);
        cachedThumb = null;
        return undefined;
    }
}

function construirPreviewCanal() {
    const thumbnail = obtenerMiniatura();
    return {
        contextInfo: {
            externalAdReply: {
                title: 'Neeko Bot • Canal Oficial',
                body: 'Novedades, actualizaciones y avisos',
                mediaType: 1,
                renderLargerThumbnail: true,
                ...(thumbnail ? { thumbnail } : {}),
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

        await safelyResponse(sock, msg, texto, true, construirPreviewCanal());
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

        await safelyResponse(sock, msg, texto, true, construirPreviewCanal());
    }
};