import { safelyResponse } from '#core/response.js';

export const infoCmd = {
    name: 'info',
    triggers: ['!info'],
    cooldown: 3 * 1000,
    onlyAdmin: false,
    onlyGroup: false,

    async execute(ctx) {
        const { sock, msg, botState } = ctx;
        const senderName = (msg.pushName || '').trim() || 'Usuario';
        await safelyResponse(
            sock,
            msg,
`*Canal de Whatsapp:* https://whatsapp.com/channel/0029VbECk1EFSAt7sWsPrc1f20:05
*Github:* https://github.com/Yerm4/Neeko
Encontraste un bug o te gustaria una nueva función? Escribeme, me ayudas un monton +584121569143
`,
            true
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
        await safelyResponse(
            sock,
            msg,
`*General*
- *!help* — Muestra este menú
- *!info* — Información del bot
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

*Solo Admins*
- *!del* — Borra un mensaje
- *!ban* — Expulsa a un usuario del grupo
- *!add* — Añade un usuario al grupo`,
            true
        );
    }
};
