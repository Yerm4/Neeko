import { jidNormalizedUser } from '@whiskeysockets/baileys';

const INVISIBLE_CHARS_REGEX = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

const pnToLidCache = new Map();
const lidToPnCache = new Map();
const MAX_JID_MAP_ENTRIES = 4000;

export function isPnUser(jid) {
    return typeof jid === 'string' && jid.endsWith('@s.whatsapp.net');
}

export function isLidUser(jid) {
    return typeof jid === 'string' && jid.endsWith('@lid');
}

export function isUserJid(jid) {
    return isPnUser(jid) || isLidUser(jid);
}

export function registrarMapeoLidPn(jidA, jidB) {
    if (!jidA || !jidB) return;
    const normA = jidNormalizedUser(jidA);
    const normB = jidNormalizedUser(jidB);

    let pn = null;
    let lid = null;

    if (isPnUser(normA) && isLidUser(normB)) {
        pn = normA;
        lid = normB;
    } else if (isLidUser(normA) && isPnUser(normB)) {
        lid = normA;
        pn = normB;
    }

    if (!pn || !lid) return;

    if (pnToLidCache.size >= MAX_JID_MAP_ENTRIES && !pnToLidCache.has(pn)) {
        pnToLidCache.delete(pnToLidCache.keys().next().value);
    }
    if (lidToPnCache.size >= MAX_JID_MAP_ENTRIES && !lidToPnCache.has(lid)) {
        lidToPnCache.delete(lidToPnCache.keys().next().value);
    }

    pnToLidCache.set(pn, lid);
    lidToPnCache.set(lid, pn);
}

export async function obtenerVariantesUsuario(sock, jid, altJid = null) {
    const jids = new Set();
    let pn = null;
    let lid = null;

    for (const raw of [jid, altJid]) {
        if (!raw || typeof raw !== 'string') continue;
        const norm = jidNormalizedUser(raw);
        jids.add(norm);
        if (isPnUser(norm)) pn = norm;
        if (isLidUser(norm)) lid = norm;
    }

    if (pn && lid) {
        registrarMapeoLidPn(lid, pn);
    }

    if (pn && !lid) {
        lid = pnToLidCache.get(pn) || null;
        if (!lid && sock?.signalRepository?.lidMapping?.getLIDForPN) {
            try {
                const resolved = await sock.signalRepository.lidMapping.getLIDForPN(pn);
                if (resolved) {
                    lid = jidNormalizedUser(resolved);
                    registrarMapeoLidPn(lid, pn);
                }
            } catch {
                // Ignorar si aún no existe mapeo
            }
        }
        if (lid) jids.add(lid);
    }

    if (lid && !pn) {
        pn = lidToPnCache.get(lid) || null;
        if (!pn && sock?.signalRepository?.lidMapping?.getPNForLID) {
            try {
                const resolved = await sock.signalRepository.lidMapping.getPNForLID(lid);
                if (resolved) {
                    pn = jidNormalizedUser(resolved);
                    registrarMapeoLidPn(lid, pn);
                }
            } catch {
                // Ignorar si aún no existe mapeo
            }
        }
        if (pn) jids.add(pn);
    }

    return { jids, pn, lid };
}

export function extraerContenidoMensaje(message) {
    let actual = message;
    for (let i = 0; i < 4 && actual; i++) {
        if (actual.ephemeralMessage?.message) {
            actual = actual.ephemeralMessage.message;
        } else if (actual.viewOnceMessage?.message) {
            actual = actual.viewOnceMessage.message;
        } else if (actual.viewOnceMessageV2?.message) {
            actual = actual.viewOnceMessageV2.message;
        } else if (actual.viewOnceMessageV2Extension?.message) {
            actual = actual.viewOnceMessageV2Extension.message;
        } else if (actual.deviceSentMessage?.message) {
            actual = actual.deviceSentMessage.message;
        } else if (actual.editedMessage?.message?.protocolMessage?.editedMessage) {
            actual = actual.editedMessage.message.protocolMessage.editedMessage;
        } else {
            break;
        }
    }
    return actual || {};
}

export function getContextInfo(msg) {
    const m = extraerContenidoMensaje(msg?.message);
    return (
        m.extendedTextMessage?.contextInfo ||
        m.imageMessage?.contextInfo ||
        m.videoMessage?.contextInfo ||
        m.audioMessage?.contextInfo ||
        m.documentMessage?.contextInfo ||
        m.stickerMessage?.contextInfo ||
        m.lottieStickerMessage?.message?.stickerMessage?.contextInfo ||
        null
    );
}

export function extractQuotedText(msg) {
    const contextInfo = getContextInfo(msg);
    const quotedMessage = contextInfo?.quotedMessage;

    if (!quotedMessage || typeof quotedMessage !== 'object') return '';

    const candidates = [
        quotedMessage.conversation,
        quotedMessage.extendedTextMessage?.text,
        quotedMessage.imageMessage?.caption,
        quotedMessage.videoMessage?.caption,
        quotedMessage.documentMessage?.caption,
        quotedMessage.documentWithCaptionMessage?.message?.documentMessage?.caption,
        quotedMessage.viewOnceMessage?.message?.imageMessage?.caption,
        quotedMessage.viewOnceMessage?.message?.videoMessage?.caption,
        quotedMessage.viewOnceMessageV2?.message?.imageMessage?.caption,
        quotedMessage.viewOnceMessageV2?.message?.videoMessage?.caption,
    ];

    for (const item of candidates) {
        if (typeof item === 'string' && item.trim().length > 0) {
            return item.trim();
        }
    }

    return '';
}

export function normalizarDestino(raw) {
    if (!raw || typeof raw !== 'string') return null;

    const limpio = raw.replace(INVISIBLE_CHARS_REGEX, '').trim();
    if (!limpio) return null;

    if (limpio.includes('@') && !limpio.startsWith('@')) {
        const jid = jidNormalizedUser(limpio.replace(/\s+/g, ''));
        return isUserJid(jid) ? jid : null;
    }

    let digitos = limpio.replace(/\D/g, '');
    if (!digitos) return null;

    if (digitos.startsWith('00') && digitos.length > 9) {
        digitos = digitos.slice(2);
    }

    if (digitos.length === 11 && digitos.startsWith('0')) {
        digitos = `58${digitos.slice(1)}`;
    }

    if (digitos.length < 7 || digitos.length > 15) {
        return null;
    }

    return `${digitos}@s.whatsapp.net`;
}

export function extraerDestinosTexto(rawArgs, ignoredMentionUsers = new Set()) {
    if (!rawArgs || typeof rawArgs !== 'string') return [];

    const limpio = rawArgs.replace(INVISIBLE_CHARS_REGEX, '').trim();
    if (!limpio) return [];

    const segmentos = limpio
        .split(/[,;\n]+/)
        .map((s) => s.trim())
        .filter(Boolean);

    const resultados = [];

    for (const segmento of segmentos) {
        const tokens = segmento
            .split(/\s+/)
            .filter((token) => {
                if (!token.startsWith('@')) return true;
                const userPart = token.slice(1).replace(/\D/g, '');
                return userPart && !ignoredMentionUsers.has(userPart);
            });

        if (!tokens.length) continue;

        if (tokens.length > 1) {
            const todosCompletos = tokens.every((t) => {
                if (t.includes('@') && !t.startsWith('@')) return Boolean(normalizarDestino(t));
                const d = t.replace(/\D/g, '');
                return d.length >= 10 && d.length <= 15;
            });

            if (todosCompletos) {
                for (const token of tokens) {
                    const jid = normalizarDestino(token);
                    if (jid) resultados.push(jid);
                }
                continue;
            }
        }

        const jidUnico = normalizarDestino(tokens.join(''));
        if (jidUnico) resultados.push(jidUnico);
    }

    return [...new Set(resultados)];
}