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

export function normalizarDestino(raw) {
    if (!raw) return null;
    if (raw.includes('@')) return raw.trim();
    const digitos = raw.replace(/\D/g, '');
    return digitos ? `${digitos}@s.whatsapp.net` : null;
}