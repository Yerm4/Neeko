import { jidNormalizedUser } from '@whiskeysockets/baileys';
import { safelyResponse, marcarLeidoSeguro } from '#core/response.js';
import { getContextInfo } from '#core/helpers.js';

export const deleteCmd = {
    name: 'delete',
    triggers: ['!delete', '!del'],
    cooldown: 2 * 1000,
    onlyGroup: true,
    onlyAuthorized: true,
    onlyBotAdmin: true,
    onlyPrivate: false,

    async execute(ctx) {
        const { sock, msg, chatId } = ctx;
        const contextInfo = getContextInfo(msg);

        if (!contextInfo?.stanzaId) {
            await safelyResponse(sock, msg, 'Necesitas responder a un mensaje para borrarlo.', true);
            return;
        }

        const participantCitado = contextInfo.participant
            ? jidNormalizedUser(contextInfo.participant)
            : undefined;

        const targetKey = {
            remoteJid: chatId,
            id: contextInfo.stanzaId,
            ...(participantCitado ? { participant: participantCitado } : {}),
            fromMe: false
        };

        try {
            await marcarLeidoSeguro(sock, msg);

            // 1. Borra el mensaje citado
            await sock.sendMessage(chatId, { delete: targetKey });

            // 2. Borra también el mensaje del comando (!delete / !del)
            if (msg?.key) {
                await sock.sendMessage(chatId, { delete: msg.key });
            }
        } catch (error) {
            await safelyResponse(sock, msg, 'No pude borrar el mensaje.', true);
            console.error(`Error en delete.js: ${error}`);
        }
    }
};