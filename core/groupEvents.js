import { jidNormalizedUser } from '@whiskeysockets/baileys';
import { SETTINGS } from '#config/settings.js';
import { isAllowedChat } from '#core/permisos.js';
import { getBotDb } from '#core/database.js';
import { registrarMapeoLidPn, obtenerVariantesUsuario } from '#core/helpers.js';

const METADATA_TTL_MS = 5 * 60 * 1000;

const DEFAULT_CONFIG = {
    welcome: false,
    goodbye: false,
    welcomeText: null,
    goodbyeText: null,
    kickText: null,
    rsEnabled: true
};

const MENSAJE_LLEGADA_NEEKO =
    `¡Holaa! *${SETTINGS.botName}* acaba de llegar a *{grupo}*~ \n` +
    `¡Qué buen sho'ma se siente por aquí!\n` +
    `Pueden escribir *!help* para ver todo lo que sé hacer.`;

const DEFAULT_WELCOME_TEXT =
    `¡Hola {usuario}! Bienvenido/a a *{grupo}* \n` +
    `${SETTINGS.botName} está feliz de ver un sho'ma nuevo por aquí. ¡Pásala genial!`;

const DEFAULT_GOODBYE_TEXT =
    `¡Adiós {usuario}! Se fue de *{grupo}*... \n` +
    `${SETTINGS.botName} espera que su sho'ma encuentre buen camino.`;

const DEFAULT_KICK_TEXT =
    `¡{usuario} fue expulsado/a de *{grupo}*! \n` +
    `Su sho'ma no encajaba por aquí!`;

const db = getBotDb();

const stmtGetGroup = db.prepare(`
    SELECT welcome, goodbye, welcome_text, goodbye_text, kick_text, rs_enabled
    FROM group_settings
    WHERE chat_id = :chat_id
`);

const stmtUpsertGroup = db.prepare(`
    INSERT INTO group_settings (chat_id, welcome, goodbye, welcome_text, goodbye_text, kick_text, rs_enabled)
    VALUES (:chat_id, :welcome, :goodbye, :welcome_text, :goodbye_text, :kick_text, :rs_enabled)
    ON CONFLICT(chat_id) DO UPDATE SET
        welcome = excluded.welcome,
        goodbye = excluded.goodbye,
        welcome_text = excluded.welcome_text,
        goodbye_text = excluded.goodbye_text,
        kick_text = excluded.kick_text,
        rs_enabled = excluded.rs_enabled
`);

const gruposConfigCache = new Map();
const metadataCache = new Map();

export function getGroupConfig(chatId) {
    if (gruposConfigCache.has(chatId)) {
        return { ...gruposConfigCache.get(chatId) };
    }

    const row = stmtGetGroup.get({ chat_id: chatId });
    const config = row
        ? {
              welcome: Boolean(row.welcome),
              goodbye: Boolean(row.goodbye),
              welcomeText: row.welcome_text ?? null,
              goodbyeText: row.goodbye_text ?? null,
              kickText: row.kick_text ?? null,
              rsEnabled: row.rs_enabled == null ? true : Boolean(row.rs_enabled)
          }
        : { ...DEFAULT_CONFIG };

    gruposConfigCache.set(chatId, config);
    return { ...config };
}

export function updateGroupConfig(chatId, patch) {
    const actual = getGroupConfig(chatId);
    const actualizado = { ...actual, ...patch };

    stmtUpsertGroup.run({
        chat_id: chatId,
        welcome: actualizado.welcome ? 1 : 0,
        goodbye: actualizado.goodbye ? 1 : 0,
        welcome_text: actualizado.welcomeText ?? null,
        goodbye_text: actualizado.goodbyeText ?? null,
        kick_text: actualizado.kickText ?? null,
        rs_enabled: actualizado.rsEnabled ? 1 : 0
    });

    gruposConfigCache.set(chatId, actualizado);
    return { ...actualizado };
}

async function obtenerInfoGrupo(sock, groupId) {
    const now = Date.now();
    const cached = metadataCache.get(groupId);
    if (cached && now - cached.fetchedAt < METADATA_TTL_MS) {
        return cached;
    }

    try {
        const meta = await sock.groupMetadata(groupId);
        const participantMap = new Map(cached?.participantMap || []);
        for (const p of meta?.participants || []) {
            if (!p?.id) continue;
            if (p.lid && p.phoneNumber) {
                registrarMapeoLidPn(p.lid, p.phoneNumber);
            } else if (p.id && p.phoneNumber) {
                registrarMapeoLidPn(p.id, p.phoneNumber);
            } else if (p.id && p.lid) {
                registrarMapeoLidPn(p.lid, p.id);
            }

            for (const variante of [p.id, p.lid, p.phoneNumber]) {
                if (variante) {
                    participantMap.set(jidNormalizedUser(variante), p.id);
                }
            }
        }

        const info = {
            subject: meta?.subject || 'este grupo',
            desc: meta?.desc?.trim() || 'Sin descripción',
            participantMap,
            fetchedAt: now
        };
        metadataCache.set(groupId, info);
        return info;
    } catch {
        return cached || {
            subject: 'este grupo',
            desc: 'Sin descripción',
            participantMap: new Map(),
            fetchedAt: now
        };
    }
}

function extraerCandidatosJid(participante) {
    if (!participante) return [];
    const rawList = typeof participante === 'string'
        ? [participante]
        : [participante.id, participante.phoneNumber, participante.lid];

    return rawList
        .filter(Boolean)
        .map((jid) => jidNormalizedUser(jid));
}

function esLaPropiaNeeko(participante, sock) {
    const neekoIds = new Set(
        [
            ...(sock.neekoIds || []),
            sock.neekoJid,
            sock.neekoLid,
            sock.user?.id ? jidNormalizedUser(sock.user.id) : null,
            sock.user?.lid ? jidNormalizedUser(sock.user.lid) : null,
            sock.user?.phoneNumber ? jidNormalizedUser(sock.user.phoneNumber) : null
        ].filter(Boolean)
    );

    if (neekoIds.size === 0) return false;
    const candidatos = extraerCandidatosJid(participante);
    return candidatos.some((jid) => neekoIds.has(jid));
}

async function fueExpulsado(participante, authorNorm, sock, participantMap) {
    if (!authorNorm) return false;
    if (esLaPropiaNeeko(authorNorm, sock)) return true;

    const candidatos = extraerCandidatosJid(participante);
    if (candidatos.includes(authorNorm)) return false;

    const authorVariantes = await obtenerVariantesUsuario(sock, authorNorm);
    for (const v of authorVariantes.jids) {
        if (candidatos.includes(v)) return false;
    }

    const authorCanonical = participantMap?.get(authorNorm);
    if (authorCanonical && candidatos.some((jid) => participantMap.get(jid) === authorCanonical)) {
        return false;
    }

    return true;
}

function aplicarPlantilla(plantilla, { mencionesTexto, subject, desc, adminTexto = '' }) {
    return plantilla
        .replace(/\{usuario\}/gi, mencionesTexto)
        .replace(/\{grupo\}/gi, subject)
        .replace(/\{desc\}/gi, desc)
        .replace(/\{admin\}/gi, adminTexto);
}

export function registrarEventosGrupo(sock, opciones = {}) {
    const { isActiveSocket = () => true } = opciones;

    sock.ev.on('group-participants.update', async (evento) => {
        try {
            if (!isActiveSocket()) return;

            const { id: groupId, participants, author, action } = evento || {};
            if (!groupId || !Array.isArray(participants) || participants.length === 0) return;
            if (action !== 'add' && action !== 'remove') return;

            if (!isAllowedChat({ key: { fromMe: false } }, groupId)) return;

            const authorNorm = author ? jidNormalizedUser(author) : null;
            let neekoAfectada = false;
            const usuariosNormales = [];

            for (const p of participants) {
                if (typeof p === 'object' && p) {
                    if (p.lid && p.phoneNumber) registrarMapeoLidPn(p.lid, p.phoneNumber);
                    else if (p.id && p.phoneNumber) registrarMapeoLidPn(p.id, p.phoneNumber);
                    else if (p.id && p.lid) registrarMapeoLidPn(p.lid, p.id);
                }

                if (esLaPropiaNeeko(p, sock)) {
                    neekoAfectada = true;
                } else {
                    const jidPrincipal = extraerCandidatosJid(p)[0];
                    if (jidPrincipal) {
                        usuariosNormales.push({ raw: p, jid: jidPrincipal });
                    }
                }
            }

            const config = getGroupConfig(groupId);
            console.log(
                `[EventosGrupo] ${action} en ${groupId} | usuarios=${usuariosNormales.map((u) => u.jid).join(', ') || 'ninguno'} | author=${authorNorm || 'N/A'} | neeko=${neekoAfectada}`
            );

            if (action === 'remove' && neekoAfectada) {
                metadataCache.delete(groupId);
                return;
            }

            if (action === 'add' && neekoAfectada) {
                const { subject, desc } = await obtenerInfoGrupo(sock, groupId);
                const neekoTag = (sock.neekoJid || sock.neekoLid || '').split('@')[0];
                const textoLlegada = aplicarPlantilla(MENSAJE_LLEGADA_NEEKO, {
                    mencionesTexto: neekoTag ? `@${neekoTag}` : SETTINGS.botName,
                    subject,
                    desc
                });

                await sock.sendMessage(groupId, { text: textoLlegada });
                if (usuariosNormales.length === 0) return;
            }

            if (usuariosNormales.length === 0) return;

            if (action === 'add' && config.welcome) {
                const { subject, desc } = await obtenerInfoGrupo(sock, groupId);
                const jids = usuariosNormales.map((u) => u.jid);
                const mencionesTexto = jids.map((jid) => `@${jid.split('@')[0]}`).join(', ');

                const plantilla = config.welcomeText || DEFAULT_WELCOME_TEXT;
                const texto = aplicarPlantilla(plantilla, { mencionesTexto, subject, desc });

                await sock.sendMessage(groupId, {
                    text: texto,
                    mentions: jids
                });
            } else if (action === 'remove' && config.goodbye) {
                const { subject, desc, participantMap } = await obtenerInfoGrupo(sock, groupId);
                const expulsados = [];
                const salieron = [];

                for (const u of usuariosNormales) {
                    if (await fueExpulsado(u.raw, authorNorm, sock, participantMap)) {
                        expulsados.push(u.jid);
                    } else {
                        salieron.push(u.jid);
                    }
                }

                const adminTexto = authorNorm ? `@${authorNorm.split('@')[0]}` : '';

                if (expulsados.length > 0) {
                    const mencionesTexto = expulsados.map((jid) => `@${jid.split('@')[0]}`).join(', ');
                    const plantilla = config.kickText || DEFAULT_KICK_TEXT;
                    const texto = aplicarPlantilla(plantilla, { mencionesTexto, subject, desc, adminTexto });
                    const mentions = authorNorm && !expulsados.includes(authorNorm) && /\{admin\}/i.test(plantilla)
                        ? [...expulsados, authorNorm]
                        : expulsados;

                    await sock.sendMessage(groupId, { text: texto, mentions });
                }

                if (salieron.length > 0) {
                    const mencionesTexto = salieron.map((jid) => `@${jid.split('@')[0]}`).join(', ');
                    const plantilla = config.goodbyeText || DEFAULT_GOODBYE_TEXT;
                    const texto = aplicarPlantilla(plantilla, { mencionesTexto, subject, desc });

                    await sock.sendMessage(groupId, { text: texto, mentions: salieron });
                }
            }
        } catch (err) {
            console.error('[EventosGrupo] Error en group-participants.update:', err?.message || err);
        }
    });
}

export async function enviarPruebaEventoGrupo(sock, groupId, tipo, { targetJid, adminJid } = {}) {
    const config = getGroupConfig(groupId);
    const { subject, desc } = await obtenerInfoGrupo(sock, groupId);

    if (tipo === 'llegada') {
        const neekoTag = (sock.neekoJid || sock.neekoLid || sock.user?.id || '').split('@')[0];
        const textoLlegada = aplicarPlantilla(MENSAJE_LLEGADA_NEEKO, {
            mencionesTexto: neekoTag ? `@${neekoTag}` : SETTINGS.botName,
            subject,
            desc
        });

        await sock.sendMessage(groupId, { text: textoLlegada });
        return;
    }

    const objetivo = targetJid
        ? jidNormalizedUser(targetJid)
        : (sock.neekoJid || sock.neekoLid || jidNormalizedUser(sock.user?.id));

    if (!objetivo) return;

    const mencionesTexto = `@${objetivo.split('@')[0]}`;
    const adminNorm = adminJid ? jidNormalizedUser(adminJid) : null;
    const adminTexto = adminNorm ? `@${adminNorm.split('@')[0]}` : '';

    let plantilla = DEFAULT_WELCOME_TEXT;
    if (tipo === 'goodbye') {
        plantilla = config.goodbyeText || DEFAULT_GOODBYE_TEXT;
    } else if (tipo === 'kick') {
        plantilla = config.kickText || DEFAULT_KICK_TEXT;
    } else {
        plantilla = config.welcomeText || DEFAULT_WELCOME_TEXT;
    }

    const texto = aplicarPlantilla(plantilla, {
        mencionesTexto,
        subject,
        desc,
        adminTexto
    });

    const mentions =
        tipo === 'kick' &&
        adminNorm &&
        adminNorm !== objetivo &&
        /\{admin\}/i.test(plantilla)
            ? [objetivo, adminNorm]
            : [objetivo];

    await sock.sendMessage(groupId, { text: texto, mentions });
}