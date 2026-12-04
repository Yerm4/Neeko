import { jidNormalizedUser } from '@whiskeysockets/baileys';
import { safelyResponse } from '#core/response.js';
import { getContextInfo, normalizarDestino } from '#core/helpers.js';

export const banCmd = {
    name: 'ban',
    triggers: ['!ban', '!kick'],
    cooldown: 5 * 1000,
    onlyAdmin: true,
    onlyGroup: true,

    async execute(ctx) {
        const { sock, msg, chatId, rawText } = ctx;
        const ctxInfo = getContextInfo(msg);

        const mencionados = ctxInfo?.mentionedJid || [];
        const citado = ctxInfo?.participant ? [ctxInfo.participant] : [];

        // Ignorar tokens que empiecen con '@' para no convertir IDs de mención (@lid) en @s.whatsapp.net falsos
        const partes = rawText
            .trim()
            .split(/\s+/)
            .slice(1)
            .filter((token) => !token.startsWith('@'));
        const porNumero = partes.map(normalizarDestino).filter(Boolean);

        const candidatos = [...new Set([...mencionados, ...citado, ...porNumero])]
            .map((jid) => jidNormalizedUser(jid))
            .filter(Boolean);

        if (!candidatos.length) {
            await safelyResponse(
                sock,
                msg,
                'Menciona a alguien o responde a su mensaje',
                true
            );
            return;
        }

        try {
            const meta = await sock.groupMetadata(chatId);
            const participantes = meta?.participants || [];

            // Mapear cualquier variante (id, lid, phoneNumber) al p.id real que usa el grupo
            const mapaParticipantes = new Map();
            for (const p of participantes) {
                if (!p?.id) continue;
                for (const variante of [p.id, p.lid, p.phoneNumber]) {
                    if (variante) {
                        mapaParticipantes.set(jidNormalizedUser(variante), p.id);
                    }
                }
            }

            const objetivos = [
                ...new Set(
                    candidatos
                        .map((jid) => mapaParticipantes.get(jid))
                        .filter(Boolean)
                )
            ];

            if (!objetivos.length) {
                await safelyResponse(
                    sock,
                    msg,
                    'No encontré a esa persona dentro del grupo.',
                    true
                );
                return;
            }

            await sock.groupParticipantsUpdate(chatId, objetivos, 'remove');
        } catch (err) {
            console.error('Error al sacar participante:', err);
            await safelyResponse(
                sock,
                msg,
                'No pude sacar a esa persona. Revisa que Neeko sea admin y que el dato sea válido.',
                true
            );
        }
    }
};