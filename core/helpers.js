import { jidNormalizedUser } from '@whiskeysockets/baileys';

const INVISIBLE_CHARS_REGEX = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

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

/**
 * Normaliza un número de teléfono (con espacios, guiones, +, 04xx... o @numero)
 * o un JID completo (@s.whatsapp.net / @lid) a un JID válido de WhatsApp.
 */
export function normalizarDestino(raw) {
    if (!raw || typeof raw !== 'string') return null;

    const limpio = raw.replace(INVISIBLE_CHARS_REGEX, '').trim();
    if (!limpio) return null;

    // JID completo (el '@' está después del identificador, no al inicio como en @58412...)
    if (limpio.includes('@') && !limpio.startsWith('@')) {
        const jid = jidNormalizedUser(limpio.replace(/\s+/g, ''));
        return jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid') ? jid : null;
    }

    let digitos = limpio.replace(/\D/g, '');
    if (!digitos) return null;

    // Prefijo internacional 00 (ej. 00584121234567 -> 584121234567)
    if (digitos.startsWith('00') && digitos.length > 9) {
        digitos = digitos.slice(2);
    }

    // Formato local venezolano (ej. 04121234567 -> 584121234567)
    if (digitos.length === 11 && digitos.startsWith('0')) {
        digitos = `58${digitos.slice(1)}`;
    }

    if (digitos.length < 7 || digitos.length > 15) {
        return null;
    }

    return `${digitos}@s.whatsapp.net`;
}

/**
 * Extrae uno o varios JIDs desde texto libre, soportando números con espacios/guiones
 * y múltiples números separados por comas, saltos de línea o espacios si ya están completos.
 */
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

        // Si cada token separado por espacio ya es un número/JID completo (10-15 dígitos), tratarlos por separado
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

        // Caso contrario, unir los fragmentos como un solo teléfono escrito con espacios/guiones
        const jidUnico = normalizarDestino(tokens.join(''));
        if (jidUnico) resultados.push(jidUnico);
    }

    return [...new Set(resultados)];
}