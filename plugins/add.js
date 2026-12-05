import { safelyResponse } from "#core/response.js";
import { normalizarDestino } from "#core/helpers.js";



export const addCmd = {
    name: 'add',
    triggers: ['!add', '!añadir'],
    cooldown: 5 * 1000,
    onlyAdmin: true,
    onlyGroup: true,

    async execute(ctx) {
        const { sock, msg, chatId, rawText } = ctx;
        const partes = rawText.trim().split(/\s+/).slice(1);
        const objetivos = [...new Set(partes.map(normalizarDestino).filter(Boolean))];

        if (!objetivos.length) {
            await safelyResponse(
                sock,
                msg,
                'Escribe el número con código de país, ej: *!añadir 584120034567*',
                true
            );
            return;
        }

        try {
            await sock.groupParticipantsUpdate(chatId, objetivos, 'add');
            return
        } catch (err) {
            console.error('Error al añadir participante:', err);
            await safelyResponse(
                sock,
                msg,
                'No pude añadir a esa persona. Revisa que Neeko sea admin y el número tenga código de país.',
                true
            );
        }
    }
};
