import { updateAdmins, invalidarCacheGrupo } from '#core/permisos.js';
import { safelyResponse } from '#core/response.js';

export const cacheCmd = {
    name: 'cache',
    triggers: ['!cache'],
    cooldown: 45 * 1000,
    onlyAuthorized: false,
    onlyGroup: true,
    onlyPrivate: false,
    
    async execute(ctx) {
        const { sock, msg, chatId } = ctx;

        invalidarCacheGrupo(chatId);
        const ok = await updateAdmins(sock, chatId);
        if (!ok) {
            await safelyResponse(sock, msg, 'Error actualizando cache', true);
            return;
        }

        await safelyResponse(sock, msg, 'Cache del grupo actualizada', true);
    }
};