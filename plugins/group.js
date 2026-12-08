import { safelyResponse } from '#core/response.js';
import { getContextInfo } from '#core/helpers.js';
import {
    getGroupConfig,
    updateGroupConfig,
    enviarPruebaEventoGrupo
} from '#core/groupEvents.js';

const ACTIVAR_ARGS = new Set(['on', 'activar', '1', 'true', 'si', 'sí']);
const DESACTIVAR_ARGS = new Set(['off', 'desactivar', '0', 'false', 'no']);
const MAX_TEMPLATE_LENGTH = 800;

export const welcomeCmd = {
    name: 'welcome',
    triggers: ['!welcome'],
    cooldown: 3 * 1000,
    onlyAuthorized: true,
    onlyGroup: true,

    async execute(ctx) {
        const { sock, msg, chatId, text } = ctx;
        const arg = text.replace(/^!welcome\b/i, '').trim();
        const cfg = getGroupConfig(chatId);

        if (!arg) {
            const estado = cfg.welcome ? 'Activadas' : 'Desactivadas';
            const actual = cfg.welcomeText ? `\n*Mensaje actual:*\n${cfg.welcomeText}` : '\n*Mensaje actual:* Predeterminado de Neeko';
            await safelyResponse(
                sock,
                msg,
                `*Bienvenidas del grupo:* ${estado}${actual}\n\nUsa *!welcome on* / *!welcome off* o personalízalo con *!setwelcome <texto>*.`,
                true
            );
            return;
        }

        if (ACTIVAR_ARGS.has(arg)) {
            updateGroupConfig(chatId, { welcome: true });
            await safelyResponse(sock, msg, '¡Listo! Neeko activó las bienvenidas en este grupo', true);
            return;
        }

        if (DESACTIVAR_ARGS.has(arg)) {
            updateGroupConfig(chatId, { welcome: false });
            await safelyResponse(sock, msg, '¡Listo! Neeko desactivó las bienvenidas en este grupo', true);
            return;
        }

        await safelyResponse(sock, msg, 'Usa *!welcome on* o *!welcome off*', true);
    }
};

export const goodbyeCmd = {
    name: 'goodbye',
    triggers: ['!goodbye'],
    cooldown: 3 * 1000,
    onlyAuthorized: true,
    onlyGroup: true,

    async execute(ctx) {
        const { sock, msg, chatId, text } = ctx;
        const arg = text.replace(/^!goodbye\b/i, '').trim();
        const cfg = getGroupConfig(chatId);

        if (!arg) {
            const estado = cfg.goodbye ? 'Activadas' : 'Desactivadas';
            const actual = cfg.goodbyeText ? `\n*Mensaje actual:*\n${cfg.goodbyeText}` : '\n*Mensaje actual:* Predeterminado de Neeko';
            await safelyResponse(
                sock,
                msg,
                `*Despedidas del grupo:* ${estado}${actual}\n\nUsa *!goodbye on* / *!goodbye off* o personalízalo con *!setgoodbye <texto>*.`,
                true
            );
            return;
        }

        if (ACTIVAR_ARGS.has(arg)) {
            updateGroupConfig(chatId, { goodbye: true });
            await safelyResponse(sock, msg, '¡Listo! Neeko activó las despedidas en este grupo', true);
            return;
        }

        if (DESACTIVAR_ARGS.has(arg)) {
            updateGroupConfig(chatId, { goodbye: false });
            await safelyResponse(sock, msg, '¡Listo! Neeko desactivó las despedidas en este grupo', true);
            return;
        }

        await safelyResponse(sock, msg, 'Usa *!goodbye on* o *!goodbye off*', true);
    }
};

export const setWelcomeCmd = {
    name: 'setwelcome',
    triggers: ['!setwelcome'],
    cooldown: 3 * 1000,
    onlyAuthorized: true,
    onlyGroup: true,

    async execute(ctx) {
        const { sock, msg, chatId, rawText } = ctx;
        const nuevoTexto = rawText.replace(/^!setwelcome\b/i, '').trim();

        if (!nuevoTexto) {
            await safelyResponse(
                sock,
                msg,
                'Escribe el mensaje después de *!setwelcome*.\n\n*Variables disponibles:*\n• `{usuario}` — Menciona al miembro\n• `{grupo}` — Nombre del grupo\n• `{desc}` — Descripción del grupo\n\nUsa *!setwelcome reset* para volver al mensaje original de Neeko.',
                true
            );
            return;
        }

        if (nuevoTexto.toLowerCase() === 'reset') {
            updateGroupConfig(chatId, { welcomeText: null });
            await safelyResponse(sock, msg, '¡Listo! Neeko volvió a su mensaje de bienvenida original.', true);
            return;
        }

        if (nuevoTexto.length > MAX_TEMPLATE_LENGTH) {
            await safelyResponse(
                sock,
                msg,
                `El mensaje es demasiado largo (${nuevoTexto.length}/${MAX_TEMPLATE_LENGTH} caracteres).`,
                true
            );
            return;
        }

        const cfg = updateGroupConfig(chatId, { welcomeText: nuevoTexto });
        const aviso = cfg.welcome ? '' : '\n\n_(Recuerda activarlas con *!welcome on* para que se envíen)_';
        await safelyResponse(sock, msg, `¡Mensaje de bienvenida guardado! ✅${aviso}`, true);
    }
};

export const setGoodbyeCmd = {
    name: 'setgoodbye',
    triggers: ['!setgoodbye'],
    cooldown: 3 * 1000,
    onlyAuthorized: true,
    onlyGroup: true,

    async execute(ctx) {
        const { sock, msg, chatId, rawText } = ctx;
        const nuevoTexto = rawText.replace(/^!setgoodbye\b/i, '').trim();

        if (!nuevoTexto) {
            await safelyResponse(
                sock,
                msg,
                'Escribe el mensaje después de *!setgoodbye*.\n\n*Variables disponibles:*\n• `{usuario}` — Menciona al miembro\n• `{grupo}` — Nombre del grupo\n• `{desc}` — Descripción del grupo\n\nUsa *!setgoodbye reset* para volver al mensaje original de Neeko.',
                true
            );
            return;
        }

        if (nuevoTexto.toLowerCase() === 'reset') {
            updateGroupConfig(chatId, { goodbyeText: null });
            await safelyResponse(sock, msg, '¡Listo! Neeko volvió a su mensaje de despedida original.', true);
            return;
        }

        if (nuevoTexto.length > MAX_TEMPLATE_LENGTH) {
            await safelyResponse(
                sock,
                msg,
                `El mensaje es demasiado largo (${nuevoTexto.length}/${MAX_TEMPLATE_LENGTH} caracteres).`,
                true
            );
            return;
        }

        const cfg = updateGroupConfig(chatId, { goodbyeText: nuevoTexto });
        const aviso = cfg.goodbye ? '' : '\n\n_(Recuerda activarlas con *!goodbye on* para que se envíen)_';
        await safelyResponse(sock, msg, `¡Mensaje de despedida guardado! ${aviso}`, true);
    }
};

export const setKickCmd = {
    name: 'setkick',
    triggers: ['!setkick'],
    cooldown: 3 * 1000,
    onlyAuthorized: true,
    onlyGroup: true,

    async execute(ctx) {
        const { sock, msg, chatId, rawText } = ctx;
        const nuevoTexto = rawText.replace(/^!setkick\b/i, '').trim();

        if (!nuevoTexto) {
            await safelyResponse(
                sock,
                msg,
                'Escribe el mensaje después de *!setkick*.\n\n*Variables disponibles:*\n• `{usuario}` — Menciona al expulsado\n• `{admin}` — Menciona a quien expulsó\n• `{grupo}` — Nombre del grupo\n• `{desc}` — Descripción del grupo\n\nUsa *!setkick reset* para volver al mensaje original de Neeko.',
                true
            );
            return;
        }

        if (nuevoTexto.toLowerCase() === 'reset') {
            updateGroupConfig(chatId, { kickText: null });
            await safelyResponse(sock, msg, '¡Listo! Neeko volvió a su mensaje de expulsión original.', true);
            return;
        }

        if (nuevoTexto.length > MAX_TEMPLATE_LENGTH) {
            await safelyResponse(
                sock,
                msg,
                `El mensaje es demasiado largo (${nuevoTexto.length}/${MAX_TEMPLATE_LENGTH} caracteres).`,
                true
            );
            return;
        }

        const cfg = updateGroupConfig(chatId, { kickText: nuevoTexto });
        const aviso = cfg.goodbye ? '' : '\n\n_(Recuerda activarlas con *!goodbye on* para que se envíen)_';
        await safelyResponse(sock, msg, `¡Mensaje de expulsión guardado! ${aviso}`, true);
    }
};

function obtenerObjetivoPrueba(msg) {
    const ctxInfo = getContextInfo(msg);
    const mencionado = ctxInfo?.mentionedJid?.[0];
    const citado = ctxInfo?.participant;
    const ejecutor = msg.key?.participant || msg.participant;
    return {
        targetJid: mencionado || citado || ejecutor,
        adminJid: ejecutor
    };
}

export const testWelcomeCmd = {
    name: 'test.welcome',
    triggers: ['!test.welcome'],
    cooldown: 5 * 1000,
    onlyAuthorized: true,
    onlyGroup: true,

    async execute(ctx) {
        const { sock, msg, chatId } = ctx;
        const { targetJid } = obtenerObjetivoPrueba(msg);
        await enviarPruebaEventoGrupo(sock, chatId, 'welcome', { targetJid });
    }
};

export const testGoodbyeCmd = {
    name: 'test.goodbye',
    triggers: ['!test.goodbye'],
    cooldown: 5 * 1000,
    onlyAuthorized: true,
    onlyGroup: true,

    async execute(ctx) {
        const { sock, msg, chatId } = ctx;
        const { targetJid } = obtenerObjetivoPrueba(msg);
        await enviarPruebaEventoGrupo(sock, chatId, 'goodbye', { targetJid });
    }
};

export const testKickCmd = {
    name: 'test.kick',
    triggers: ['!test.kick'],
    cooldown: 5 * 1000,
    onlyAuthorized: true,
    onlyGroup: true,

    async execute(ctx) {
        const { sock, msg, chatId } = ctx;
        const { targetJid, adminJid } = obtenerObjetivoPrueba(msg);
        await enviarPruebaEventoGrupo(sock, chatId, 'kick', { targetJid, adminJid });
    }
};

export const testLlegadaCmd = {
    name: 'test.llegada',
    triggers: ['!test.llegada', '!test.neeko'],
    cooldown: 5 * 1000,
    onlyAuthorized: true,
    onlyGroup: true,

    async execute(ctx) {
        const { sock, msg, chatId } = ctx;
        await enviarPruebaEventoGrupo(sock, chatId, 'llegada');
    }
};