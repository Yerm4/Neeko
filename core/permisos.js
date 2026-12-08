import { jidNormalizedUser } from '@whiskeysockets/baileys';
import { SETTINGS } from '#config/settings.js';
import {
    registrarMapeoLidPn,
    obtenerVariantesUsuario
} from '#core/helpers.js';

export const cacheGroup = new Map();
const CACHE_GROUP = 3 * 60 * 1000;

export function isAllowedChat(msg, chatId) {
    if (msg?.key?.participant && msg?.key?.participantAlt) {
        registrarMapeoLidPn(msg.key.participant, msg.key.participantAlt);
    }
    if (msg?.key?.remoteJid && msg?.key?.remoteJidAlt) {
        registrarMapeoLidPn(msg.key.remoteJid, msg.key.remoteJidAlt);
    }

    const isGroup = chatId.endsWith(SETTINGS.groupSuffix);

    if (isGroup) {
        return SETTINGS.gruposPermitidos.includes(chatId);
    }

    if (msg.key?.fromMe) return true;
    return Boolean(SETTINGS.permitirChatsPrivados);
}

export async function isNeekoAdmin(sock, chatId) {
    let thisGroup = cacheGroup.get(chatId);

    if (!thisGroup || thisGroup.expiresAt < Date.now()) {
        const ok = await updateAdmins(sock, chatId);
        if (!ok) return false;

        thisGroup = cacheGroup.get(chatId);
        if (!thisGroup) return false;
    }

    const candidatos = new Set(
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

    for (const jid of candidatos) {
        if (thisGroup.admins.has(jid)) return true;
        const { jids } = await obtenerVariantesUsuario(sock, jid);
        for (const v of jids) {
            if (thisGroup.admins.has(v)) return true;
        }
    }

    return false;
}

export async function isAdmin(sock, chatId, rawUserId, rawAltId = null, preResolvedIdentities = null) {
    if (!rawUserId && !rawAltId) return false;

    const identidades = preResolvedIdentities || await obtenerVariantesUsuario(sock, rawUserId, rawAltId);
    const variantesUsuario = identidades?.jids?.size
        ? identidades.jids
        : new Set([rawUserId, rawAltId].filter(Boolean).map(jidNormalizedUser));

    // Verificar si coincide con los dueños/admins globales configurados en SETTINGS.adminJids (PN o LID)
    for (const ownerRaw of SETTINGS.adminJids || []) {
        if (!ownerRaw) continue;
        const ownerNorm = jidNormalizedUser(ownerRaw);
        if (variantesUsuario.has(ownerNorm)) return true;

        const ownerVariantes = await obtenerVariantesUsuario(sock, ownerNorm);
        for (const v of ownerVariantes.jids) {
            if (variantesUsuario.has(v)) return true;
        }
    }

    let thisGroup = cacheGroup.get(chatId);

    if (!thisGroup || thisGroup.expiresAt < Date.now()) {
        const ok = await updateAdmins(sock, chatId);
        if (!ok) return false;
        thisGroup = cacheGroup.get(chatId);
        if (!thisGroup) return false;
    }

    for (const userId of variantesUsuario) {
        if (thisGroup.superadmins.has(userId) || thisGroup.admins.has(userId)) {
            return true;
        }
    }

    return false;
}

export async function updateAdmins(sock, chatId) {
    try {
        const groupData = await sock.groupMetadata(chatId);
        const participants = groupData?.participants;

        if (!Array.isArray(participants)) {
            return false;
        }

        const admins = new Set();
        const superadmins = new Set();

        for (const p of participants) {
            if (!p?.id) continue;

            if (p.lid && p.phoneNumber) {
                registrarMapeoLidPn(p.lid, p.phoneNumber);
            } else if (p.id && p.phoneNumber) {
                registrarMapeoLidPn(p.id, p.phoneNumber);
            } else if (p.id && p.lid) {
                registrarMapeoLidPn(p.lid, p.id);
            }

            if (p.admin === 'admin' || p.admin === 'superadmin') {
                for (const raw of [p.id, p.lid, p.phoneNumber]) {
                    if (!raw) continue;
                    const norm = jidNormalizedUser(raw);
                    admins.add(norm);
                    if (p.admin === 'superadmin') {
                        superadmins.add(norm);
                    }
                }
            }
        }

        cacheGroup.set(chatId, {
            expiresAt: Date.now() + CACHE_GROUP,
            admins,
            superadmins,
            superadmin: [...superadmins][0] || null
        });
        return true;
    } catch (error) {
        console.error(`Error actualizando admins en ${chatId}:`, error);
        return false;
    }
}