import { jidNormalizedUser } from '@whiskeysockets/baileys';
import { safelyResponse } from '#core/response.js';
import {
    getContextInfo,
    extraerDestinosTexto,
    registrarMapeoLidPn
} from '#core/helpers.js';
import { obtenerInfoGrupo } from '#core/groupEvents.js';

const MAX_BAN_TARGETS = 5;
const LID_CACHE_TTL_MS = 10 * 60 * 1000;
const lidLookupCache = new Map();

function getCachedLids(jid) {
    const entry = lidLookupCache.get(jid);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
        lidLookupCache.delete(jid);
        return null;
    }
    return entry.ids;
}

function setCachedLids(jid, ids) {
    if (lidLookupCache.size >= 500 && !lidLookupCache.has(jid)) {
        lidLookupCache.delete(lidLookupCache.keys().next().value);
    }
    lidLookupCache.set(jid, {
        ids,
        expiresAt: Date.now() + LID_CACHE_TTL_MS
    });
}

export const banCmd = {
    name: 'ban',
    triggers: ['!ban', '!kick'],
    cooldown: 5 * 1000,
    onlyAuthorized: true,
    onlyBotAdmin: true,
    onlyGroup: true,

    async execute(ctx) {
        const { sock, msg, chatId, rawText } = ctx;
        const ctxInfo = getContextInfo(msg);

        const mencionados = (ctxInfo?.mentionedJid || []).map(jidNormalizedUser).filter(Boolean);
        const mentionedUsers = new Set(mencionados.map((jid) => jid.split('@')[0]));

        const citado = ctxInfo?.participant ? [jidNormalizedUser(ctxInfo.participant)] : [];
        const argsTexto = rawText.trim().split(/\s+/).slice(1).join(' ');
        const porNumero = extraerDestinosTexto(argsTexto, mentionedUsers);

        const candidatos = [...new Set([...mencionados, ...citado, ...porNumero])];

        if (!candidatos.length) {
            await safelyResponse(
                sock,
                msg,
                'Menciona a alguien, responde a su mensaje o escribe su número.',
                true
            );
            return;
        }

        if (candidatos.length > MAX_BAN_TARGETS) {
            await safelyResponse(
                sock,
                msg,
                `Solo puedes expulsar un máximo de *${MAX_BAN_TARGETS}* usuarios a la vez.`,
                true
            );
            return;
        }

        try {
            const infoGrupo = await obtenerInfoGrupo(sock, chatId);
            const participantes = infoGrupo?.participants || [];

            const mapaParticipantes = new Map();
            for (const p of participantes) {
                if (!p?.id) continue;
                if (p.lid && p.phoneNumber) registrarMapeoLidPn(p.lid, p.phoneNumber);
                else if (p.id && p.phoneNumber) registrarMapeoLidPn(p.id, p.phoneNumber);
                else if (p.id && p.lid) registrarMapeoLidPn(p.lid, p.id);

                for (const variante of [p.id, p.lid, p.phoneNumber]) {
                    if (variante) {
                        mapaParticipantes.set(jidNormalizedUser(variante), p);
                    }
                }
            }

            // Resolver vía onWhatsApp + lidMapping (en Baileys 7.2.0 onWhatsApp ya no devuelve .lid)
            const sinResolver = candidatos.filter(
                (jid) => jid.endsWith('@s.whatsapp.net') && !mapaParticipantes.has(jid)
            );

            if (sinResolver.length > 0) {
                const porConsultar = [];
                for (const jid of sinResolver.slice(0, MAX_BAN_TARGETS)) {
                    const cached = getCachedLids(jid);
                    if (cached) {
                        for (const altId of cached) {
                            const participante = mapaParticipantes.get(altId);
                            if (participante) {
                                mapaParticipantes.set(jid, participante);
                                break;
                            }
                        }
                    } else {
                        porConsultar.push(jid);
                    }
                }

                if (porConsultar.length > 0) {
                    const registros = await sock.onWhatsApp(...porConsultar).catch(() => []);
                    const resueltosEnLote = new Set();

                    for (const reg of registros || []) {
                        if (!reg?.exists || !reg?.jid) continue;
                        const pnNorm = jidNormalizedUser(reg.jid);
                        const lidDirecto = await sock.signalRepository?.lidMapping
                            ?.getLIDForPN?.(pnNorm)
                            .catch(() => null);

                        const variantesReg = [pnNorm, lidDirecto]
                            .filter(Boolean)
                            .map(jidNormalizedUser);

                        if (lidDirecto) {
                            registrarMapeoLidPn(lidDirecto, pnNorm);
                        }

                        for (const jidConsulta of porConsultar) {
                            const userConsulta = jidConsulta.split('@')[0];
                            if (variantesReg.some((v) => v.split('@')[0] === userConsulta)) {
                                resueltosEnLote.add(jidConsulta);
                                setCachedLids(jidConsulta, variantesReg);
                                for (const altId of variantesReg) {
                                    const participante = mapaParticipantes.get(altId);
                                    if (participante) {
                                        mapaParticipantes.set(jidConsulta, participante);
                                        break;
                                    }
                                }
                            }
                        }
                    }

                    // Cachear también negativos para no repetir consultas onWhatsApp sobre números inválidos
                    for (const jidConsulta of porConsultar) {
                        if (!resueltosEnLote.has(jidConsulta)) {
                            setCachedLids(jidConsulta, []);
                        }
                    }
                }
            }

            const selfIds = new Set(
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

            const expulsables = new Set();
            let intentoAutoban = false;
            let intentoAdmin = false;

            for (const candidato of candidatos) {
                const participante = mapaParticipantes.get(candidato);
                if (!participante?.id) continue;

                const pId = jidNormalizedUser(participante.id);
                const pLid = participante.lid ? jidNormalizedUser(participante.lid) : null;

                if (selfIds.has(pId) || (pLid && selfIds.has(pLid))) {
                    intentoAutoban = true;
                    continue;
                }

                if (participante.admin === 'admin' || participante.admin === 'superadmin') {
                    intentoAdmin = true;
                    continue;
                }

                expulsables.add(participante.id);
            }

            const objetivos = [...expulsables];

            if (!objetivos.length) {
                if (intentoAdmin) {
                    await safelyResponse(sock, msg, 'Neeko no puede expulsar a otro administrador.', true);
                } else if (intentoAutoban) {
                    await safelyResponse(sock, msg, 'Neeko no se va a expulsar a sí misma.', true);
                } else {
                    await safelyResponse(sock, msg, 'No encontré a esa persona dentro del grupo.', true);
                }
                return;
            }

            await sock.groupParticipantsUpdate(chatId, objetivos, 'remove');

            if (intentoAdmin) {
                await safelyResponse(
                    sock,
                    msg,
                    'Expulsé a los miembros válidos, pero omití a los administradores.',
                    true
                );
            }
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