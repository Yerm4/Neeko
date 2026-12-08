/*import { readFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import { safelyResponse } from '#core/response.js';
import { isSpam } from '#core/cooldown.js';
const COOLDOWN = 3 * 1000

export async function manejarAudio(ctx) {
    const { sock, msg, chatId, text, timeNow, botState } = ctx;
    
    if (text !== '!audio') return false;

    if (isSpam(ctx, "audio", COOLDOWN)) {
        return true
    }

    // Cambia 'music' por 'downloads' y 'cancion.mp3' por el nombre real de tu archivo
    const rutaAudio = path.join(os.homedir(), 'storage', 'music', 'Aishite.mp3');

    try {
        await sock.readMessages([msg.key]);
        await sock.sendPresenceUpdate('recording', chatId);

        const bufferAudio = await readFile(rutaAudio);

        await sock.sendPresenceUpdate('paused', chatId);
        await sock.sendMessage(
            chatId,
            {
                audio: bufferAudio,
                mimetype: 'audio/mpeg',
                ptt: false
            },
            { quoted: msg }
        );
    } catch (error) {
        console.error('Error al leer o enviar el audio:', error);
        await sock.sendPresenceUpdate('paused', chatId);
        await safelyResponse(
            sock,
            msg,
            'No pude leer o enviar el audio. Revisa la ruta y el nombre del archivo.',
            true
        );
    }

    return true;
}*/