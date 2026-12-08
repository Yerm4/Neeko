/*import { readFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import { safelyResponse } from '#core/response.js';
import { isSpam } from '#core/cooldown.js';
const COOLDOWN = 4 * 1000
export async function manejarImagen(ctx) {
    const { sock, msg, chatId, text, timeNow, botState } = ctx;

    if (text !== '!img') return false;

    if (isSpam(ctx, "image", COOLDOWN)) {
        return true
    }

    // Ajusta la carpeta ('pictures', 'downloads', etc.) y el nombre del archivo
    const rutaImagen = path.join(os.homedir(), 'storage', 'pictures', 'neeko.jpg');

    try {
        await sock.readMessages([msg.key]);
        await sock.sendPresenceUpdate('composing', chatId);

        const bufferImagen = await readFile(rutaImagen);

        await sock.sendPresenceUpdate('paused', chatId);
        await sock.sendMessage(
            chatId,
            {
                image: bufferImagen,
                mimetype: 'image/jpeg',
                caption: `*${botState.botName}bot*`
            },
            { quoted: msg }
        );
    } catch (error) {
        console.error('Error al leer o enviar la imagen:', error);
        await sock.sendPresenceUpdate('paused', chatId);
        await safelyResponse(
            sock,
            msg,
            '❌ No pude leer o enviar la imagen. Revisa la ruta y el nombre del archivo.',
            true
        );
    }

    return true;
}*/