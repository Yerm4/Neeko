import { obtenerStickerAleatorio, contarStickers } from '#core/database.js';
import { getGroupConfig, updateGroupConfig } from '#core/groupEvents.js';
import { isAuthorized, responderNoAutorizado } from '#core/permisos.js';
import { sendSoundSticker } from '#core/soundSticker.js';
import { safelyResponse } from '#core/response.js';

const esperar = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ultimoPorChat = new Map();

const ACTIVAR_ARGS = new Set(['on', 'activar', '1', 'true', 'si', 'sí']);
const DESACTIVAR_ARGS = new Set(['off', 'desactivar', '0', 'false', 'no']);

export const randomStickerCmd = {
    name: 'rs',
    triggers: ['!rs', '!randomsticker'],
    cooldown: 3 * 1000,
    onlyAuthorized: false,
    onlyGroup: false,

    async execute(ctx) {
        const { sock, msg, chatId, text, senderId, senderAlt, senderIdentities } = ctx;
        const arg = text.trim().split(/\s+/)[1]?.toLowerCase();
        const esGrupo = chatId.endsWith('@g.us');

        if (arg === 'total' || arg === 'count') {
            const total = contarStickers();
            await safelyResponse(sock, msg, `Neeko tiene *${total}* stickers guardados.`, true);
            return;
        }

        if (arg && (ACTIVAR_ARGS.has(arg) || DESACTIVAR_ARGS.has(arg) || arg === 'estado' || arg === 'status')) {
            if (!esGrupo) {
                await safelyResponse(sock, msg, 'Este ajuste solo aplica dentro de grupos.', true);
                return;
            }

            const autorizado = await isAuthorized(
                sock,
                chatId,
                senderId,
                senderAlt,
                senderIdentities,
                msg
            );

            if (!autorizado) {
                await responderNoAutorizado(sock, msg);
                return;
            }

            if (arg === 'estado' || arg === 'status') {
                const cfg = getGroupConfig(chatId);
                const estado = cfg.rsEnabled ? 'Activados' : 'Desactivados';
                await safelyResponse(
                    sock,
                    msg,
                    `*Stickers aleatorios (!rs):* ${estado}\nUsa *!rs on* o *!rs off* para cambiarlo.`,
                    true
                );
                return;
            }

            const activar = ACTIVAR_ARGS.has(arg);
            updateGroupConfig(chatId, { rsEnabled: activar });

            await safelyResponse(
                sock,
                msg,
                activar
                    ? '¡Listo! Neeko activó *!rs* en este grupo.'
                    : '¡Listo! Neeko desactivó *!rs* en este grupo.',
                true
            );
            return;
        }

        if (esGrupo && !getGroupConfig(chatId).rsEnabled) {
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

        ultimoPorChat.set(chatId, sticker.filename);
        if (ultimoPorChat.size > 300) {
            ultimoPorChat.delete(ultimoPorChat.keys().next().value);
        }

        const retraso = Math.floor(Math.random() * 1000) + 1000;
        await esperar(retraso);

        if (sticker.has_audio && sticker.audioBuffer) {
            try {
                await sendSoundSticker(sock, chatId, sticker.buffer, sticker.audioBuffer, {
                    quoted: msg,
                    durationSec: sticker.audio_duration || undefined
                });
                return;
            } catch (err) {
                console.error('Falló el envío de sound sticker en !rs, enviando como animado:', err);
            }
        }

        await sock.sendMessage(
            chatId,
            {
                sticker: sticker.buffer,
                isAnimated: Boolean(sticker.is_animated)
            },
            { quoted: msg }
        );
    }
};