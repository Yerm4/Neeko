import fs from 'node:fs';
import path from 'node:path';
import { safelyResponse } from '#core/response.js';
const CANAL_URL = 'https://whatsapp.com/channel/0029VbECk1EFSAt7sWsPrc1f';
const GITHUB_URL = "https://github.com/Yerm4/Neeko"
const THUMB_PATH = path.resolve('assets', 'media', 'img', 'neeko.webp');

function obtenerMiniatura() {
    try {
        return fs.readFileSync(THUMB_PATH);
    } catch {
        return undefined;
    }
}

export const infoCmd = {
    name: 'info',
    triggers: ['!info'],
    cooldown: 3 * 1000,
    onlyAdmin: false,
    onlyGroup: false,

    async execute(ctx) {
        const { sock, msg, botState } = ctx;
        const senderName = (msg.pushName || '').trim() || 'Usuario';
        const texto = 
`*Canal de Whatsapp:* ${CANAL_URL}
*Github:* ${GITHUB_URL}
Encontraste un bug o te gustaria una nueva función? Escribeme, me ayudas un monton +584121569143`
        await safelyResponse(
            sock,
            msg,
            texto,
            true, {
                contextInfo: {
                    externalAdReply: {
                        title: 'Neeko Bot • Canal Oficial',
                        body: 'Novedades, actualizaciones y avisos',
                        mediaType: 1,
                        renderLargerThumbnail: true,
                        thumbnail: obtenerMiniatura(),
                        sourceUrl: CANAL_URL
                    }
                }
            }
        );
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
- *!info* — Información del bot y creadorgi
- *!s* — Crea un sticker
- *!sa* - Crea un sticker con audio (Enviar video)
- *!say* — Repite un mensaje
- *!ai / !neeko* - Habla con Neeko

*Descargas*
- *!tt / !tik* — Descarga videos de TikTok
- *!yt / ytmp4* — Descarga videos de Youtube
- *!ytmp3* — Descarga audio de YouTube
- *!ig / !reel* — Descarga videos/Reels de Instagram
- *!x / !tw* — Descarga videos de X (Twitter)
- *!fb* - Descarga videos de Facebook
- *!gelbooru* + tags de busqueda — Descarga imágenes de Gelbooru

*Solo Grupos*
- *!cache* — Estado/gestión de caché de admins
- *!welcome on / off* - Activa o desactiva las bienvenidas
- *!goodbye on / off* - Activa o desactiva las despedidas
- *!setwelcome* - Personalizar texto de bienvenida
- *!setgoodbye* - Personalizar texto de despedida
- *!setkick* - Personalizar texto de expulsion
- *test.welcome @mencion* - Probar mensaje de bienvenida (funciona tambien con goodbye y kick)

*Solo Admins*
- *!del* — Borra un mensaje
- *!ban* — Expulsa a un usuario del grupo
- *!add* — Añade un usuario al grupo

*Canal de Whatsapp:* ${CANAL_URL}`
        await safelyResponse(
            sock,
            msg,
            texto,
            true, {
                contextInfo: {
                    externalAdReply: {
                        title: 'Neeko Bot • Canal Oficial',
                        body: 'Novedades, actualizaciones y avisos',
                        mediaType: 1,
                        renderLargerThumbnail: true,
                        thumbnail: obtenerMiniatura(),
                        sourceUrl: CANAL_URL
                    }
                }
            }
        );
    }
};
