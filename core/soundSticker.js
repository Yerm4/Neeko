import {
    prepareWAMessageMedia,
    generateWAMessageFromContent,
    proto
} from '@whiskeysockets/baileys';
import pino from 'pino';

const REGISTRATION_TTL_MS = 10 * 60 * 1000;
const MAX_REGISTRATIONS = 200;

const INCOMING_TTL_MS = 30 * 60 * 1000;
const MAX_INCOMING_CACHE = 300;

const registry = new Map();
const incomingByMsgId = new Map();
const incomingBySha256 = new Map();
const patchedProtos = new WeakSet();

function varint(value) {
    const bytes = [];
    let n = value;
    while (n > 0x7f) {
        bytes.push((n & 0x7f) | 0x80);
        n = Math.floor(n / 128);
    }
    bytes.push(n);
    return Buffer.from(bytes);
}

function field(number, wireType, payload) {
    const tag = varint(number * 8 + wireType);
    return wireType === 2
        ? Buffer.concat([tag, varint(payload.length), payload])
        : Buffer.concat([tag, payload]);
}

function pruneRegistry(now = Date.now()) {
    for (const [key, entry] of registry) {
        if (entry.expires <= now) registry.delete(key);
    }
    while (registry.size > MAX_REGISTRATIONS) {
        registry.delete(registry.keys().next().value);
    }
}

function pruneIncomingCache(now = Date.now()) {
    for (const [key, entry] of incomingByMsgId) {
        if (entry.expires <= now) incomingByMsgId.delete(key);
    }
    while (incomingByMsgId.size > MAX_INCOMING_CACHE) {
        incomingByMsgId.delete(incomingByMsgId.keys().next().value);
    }

    for (const [key, entry] of incomingBySha256) {
        if (entry.expires <= now) incomingBySha256.delete(key);
    }
    while (incomingBySha256.size > MAX_INCOMING_CACHE) {
        incomingBySha256.delete(incomingBySha256.keys().next().value);
    }
}

export function registrarSoundStickerEntrante(msgId, stickerMsg) {
    const audioMessage = stickerMsg?.audioMessage;
    if (!audioMessage) return;

    pruneIncomingCache();
    const expires = Date.now() + INCOMING_TTL_MS;
    const shaHex = stickerMsg?.fileSha256?.length
        ? Buffer.from(stickerMsg.fileSha256).toString('hex')
        : null;

    if (msgId) {
        incomingByMsgId.set(msgId, { audioMessage, expires });
    }
    if (shaHex) {
        incomingBySha256.set(shaHex, { audioMessage, expires });
    }
}

export function obtenerAudioDeSoundStickerEntrante(stanzaId, stickerMsg) {
    const now = Date.now();

    if (stickerMsg?.audioMessage) {
        return stickerMsg.audioMessage;
    }

    if (stanzaId) {
        const byId = incomingByMsgId.get(stanzaId);
        if (byId && byId.expires > now) return byId.audioMessage;
    }

    if (stickerMsg?.fileSha256?.length) {
        const shaHex = Buffer.from(stickerMsg.fileSha256).toString('hex');
        const bySha = incomingBySha256.get(shaHex);
        if (bySha && bySha.expires > now) return bySha.audioMessage;
    }

    return null;
}

function lookupAudio(message) {
    const sha = message?.stickerMessage?.fileSha256;
    if (!sha || !sha.length) return null;
    const hex = Buffer.from(sha).toString('hex');
    const entry = registry.get(hex);
    if (!entry) return null;
    if (entry.expires <= Date.now()) {
        registry.delete(hex);
        return null;
    }
    return entry.audio;
}

export function installEncodePatch() {
    if (patchedProtos.has(proto)) return;

    const originalEncode = proto.Message.encode;
    proto.Message.encode = function encodeWithSoundSticker(message, writer) {
        const audio = lookupAudio(message);
        if (!audio) return originalEncode.call(this, message, writer);

        const stickerBytes = Buffer.from(
            proto.Message.StickerMessage.encode(message.stickerMessage).finish()
        );
        const audioBytes = Buffer.from(
            proto.Message.AudioMessage.encode(audio).finish()
        );

        const soundSticker = Buffer.concat([
            stickerBytes,
            field(24, 0, Buffer.from([0])),
            field(26, 2, audioBytes)
        ]);

        const innerMessage = field(26, 2, soundSticker);
        const futureProof = field(1, 2, innerMessage);

        const rest = originalEncode.call(this, { ...message, stickerMessage: undefined }, writer);
        return rest.uint32(134 * 8 + 2).bytes(futureProof);
    };

    patchedProtos.add(proto);
}

export async function sendSoundSticker(
    sock,
    jid,
    stickerBuffer,
    audioBuffer,
    { quoted, durationSec } = {}
) {
    if (!Buffer.isBuffer(stickerBuffer) || !stickerBuffer.length) {
        throw new Error('El buffer del sticker está vacío.');
    }
    if (!Buffer.isBuffer(audioBuffer) || !audioBuffer.length) {
        throw new Error('El buffer del audio está vacío.');
    }

    installEncodePatch();

    const common = {
        upload: sock.waUploadToServer,
        logger: sock.logger || pino({ level: 'silent' }),
        options: {}
    };

    const stickerMedia = await prepareWAMessageMedia(
        { sticker: stickerBuffer, mimetype: 'image/webp', isAnimated: true, width: 512, height: 512 },
        common
    );

    const audioMedia = await prepareWAMessageMedia(
        { audio: audioBuffer, mimetype: 'audio/ogg; codecs=opus', ptt: false },
        common
    );

    if (!stickerMedia?.stickerMessage?.fileSha256 || !audioMedia?.audioMessage) {
        throw new Error('No se pudo subir el sticker o su pista de audio.');
    }

    if (Number.isFinite(durationSec) && durationSec > 0) {
        const segundosNormalizados = Math.max(1, Math.round(durationSec));
        if (!audioMedia.audioMessage.seconds || audioMedia.audioMessage.seconds <= 0) {
            audioMedia.audioMessage.seconds = segundosNormalizados;
        }
    }

    const full = generateWAMessageFromContent(
        jid,
        proto.Message.create({ stickerMessage: stickerMedia.stickerMessage }),
        { userJid: sock.user?.id, quoted }
    );

    pruneRegistry();
    registry.set(Buffer.from(stickerMedia.stickerMessage.fileSha256).toString('hex'), {
        audio: audioMedia.audioMessage,
        expires: Date.now() + REGISTRATION_TTL_MS
    });

    registrarSoundStickerEntrante(full.key.id, {
        ...stickerMedia.stickerMessage,
        audioMessage: audioMedia.audioMessage
    });

    await sock.relayMessage(jid, full.message, { messageId: full.key.id });
    return full;
}