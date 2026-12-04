import { SETTINGS } from '#config/settings.js';
import { jidNormalizedUser,areJidsSameUser} from '@whiskeysockets/baileys';
export const cacheGroup = new Map()
/*export function isOwner(msg) {
    if (msg.key.fromMe) return true;
    const autor = msg.key.participant || msg.key.remoteJid;
    return SETTINGS.adminJids.includes(autor);
}*/
const CACHE_GROUP = 3 * 60 * 1000

export function isAllowedChat(msg, chatId) {
    const isGroup = chatId.endsWith(SETTINGS.groupSuffix);

    if (isGroup) {
        return SETTINGS.gruposPermitidos.includes(chatId);
    }

    if (msg.key.fromMe) return true;
    return Boolean(SETTINGS.permitirChatsPrivados);
}

export async function isNeekoAdmin(sock, chatId) {
    
    const neekoJid = sock.neekoJid
    const neekoLid = sock.neekoLid

    let thisGroup = cacheGroup.get(chatId)

    if (!thisGroup || thisGroup.expiresAt < Date.now()) {
        const ok = await updateAdmins(sock, chatId)
        if (!ok) return false

        thisGroup = cacheGroup.get(chatId)
        if (!thisGroup) {
            return false
        }
    }

    if (thisGroup.admins.has(neekoJid) || thisGroup.admins.has(neekoLid)) return true // soy admin
    
    return false
}

export async function isAdmin(sock, chatId, rawUserId) {
    if (!rawUserId) return false
    
    let thisGroup = cacheGroup.get(chatId)
    const userId = jidNormalizedUser(rawUserId)

    if (!thisGroup || thisGroup.expiresAt < Date.now()) {
        const ok = await updateAdmins(sock, chatId)
        if (!ok) return false
        thisGroup = cacheGroup.get(chatId)
        if (!thisGroup) {
            return false
        }
    }

    if (thisGroup.superadmin === userId) {
        return true
    }

    if (thisGroup.admins.has(userId)) {
        return true
    }

    return false
}

export async function updateAdmins(sock, chatId) {
    try {
        const groupData = await sock.groupMetadata(chatId)
        const participants = groupData?.participants

        if (!Array.isArray(participants)) {
            return false;
        }

        const admins = new Set()
        let superadmin = null

        for (const p of participants) {
            if (p.admin === "admin" || p.admin === "superadmin")  {
                admins.add(jidNormalizedUser((p.id)))
            
                if (p.admin === "superadmin") {
                    superadmin = jidNormalizedUser(p.id)
                }
            }
        }

        cacheGroup.set(chatId, {
            expiresAt: Date.now() + CACHE_GROUP,
            admins: admins,
            superadmin: superadmin
        })
        return true;
    } catch (error) {
        console.error(`Error actualizando admins en ${chatId}:`, error);
        return false;
    }
}