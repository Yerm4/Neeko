import {
    prepareWAMessageMedia,
    generateWAMessageFromContent,
    proto
} from '@whiskeysockets/baileys';
import pino from 'pino';
import {
    guardarReferenciaAudioSticker,
    obtenerReferenciaAudioSticker
} from '#core/database.js';

const REGISTRATION_TTL_MS = 10 * 60 * 1000;
const MAX_REGISTRATIONS = 200;

const INCOMING_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_INCOMING_CACHE = 500;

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

function normalizarBytes(raw) {
    if (!raw) return null;
    if (Buffer.isBuffer(raw)) return raw.length > 0 ? raw : null;
    if (raw instanceof Uint8Array || Array.isArray(raw)) {
        return raw.length > 0 ? Buffer.from(raw) : null;
    }
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!trimmed) return null;
        if (/^[0-9a-f]{64}$/i.test(trimmed)) return Buffer.from(trimmed, 'hex');
        const buf = Buffer.from(trimmed, 'base64');
        return buf.length > 0 ? buf : null;
    }
    if (typeof raw === 'object') {
        const keys = Object.keys(raw)
            .filter((k) => /^\d+$/.test(k))
            .sort((a, b) => Number(a) - Number(b));
        if (keys.length > 0) {
            return Buffer.from(keys.map((k) => Number(raw[k])));
        }
    }
    return null;
}

function normalizarSha256Hex(rawSha) {
    const buf = normalizarBytes(rawSha);
    return buf ? buf.toString('hex') : null;
}

function normalizarCamposBinariosAudio(audioMsg) {
    if (!audioMsg || typeof audioMsg !== 'object') return audioMsg;
    for (const campo of ['mediaKey', 'fileSha256', 'fileEncSha256']) {
        if (audioMsg[campo]) {
            const buf = normalizarBytes(audioMsg[campo]);
            if (buf) audioMsg[campo] = buf;
        }
    }
    return audioMsg;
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
    const audioMessage = normalizarCamposBinariosAudio(stickerMsg?.audioMessage);
    if (!audioMessage) return;

    pruneIncomingCache();
    const expires = Date.now() + INCOMING_TTL_MS;
    const shaHex = normalizarSha256Hex(stickerMsg?.fileSha256);
    const dbKeys = [];

    if (msgId) {
        incomingByMsgId.set(msgId, { audioMessage, expires });
        dbKeys.push(`id:${msgId}`);
    }
    if (shaHex) {
        incomingBySha256.set(shaHex, { audioMessage, expires });
        dbKeys.push(`sha:${shaHex}`);
    }

    if (dbKeys.length > 0) {
        guardarReferenciaAudioSticker(dbKeys, audioMessage);
    }
}

export function obtenerAudioDeSoundStickerEntrante(stanzaId, stickerMsg) {
    const now = Date.now();

    if (stickerMsg?.audioMessage) {
        return normalizarCamposBinariosAudio(stickerMsg.audioMessage);
    }

    if (stanzaId) {
        const byId = incomingByMsgId.get(stanzaId);
        if (byId && byId.expires > now) {
            return normalizarCamposBinariosAudio(byId.audioMessage);
        }
    }

    const shaHex = normalizarSha256Hex(stickerMsg?.fileSha256);
    if (shaHex) {
        const bySha = incomingBySha256.get(shaHex);
        if (bySha && bySha.expires > now) {
            return normalizarCamposBinariosAudio(bySha.audioMessage);
        }
    }

    const dbKeys = [];
    if (stanzaId) dbKeys.push(`id:${stanzaId}`);
    if (shaHex) dbKeys.push(`sha:${shaHex}`);

    if (dbKeys.length > 0) {
        const desdeDb = obtenerReferenciaAudioSticker(dbKeys);
        if (desdeDb) {
            return normalizarCamposBinariosAudio(desdeDb);
        }
    }

    return null;
}

function lookupAudio(message) {
    const hex = normalizarSha256Hex(message?.stickerMessage?.fileSha256);
    if (!hex) return null;
    const entry = registry.get(hex);
    if (!entry) return null;
    if (entry.expires <= Date.now()) {
        registry.delete(hex);
        return null;
    }
    return entry.audio;
}

function extraerStickerConAudioDeMessage(msg) {
    if (!msg || typeof msg !== 'object') return null;

    const candidatos = [
        msg.stickerMessage,
        msg.lottieStickerMessage?.message?.stickerMessage,
        msg.associatedChildMessage?.message?.stickerMessage,
        msg.groupStatusMessageV2?.message?.stickerMessage,
        msg.ephemeralMessage?.message?.stickerMessage,
        msg.viewOnceMessage?.message?.stickerMessage,
        msg.viewOnceMessageV2?.message?.stickerMessage
    ];

    for (const c of candidatos) {
        if (c?.audioMessage) return c;
    }
    return null;
}

export function installSoundStickerProtoPatch() {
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

    if (proto.Message?.StickerMessage?.decode && proto.Message?.AudioMessage?.decode) {
        const originalStickerDecode = proto.Message.StickerMessage.decode;
        proto.Message.StickerMessage.decode = function decodeStickerWithAudio(reader, length) {
            const startPos = reader.pos;
            const endPos = length === undefined ? reader.len : reader.pos + length;
            const sticker = originalStickerDecode.call(this, reader, length);

            if (!sticker.audioMessage && endPos <= reader.len) {
                const savedPos = reader.pos;
                reader.pos = startPos;
                try {
                    while (reader.pos < endPos) {
                        const tag = reader.uint32();
                        const fieldNo = tag >>> 3;
                        const wireType = tag & 7;
                        if (fieldNo === 26 && wireType === 2) {
                            const audioLen = reader.uint32();
                            sticker.audioMessage = proto.Message.AudioMessage.decode(reader, audioLen);
                        } else {
                            reader.skipType(wireType);
                        }
                    }
                } catch {
                    // Ignorar campos desconocidos no compatibles
                } finally {
                    reader.pos = savedPos;
                }
            }

            return sticker;
        };
    }

    if (proto.Message?.decode) {
        const originalMessageDecode = proto.Message.decode;
        proto.Message.decode = function decodeMessageWithSoundSticker(reader, length) {
            const startPos = reader.pos;
            const endPos = length === undefined ? reader.len : reader.pos + length;
            const msg = originalMessageDecode.call(this, reader, length);

            if (!msg.stickerMessage && endPos <= reader.len) {
                const savedPos = reader.pos;
                reader.pos = startPos;
                try {
                    while (reader.pos < endPos) {
                        const tag = reader.uint32();
                        const fieldNo = tag >>> 3;
                        const wireType = tag & 7;
                        if (fieldNo === 134 && wireType === 2) {
                            const wrapperEnd = reader.uint32() + reader.pos;
                            while (reader.pos < wrapperEnd) {
                                const innerTag = reader.uint32();
                                const innerField = innerTag >>> 3;
                                const innerWire = innerTag & 7;
                                if (innerField === 1 && innerWire === 2) {
                                    const innerLen = reader.uint32();
                                    const innerMsg = originalMessageDecode.call(this, reader, innerLen);
                                    if (innerMsg?.stickerMessage) {
                                        msg.stickerMessage = innerMsg.stickerMessage;
                                    }
                                } else {
                                    reader.skipType(innerWire);
                                }
                            }
                        } else {
                            reader.skipType(wireType);
                        }
                    }
                } catch {
                    // Ignorar errores en wrappers desconocidos
                } finally {
                    reader.pos = savedPos;
                }
            }

            return msg;
        };
    }

    if (proto.WebMessageInfo?.decode) {
        const originalWebMessageDecode = proto.WebMessageInfo.decode;
        proto.WebMessageInfo.decode = function decodeWebMessageWithSoundSticker(reader, length) {
            const info = originalWebMessageDecode.call(this, reader, length);
            try {
                const sticker = extraerStickerConAudioDeMessage(info?.message);
                if (sticker?.audioMessage && info?.key?.id) {
                    registrarSoundStickerEntrante(info.key.id, sticker);
                }
            } catch {
                // Nunca interrumpir la decodificación de mensajes
            }
            return info;
        };
    }

    patchedProtos.add(proto);
}

export const installEncodePatch = installSoundStickerProtoPatch;

installSoundStickerProtoPatch();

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

    installSoundStickerProtoPatch();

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

    const shaHex = normalizarSha256Hex(stickerMedia.stickerMessage.fileSha256);
    if (shaHex) {
        pruneRegistry();
        registry.set(shaHex, {
            audio: audioMedia.audioMessage,
            expires: Date.now() + REGISTRATION_TTL_MS
        });
    }

    registrarSoundStickerEntrante(full.key.id, {
        ...stickerMedia.stickerMessage,
        audioMessage: audioMedia.audioMessage
    });

    await sock.relayMessage(jid, full.message, { messageId: full.key.id });
    return full;
}