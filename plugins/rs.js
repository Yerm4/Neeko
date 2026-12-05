import { obtenerStickerAleatorio, contarStickers } from '#core/database.js';
import { safelyResponse } from '#core/response.js';
const esperar = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const ultimoPorChat = new Map();

export const randomStickerCmd = {
    name: 'rs',
    triggers: ['!rs', '!randomsticker'],
    cooldown: 3 * 1000,
    onlyAdmin: false,
    onlyGroup: false,

    async execute(ctx) {
        const { sock, msg, chatId, text } = ctx;
        const arg = text.trim().split(/\s+/)[1];

        if (arg === 'total' || arg === 'count') {
            const total = contarStickers();
            await safelyResponse(sock, msg, `Neeko tiene *${total}* stickers guardados.`, true);
            return;
        }

        const ultimo = ultimoPorChat.get(chatId) || null;
        const sticker = obtenerStickerAleatorio(ultimo);

        if (!sticker) {
            await safelyResponse(
                sock,
                msg,
                'Aún no hay stickers guardados. Crea algunos con *!s* o *!sa* primero.',
                true
            );
            return;
        }

        const retraso = Math.floor(Math.random() * 1000) + 1000;
        await esperar(retraso);
        
        esperar()
        await sock.sendMessage(
            chatId,
            { sticker: sticker.buffer },
            { quoted: msg }
        );
    }
};