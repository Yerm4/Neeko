import { jidNormalizedUser } from '@whiskeysockets/baileys';
import { safelyResponse } from '#core/response.js';
import {
    getContextInfo,
    registrarMapeoLidPn,
    obtenerVariantesUsuario
} from '#core/helpers.js';
import { SETTINGS } from '#config/settings.js';
import {
    muteUser,
    unmuteUser,
    getMutedList
} from '#core/mute.js';
import { obtenerInfoGrupo } from '#core/groupEvents.js';

const DEFAULT_MUTE_MS = 10 * 60 * 1000;
const MAX_MUTE_MS = 30 * 60 * 1000;
const MIN_MUTE_MS = 10 * 1000;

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
    const infoGrupo = await obtenerInfoGrupo(sock, chatId);
    const participantes = infoGrupo?.participants || [];
    const targetVariantes = await obtenerVariantesUsuario(sock, targetNorm);

    for (const p of participantes) {
        if (!p?.id) continue;
        if (p.lid && p.phoneNumber) registrarMapeoLidPn(p.lid, p.phoneNumber);
        else if (p.id && p.phoneNumber) registrarMapeoLidPn(p.id, p.phoneNumber);
        else if (p.id && p.lid) registrarMapeoLidPn(p.lid, p.id);

        const variantesSet = new Set(
            [p.id, p.lid, p.phoneNumber, ...targetVariantes.jids]
                .filter(Boolean)
                .map((jid) => jidNormalizedUser(jid))
        );

        const variantesParticipante = [p.id, p.lid, p.phoneNumber]
            .filter(Boolean)
            .map((jid) => jidNormalizedUser(jid));

        if (variantesParticipante.some((v) => targetVariantes.jids.has(v))) {
            const extra = await obtenerVariantesUsuario(sock, p.id, p.phoneNumber || p.lid);
            for (const v of extra.jids) variantesSet.add(v);

            return {
                participante: p,
                canonicalId: jidNormalizedUser(p.id),
                variantes: [...variantesSet]
            };
        }
    }

    return null;
}

export const muteCmd = {
    name: 'mute',
    triggers: ['!mute', '!silenciar'],
    cooldown: 3 * 1000,
    onlyAuthorized: true,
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

            const neekoIds = new Set(
                [
                    ...(sock.neekoIds || []),
                    sock.neekoJid,
                    sock.neekoLid,
                    sock.user?.id,
                    sock.user?.lid,
                    sock.user?.phoneNumber
                ]
                    .filter(Boolean)
                    .map(jidNormalizedUser)
            );
            if (variantes.some((jid) => neekoIds.has(jid))) {
                await safelyResponse(sock, msg, 'Neeko no se va a silenciar a sí misma.', true);
                return;
            }

            const owners = new Set();
            for (const ownerRaw of SETTINGS.adminJids || []) {
                if (!ownerRaw || ownerRaw.endsWith('@g.us')) continue;
                const ownerVars = await obtenerVariantesUsuario(sock, ownerRaw);
                for (const v of ownerVars.jids) owners.add(v);
            }

            if (
                participante.admin === 'admin' ||
                participante.admin === 'superadmin' ||
                variantes.some((jid) => owners.has(jid))
            ) {
                await safelyResponse(sock, msg, 'No puedo silenciar a un administrador.', true);
                return;
            }

            const { durationMs, fueLimitado } = parsearDuracionMute(rawText);
            const mutedBy = ctx.senderIdentities?.pn || ctx.senderId || msg.key?.participant || null;

            muteUser(chatId, variantes, canonicalId, durationMs, mutedBy);

            const numero = canonicalId.split('@')[0];
            const tiempoTexto = formatearDuracion(durationMs);
            const notaMax = fueLimitado ? ' _(límite máximo)_' : '';

            await safelyResponse(
                sock,
                msg,
                `@${numero} fue silenciado por *${tiempoTexto}*${notaMax}. Neeko ignorará sus mensajes.`,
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
    onlyAuthorized: true,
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
            const targetVars = await obtenerVariantesUsuario(sock, targetNorm);
            const variantes = resuelto ? resuelto.variantes : [...targetVars.jids];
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
    onlyAuthorized: true,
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