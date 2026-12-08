import { channelPreviewResponse } from '#core/response.js';
import { SETTINGS } from '#config/settings.js';

export const infoCmd = {
    name: 'info',
    triggers: ['!info'],
    cooldown: 3 * 1000,
    onlyAuthorized: false,
    onlyGroup: false,

    async execute(ctx) {
        const { sock, msg } = ctx;
        const { canal, github, kofi } = SETTINGS.links;

        const texto =
`*Canal de WhatsApp:* ${canal}
*GitHub:* ${github}
*Ko-fi:* ${kofi}
¿Encontraste un bug o te gustaría una nueva función? Escríbeme, me ayudas un montón: +584121569143`;

        await channelPreviewResponse(sock, msg, texto, true);
    }
};

export const helpCmd = {
    name: 'help',
    triggers: ['!help'],
    cooldown: 5 * 1000,
    onlyAuthorized: false,
    onlyGroup: false,

    async execute(ctx) {
        const { sock, msg } = ctx;
        const { canal } = SETTINGS.links;

        const texto =
`*General*
- *!help* — Muestra este menú de ayuda
- *!info* — Información del bot y creador
- *!rs* — Envia un sticker random
- *!s* — Crea un sticker (imagen o video)
- *!sa* — Crea un sticker con audio (enviar video)
- *!say* — Repite un mensaje
- *!ai / !neeko* — Habla con Neeko
- *!toimg* — Convierte sticker en imagen
- *!tovid* — Convierte sticker en video
- *!pfp / !foto* — Extrae la foto de perfil tuya o de alguien mencionado/citado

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
- *!mute @usuario [tiempo]* — Silencia a alguien para Neeko (10m por defecto, máx. 30m)
- *!unmute @usuario* — Quita el silencio a un usuario
- *!mutelist* — Lista los usuarios silenciados en el grupo
- *!ban* — Expulsa a un usuario del grupo
- *!add* — Añade un usuario al grupo

*Canal de WhatsApp:* ${canal}`;

        await channelPreviewResponse(sock, msg, texto, true);
    }
};