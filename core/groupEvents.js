import { jidNormalizedUser } from '@whiskeysockets/baileys';
import { SETTINGS } from '#config/settings.js';
import { isAllowedChat, invalidarCacheGrupo } from '#core/permisos.js';
import { getBotDb } from '#core/database.js';
import { registrarMapeoLidPn, obtenerVariantesUsuario } from '#core/helpers.js';
import { extraerFotoPerfil } from '#plugins/pfp.js';

const METADATA_TTL_MS = 5 * 60 * 1000;
const METADATA_ERROR_TTL_MS = 30 * 1000;

// Ventana de agrupación anti-spam para ráfagas de entradas/salidas
const BATCH_DEBOUNCE_MS = 4500;
const BATCH_MAX_WAIT_MS = 12000;
const MAX_MENTIONS_PER_MSG = 15;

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

const DEFAULT_WELCOME_TEXT_PLURAL =
    `¡Hola {usuario}! Bienvenidos/as a *{grupo}* \n` +
    `${SETTINGS.botName} está feliz de ver nuevos sho'ma por aquí. ¡Pásenla genial!`;

const DEFAULT_GOODBYE_TEXT =
    `¡Adiós {usuario}! Se fue de *{grupo}*... \n` +
    `${SETTINGS.botName} espera que su sho'ma encuentre buen camino.`;

const DEFAULT_GOODBYE_TEXT_PLURAL =
    `¡Adiós {usuario}! Se fueron de *{grupo}*... \n` +
    `${SETTINGS.botName} espera que sus sho'ma encuentren buen camino.`;

const DEFAULT_KICK_TEXT =
    `¡{usuario} fue expulsado/a de *{grupo}*! \n` +
    `Su sho'ma no encajaba por aquí!`;

const DEFAULT_KICK_TEXT_PLURAL =
    `¡{usuario} fueron expulsados/as de *{grupo}*! \n` +
    `Sus sho'ma no encajaban por aquí!`;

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
const inFlightMetadata = new Map();
const pendingBatches = new Map();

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

export async function obtenerInfoGrupo(sock, groupId) {
    const now = Date.now();
    const cached = metadataCache.get(groupId);
    if (cached && now < cached.expiresAt) {
        return cached;
    }

    if (inFlightMetadata.has(groupId)) {
        return await inFlightMetadata.get(groupId);
    }

    const promesa = (async () => {
        try {
            const meta = await sock.groupMetadata(groupId);
            const participantMap = new Map(cached?.participantMap || []);
            const adminIds = new Set();

            for (const p of meta?.participants || []) {
                if (!p?.id) continue;

                if (p.lid && p.phoneNumber) {
                    registrarMapeoLidPn(p.lid, p.phoneNumber);
                } else if (p.id && p.phoneNumber) {
                    registrarMapeoLidPn(p.id, p.phoneNumber);
                } else if (p.id && p.lid) {
                    registrarMapeoLidPn(p.lid, p.id);
                }

                const variantes = [p.id, p.lid, p.phoneNumber]
                    .filter(Boolean)
                    .map((v) => jidNormalizedUser(v));

                const esAdmin = p.admin === 'admin' || p.admin === 'superadmin';

                for (const variante of variantes) {
                    participantMap.set(variante, p.id);
                    if (esAdmin) {
                        adminIds.add(variante);
                    }
                }
            }

            const info = {
                subject: meta?.subject || 'este grupo',
                desc: meta?.desc?.trim() || 'Sin descripción',
                participants: meta?.participants || [],
                participantMap,
                adminIds,
                expiresAt: Date.now() + METADATA_TTL_MS
            };
            metadataCache.set(groupId, info);
            return info;
        } catch {
            const fallback = cached
                ? { ...cached, expiresAt: Date.now() + METADATA_ERROR_TTL_MS }
                : {
                      subject: 'este grupo',
                      desc: 'Sin descripción',
                      participants: [],
                      participantMap: new Map(),
                      adminIds: new Set(),
                      expiresAt: Date.now() + METADATA_ERROR_TTL_MS
                  };
            metadataCache.set(groupId, fallback);
            return fallback;
        }
    })();

    inFlightMetadata.set(groupId, promesa);
    try {
        return await promesa;
    } finally {
        inFlightMetadata.delete(groupId);
    }
}

async function obtenerFotoBienvenida(sock, groupId, jid, identidadesPrevias = null) {
    if (!jid) return null;

    const candidatosSet = new Set([jidNormalizedUser(jid)]);

    if (identidadesPrevias) {
        for (const id of identidadesPrevias) {
            if (id) candidatosSet.add(jidNormalizedUser(id));
        }
    }

    const variantes = await obtenerVariantesUsuario(sock, jid);
    for (const v of variantes.jids) {
        candidatosSet.add(v);
    }

    const infoGrupo = await obtenerInfoGrupo(sock, groupId);
    for (const p of infoGrupo?.participants || []) {
        if (!p?.id) continue;
        const varsMiembro = [p.id, p.lid, p.phoneNumber]
            .filter(Boolean)
            .map(jidNormalizedUser);

        if (varsMiembro.some((id) => candidatosSet.has(id))) {
            for (const id of varsMiembro) candidatosSet.add(id);
        }
    }

    // Prioriza @s.whatsapp.net antes que @lid para resolver la foto en el primer intento
    const candidatosOrdenados = [...candidatosSet].sort((a, b) => {
        const aPn = a.endsWith('@s.whatsapp.net') ? 0 : 1;
        const bPn = b.endsWith('@s.whatsapp.net') ? 0 : 1;
        return aPn - bPn;
    });

    for (const candidatoJid of candidatosOrdenados) {
        const fotoUrl = await extraerFotoPerfil(sock, candidatoJid);
        if (fotoUrl) return fotoUrl;
    }

    return null;
}

function extraerCandidatosJid(participante) {
    if (!participante) return [];
    const rawList = typeof participante === 'string'
        ? [participante]
        : [participante.id, participante.phoneNumber, participante.lid];

    return [...new Set(rawList.filter(Boolean).map((jid) => jidNormalizedUser(jid)))];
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

async function expandirIdentidades(sock, jidsList, participantMap) {
    const set = new Set();

    for (const raw of jidsList) {
        if (!raw) continue;
        const norm = jidNormalizedUser(raw);
        set.add(norm);

        const canonical = participantMap?.get(norm);
        if (canonical) set.add(jidNormalizedUser(canonical));

        const vars = await obtenerVariantesUsuario(sock, norm);
        for (const v of vars.jids) {
            set.add(v);
            const mapped = participantMap?.get(v);
            if (mapped) set.add(jidNormalizedUser(mapped));
        }
    }

    return set;
}

async function fueExpulsado(participante, authorNorm, sock, infoGrupo) {
    if (!authorNorm) return false;
    if (esLaPropiaNeeko(authorNorm, sock)) return true;

    const { participantMap, adminIds } = infoGrupo;

    const candidatos = await expandirIdentidades(
        sock,
        extraerCandidatosJid(participante),
        participantMap
    );
    const authorIdentidades = await expandirIdentidades(
        sock,
        [authorNorm],
        participantMap
    );

    // 1. Si el actor y el usuario que sale comparten cualquier identificador (PN o LID), salió por su cuenta
    for (const id of authorIdentidades) {
        if (candidatos.has(id)) {
            return false;
        }
    }

    // 2. En WhatsApp solo un admin puede expulsar; si el autor no es admin del grupo, fue salida voluntaria
    if (adminIds && adminIds.size > 0) {
        const esSuperAdminBot = [...authorIdentidades].some((id) =>
            SETTINGS.adminJids.includes(id)
        );
        const esAdminGrupo = [...authorIdentidades].some((id) => adminIds.has(id));

        if (!esAdminGrupo && !esSuperAdminBot) {
            return false;
        }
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

function formatearMencionesLote(jids) {
    const unicos = [...new Set(jids)];
    const visibles = unicos.slice(0, MAX_MENTIONS_PER_MSG);
    const restantes = unicos.length - visibles.length;

    const base = visibles.map((jid) => `@${jid.split('@')[0]}`).join(', ');
    const texto = restantes > 0 ? `${base} y ${restantes} más` : base;

    return { texto, mentions: visibles };
}

function cancelarPendientesOpuestos(groupId, actionOpuesta, identidades) {
    const keyOpuesta = `${groupId}:${actionOpuesta}`;
    const loteOpuesto = pendingBatches.get(keyOpuesta);
    if (!loteOpuesto) return false;

    let cancelado = false;
    for (const [jid, item] of loteOpuesto.items.entries()) {
        const idsItem = item?.identidades || new Set([jid]);
        for (const id of identidades) {
            if (idsItem.has(id)) {
                loteOpuesto.items.delete(jid);
                cancelado = true;
                break;
            }
        }
    }

    if (loteOpuesto.items.size === 0) {
        clearTimeout(loteOpuesto.timer);
        pendingBatches.delete(keyOpuesta);
    }

    return cancelado;
}

async function procesarLoteGrupo(batchKey) {
    const lote = pendingBatches.get(batchKey);
    if (!lote) return;

    clearTimeout(lote.timer);
    pendingBatches.delete(batchKey);

    const { sock, groupId, action, items, isActiveSocket } = lote;
    if (!isActiveSocket() || items.size === 0) return;

    const config = getGroupConfig(groupId);
    if (action === 'add' && !config.welcome) return;
    if (action === 'remove' && !config.goodbye) return;

    const { subject, desc } = await obtenerInfoGrupo(sock, groupId);

    if (action === 'add') {
        const jids = [...items.keys()];
        const { texto: mencionesTexto, mentions } = formatearMencionesLote(jids);
        const plantilla =
            config.welcomeText ||
            (jids.length > 1 ? DEFAULT_WELCOME_TEXT_PLURAL : DEFAULT_WELCOME_TEXT);

        const texto = aplicarPlantilla(plantilla, { mencionesTexto, subject, desc });

        if (jids.length === 1) {
            const unicoItem = items.get(jids[0]);
            const fotoUrl = await obtenerFotoBienvenida(
                sock,
                groupId,
                jids[0],
                unicoItem?.identidades
            );

            if (fotoUrl) {
                try {
                    await sock.sendMessage(groupId, {
                        image: { url: fotoUrl },
                        caption: texto,
                        mentions
                    });
                    return;
                } catch (err) {
                    console.warn('[EventosGrupo] No se pudo enviar bienvenida con foto, usando texto:', err?.message || err);
                }
            }
        }

        await sock.sendMessage(groupId, { text: texto, mentions });
        return;
    }

    if (action === 'remove') {
        const registros = [...items.values()];
        const expulsados = registros.filter((r) => r.tipo === 'kick');
        const salieron = registros.filter((r) => r.tipo === 'goodbye');

        if (expulsados.length > 0) {
            const jids = expulsados.map((r) => r.jid);
            const { texto: mencionesTexto, mentions: userMentions } = formatearMencionesLote(jids);

            const adminsUnicos = [...new Set(expulsados.map((r) => r.adminNorm).filter(Boolean))];
            const adminPrincipal = adminsUnicos.length === 1 ? adminsUnicos[0] : null;
            const adminTexto = adminPrincipal ? `@${adminPrincipal.split('@')[0]}` : '';

            const plantilla =
                config.kickText ||
                (jids.length > 1 ? DEFAULT_KICK_TEXT_PLURAL : DEFAULT_KICK_TEXT);

            const texto = aplicarPlantilla(plantilla, {
                mencionesTexto,
                subject,
                desc,
                adminTexto
            });

            const mentions =
                adminPrincipal &&
                !userMentions.includes(adminPrincipal) &&
                /\{admin\}/i.test(plantilla)
                    ? [...userMentions, adminPrincipal]
                    : userMentions;

            await sock.sendMessage(groupId, { text: texto, mentions });
        }

        if (salieron.length > 0) {
            const jids = salieron.map((r) => r.jid);
            const { texto: mencionesTexto, mentions } = formatearMencionesLote(jids);
            const plantilla =
                config.goodbyeText ||
                (jids.length > 1 ? DEFAULT_GOODBYE_TEXT_PLURAL : DEFAULT_GOODBYE_TEXT);

            const texto = aplicarPlantilla(plantilla, { mencionesTexto, subject, desc });
            await sock.sendMessage(groupId, { text: texto, mentions });
        }
    }
}

function encolarEventoLote({ sock, groupId, action, registros, isActiveSocket }) {
    const batchKey = `${groupId}:${action}`;
    const ahora = Date.now();
    let lote = pendingBatches.get(batchKey);

    if (!lote) {
        lote = {
            sock,
            groupId,
            action,
            createdAt: ahora,
            timer: null,
            items: new Map(),
            isActiveSocket
        };
        pendingBatches.set(batchKey, lote);
    } else {
        lote.sock = sock;
        lote.isActiveSocket = isActiveSocket;
    }

    for (const reg of registros) {
        lote.items.set(reg.jid, reg);
    }

    if (lote.timer) {
        clearTimeout(lote.timer);
    }

    const transcurrido = ahora - lote.createdAt;
    const restanteMax = Math.max(250, BATCH_MAX_WAIT_MS - transcurrido);
    const delay = Math.min(BATCH_DEBOUNCE_MS, restanteMax);

    lote.timer = setTimeout(() => {
        procesarLoteGrupo(batchKey).catch((err) => {
            console.error('[EventosGrupo] Error enviando lote:', err?.message || err);
        });
    }, delay);
}

export function registrarEventosGrupo(sock, opciones = {}) {
    const { isActiveSocket = () => true } = opciones;

    sock.ev.on('group-participants.update', async (evento) => {
        try {
            if (!isActiveSocket()) return;

            const { id: groupId, participants, author, action } = evento || {};
            if (!groupId || !Array.isArray(participants) || participants.length === 0) return;
            if (action === 'promote' || action === 'demote') {
                metadataCache.delete(groupId);
                invalidarCacheGrupo(groupId);
                return;
            }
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
                    const candidatos = extraerCandidatosJid(p);
                    const jidPrincipal =
                        candidatos.find((j) => j.endsWith('@s.whatsapp.net')) || candidatos[0];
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
                metadataCache.delete(groupId);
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

            if (action === 'add') {
                const infoGrupo = await obtenerInfoGrupo(sock, groupId);
                const registros = [];

                for (const u of usuariosNormales) {
                    const identidades = await expandirIdentidades(
                        sock,
                        extraerCandidatosJid(u.raw),
                        infoGrupo.participantMap
                    );
                    cancelarPendientesOpuestos(groupId, 'remove', identidades);
                    registros.push({ jid: u.jid, identidades });
                }

                if (config.welcome && registros.length > 0) {
                    encolarEventoLote({
                        sock,
                        groupId,
                        action: 'add',
                        registros,
                        isActiveSocket
                    });
                }
            } else if (action === 'remove') {
                const infoGrupo = await obtenerInfoGrupo(sock, groupId);
                const registros = [];

                for (const u of usuariosNormales) {
                    const identidades = await expandirIdentidades(
                        sock,
                        extraerCandidatosJid(u.raw),
                        infoGrupo.participantMap
                    );

                    // Si acababa de entrar en los últimos 4.5s y aún no se había enviado bienvenida, no saludar ni despedir
                    const canceloBienvenidaPendiente = cancelarPendientesOpuestos(
                        groupId,
                        'add',
                        identidades
                    );
                    if (canceloBienvenidaPendiente) continue;

                    const expulsado = await fueExpulsado(u.raw, authorNorm, sock, infoGrupo);
                    registros.push({
                        jid: u.jid,
                        identidades,
                        tipo: expulsado ? 'kick' : 'goodbye',
                        adminNorm: expulsado ? authorNorm : null
                    });
                }

                if (config.goodbye && registros.length > 0) {
                    encolarEventoLote({
                        sock,
                        groupId,
                        action: 'remove',
                        registros,
                        isActiveSocket
                    });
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

    const esWelcome = tipo !== 'goodbye' && tipo !== 'kick';
    if (esWelcome) {
        const fotoUrl = await obtenerFotoBienvenida(sock, groupId, objetivo);
        if (fotoUrl) {
            try {
                await sock.sendMessage(groupId, {
                    image: { url: fotoUrl },
                    caption: texto,
                    mentions
                });
                return;
            } catch (err) {
                console.warn('[EventosGrupo] No se pudo enviar prueba de bienvenida con foto, usando texto:', err?.message || err);
            }
        }
    }

    await sock.sendMessage(groupId, { text: texto, mentions });
}