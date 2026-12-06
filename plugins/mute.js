import { jidNormalizedUser } from '@whiskeysockets/baileys';
import { safelyResponse } from '#core/response.js';
import { getContextInfo } from '#core/helpers.js';
import { SETTINGS } from '#config/settings.js';
import {
    muteUser,
    unmuteUser,
    getMutedList
} from '#core/mute.js';

const DEFAULT_MUTE_MS = 10 * 60 * 1000; // 10 minutos
const MAX_MUTE_MS = 30 * 60 * 1000;     // 30 minutos máximo
const MIN_MUTE_MS = 10 * 1000;          // 10 segundos mínimo

const MULTIPLICADORES_MS = {
    s: 1000,
    seg: 1000,
    segs: 1000,
    m: 60 * 1000,
    min: 60 * 1000,
    mins: 60 * 1000,
    h: 60 * 60 * 1000,
    hr: 60 * 60 * 1000,
    hrs: 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000,
    dia: 24 * 60 * 60 * 1000,
    dias: 24 * 60 * 60 * 1000
};

function parsearDuracionMute(rawText) {
    // Ignorar el comando y cualquier token de mención (@12345)
    const tokens = rawText
        .trim()
        .split(/\s+/)
        .slice(1)
        .filter((token) => !token.startsWith('@'));

    for (const token of tokens) {
        const match = token.toLowerCase().match(/^(\d+(?:[.,]\d+)?)(s|segs?|m|mins?|h|hrs?|d|dias?)?$/);
        if (!match) continue;

        const cantidad = Number.parseFloat(match[1].replace(',', '.'));
        if (!Number.isFinite(cantidad) || cantidad <= 0) continue;

        // Si pone solo un número sin letra (ej. "!mute @user 15"), se interpreta como minutos
        const unidad = match[2] || 'm';
        const mult = MULTIPLICADORES_MS[unidad] || MULTIPLICADORES_MS.m;
        const msSolicitados = Math.round(cantidad * mult);

        if (msSolicitados > MAX_MUTE_MS) {
            return { durationMs: MAX_MUTE_MS, fueLimitado: true };
        }
        if (msSolicitados < MIN_MUTE_MS) {
            return { durationMs: MIN_MUTE_MS, fueLimitado: false };
        }
        return { durationMs: msSolicitados, fueLimitado: false };
    }

    return { durationMs: DEFAULT_MUTE_MS, fueLimitado: false };
}

function formatearDuracion(ms) {
    const totalSeg = Math.max(1, Math.ceil(ms / 1000));
    const mins = Math.floor(totalSeg / 60);
    const segs = totalSeg % 60;

    if (mins > 0 && segs > 0) return `${mins}m ${segs}s`;
    if (mins > 0) return `${mins}m`;
    return `${segs}s`;
}

function extraerObjetivoRaw(msg) {
    const ctxInfo = getContextInfo(msg);
    const mencionado = ctxInfo?.mentionedJid?.[0];
    const citado = ctxInfo?.quotedMessage ? ctxInfo.participant : null;
    const raw = mencionado || citado;
    return raw ? jidNormalizedUser(raw) : null;
}

async function resolverParticipanteGrupo(sock, chatId, targetNorm) {
    const meta = await sock.groupMetadata(chatId);
    const participantes = meta?.participants || [];

    for (const p of participantes) {
        if (!p?.id) continue;
        const variantes = [p.id, p.lid, p.phoneNumber]
            .filter(Boolean)
            .map((jid) => jidNormalizedUser(jid));

        if (variantes.includes(targetNorm)) {
            return {
                participante: p,
                canonicalId: jidNormalizedUser(p.id),
                variantes
            };
        }
    }

    return null;
}

export const muteCmd = {
    name: 'mute',
    triggers: ['!mute', '!silenciar'],
    cooldown: 3 * 1000,
    onlyAdmin: true,
    onlyGroup: true,

    async execute(ctx) {
        const { sock, msg, chatId, rawText } = ctx;
        const targetNorm = extraerObjetivoRaw(msg);

        if (!targetNorm) {
            await safelyResponse(
                sock,
                msg,
                'Menciona a alguien o responde a su mensaje.\nEjemplo: *!mute @usuario 15m* (por defecto 10m, máximo 30m).',
                true
            );
            return;
        }

        try {
            const resuelto = await resolverParticipanteGrupo(sock, chatId, targetNorm);

            if (!resuelto) {
                await safelyResponse(sock, msg, 'No encontré a esa persona dentro del grupo.', true);
                return;
            }

            const { participante, canonicalId, variantes } = resuelto;

            // Evitar silenciar a la propia Neeko
            const neekoIds = new Set([sock.neekoJid, sock.neekoLid].filter(Boolean));
            if (variantes.some((jid) => neekoIds.has(jid))) {
                await safelyResponse(sock, msg, 'Neeko no se va a silenciar a sí misma.', true);
                return;
            }

            // Evitar silenciar a admins del grupo o dueños del bot
            const owners = new Set((SETTINGS.adminJids || []).map((jid) => jidNormalizedUser(jid)));
            if (
                participante.admin === 'admin' ||
                participante.admin === 'superadmin' ||
                variantes.some((jid) => owners.has(jid))
            ) {
                await safelyResponse(sock, msg, 'No puedo silenciar a un administrador.', true);
                return;
            }

            const { durationMs, fueLimitado } = parsearDuracionMute(rawText);
            const mutedBy = msg.key?.participant || msg.participant || null;

            muteUser(chatId, variantes, canonicalId, durationMs, mutedBy);

            const numero = canonicalId.split('@')[0];
            const tiempoTexto = formatearDuracion(durationMs);
            const notaMax = fueLimitado ? ' _(límite máximo)_' : '';

            await safelyResponse(
                sock,
                msg,
                `🔇 @${numero} fue silenciado por *${tiempoTexto}*${notaMax}. Neeko ignorará sus mensajes.`,
                true,
                { mentions: [canonicalId] }
            );
        } catch (err) {
            console.error('Error en comando !mute:', err);
            await safelyResponse(sock, msg, 'No pude silenciar a ese usuario en este momento.', true);
        }
    }
};

export const unmuteCmd = {
    name: 'unmute',
    triggers: ['!unmute', '!desilenciar'],
    cooldown: 3 * 1000,
    onlyAdmin: true,
    onlyGroup: true,

    async execute(ctx) {
        const { sock, msg, chatId } = ctx;
        const targetNorm = extraerObjetivoRaw(msg);

        if (!targetNorm) {
            await safelyResponse(
                sock,
                msg,
                'Menciona a alguien o responde a su mensaje para quitarle el silencio.',
                true
            );
            return;
        }

        try {
            const resuelto = await resolverParticipanteGrupo(sock, chatId, targetNorm);
            const variantes = resuelto ? resuelto.variantes : [targetNorm];
            const canonicalId = resuelto ? resuelto.canonicalId : targetNorm;

            const quitado = unmuteUser(chatId, variantes);

            if (!quitado) {
                await safelyResponse(sock, msg, 'Ese usuario no estaba silenciado.', true);
                return;
            }

            const numero = canonicalId.split('@')[0];
            await safelyResponse(
                sock,
                msg,
                `🔊 @${numero} ya puede volver a interactuar con Neeko.`,
                true,
                { mentions: [canonicalId] }
            );
        } catch (err) {
            console.error('Error en comando !unmute:', err);
            await safelyResponse(sock, msg, 'Ocurrió un error al quitar el silencio.', true);
        }
    }
};

export const mutelistCmd = {
    name: 'mutelist',
    triggers: ['!mutelist', '!silenciados'],
    cooldown: 3 * 1000,
    onlyAdmin: true,
    onlyGroup: true,

    async execute(ctx) {
        const { sock, msg, chatId } = ctx;
        const silenciados = getMutedList(chatId);

        if (!silenciados.length) {
            await safelyResponse(sock, msg, 'No hay usuarios silenciados en este grupo.', true);
            return;
        }

        const mentions = silenciados.map((item) => item.canonicalId);
        const lineas = silenciados.map((item, idx) => {
            const numero = item.canonicalId.split('@')[0];
            return `${idx + 1}. @${numero} — *${formatearDuracion(item.remainingMs)}* restantes`;
        });

        await safelyResponse(
            sock,
            msg,
            `*Usuarios silenciados en este grupo:*\n${lineas.join('\n')}`,
            true,
            { mentions }
        );
    }
};