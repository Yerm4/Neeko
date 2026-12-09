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

function readVarint(buf, offset) {
    let value = 0;
    let shift = 0;
    let pos = offset;
    while (pos < buf.length) {
        const b = buf[pos++];
        value += (b & 0x7f) * (2 ** shift);
        if ((b & 0x80) === 0) {
            return { value, nextPos: pos };
        }
        shift += 7;
        if (shift > 56) return null;
    }
    return null;
}

function scanWireFields(buf) {
    const fields = [];
    if (!(buf instanceof Uint8Array) || buf.length === 0) return fields;

    let pos = 0;
    while (pos < buf.length) {
        const tagRes = readVarint(buf, pos);
        if (!tagRes) break;
        const tag = tagRes.value;
        pos = tagRes.nextPos;

        const fieldNo = Math.floor(tag / 8);
        const wireType = tag % 8;
        if (fieldNo <= 0) break;

        if (wireType === 0) {
            const valRes = readVarint(buf, pos);
            if (!valRes) break;
            fields.push({ fieldNo, wireType, value: valRes.value });
            pos = valRes.nextPos;
        } else if (wireType === 1) {
            if (pos + 8 > buf.length) break;
            fields.push({ fieldNo, wireType, bytes: buf.subarray(pos, pos + 8) });
            pos += 8;
        } else if (wireType === 2) {
            const lenRes = readVarint(buf, pos);
            if (!lenRes) break;
            const len = lenRes.value;
            pos = lenRes.nextPos;
            if (len < 0 || pos + len > buf.length) break;
            fields.push({ fieldNo, wireType, bytes: buf.subarray(pos, pos + len) });
            pos += len;
        } else if (wireType === 5) {
            if (pos + 4 > buf.length) break;
            fields.push({ fieldNo, wireType, bytes: buf.subarray(pos, pos + 4) });
            pos += 4;
        } else {
            break;
        }
    }

    return fields;
}

function toUint8Array(input) {
    if (!input) return null;
    if (input instanceof Uint8Array) return input;
    if (input?.buf instanceof Uint8Array) {
        const start = Number(input.pos) || 0;
        const end = input.len !== undefined ? Number(input.len) : input.buf.length;
        return input.buf.subarray(start, end);
    }
    return null;
}

function extraerAudioBytesDeStickerWire(stickerBytes) {
    const fields = scanWireFields(stickerBytes);
    for (const f of fields) {
        if (f.fieldNo === 26 && f.wireType === 2 && f.bytes?.length > 0) {
            return f.bytes;
        }
    }
    return null;
}

const FUTURE_PROOF_MESSAGE_FIELDS = new Set([37, 40, 55, 59, 75, 89, 96]);

function extraerStickerYAudioDesdeMessageWire(msgBytes, depth = 0) {
    if (depth > 3) return null;
    const fields = scanWireFields(msgBytes);

    for (const f of fields) {
        if (f.wireType !== 2 || !f.bytes?.length) continue;

        // Caso 1: StickerMessage directo en proto.Message (campo 26)
        if (f.fieldNo === 26) {
            const audioBytes = extraerAudioBytesDeStickerWire(f.bytes);
            if (audioBytes) {
                return {
                    source: depth === 0 ? 'direct_field_26' : `nested_${depth}_field_26`,
                    stickerBytes: f.bytes,
                    audioBytes
                };
            }
        }

        // Caso 2: Envoltorio de Sound Sticker en proto.Message (campo 134 -> campo 1 -> campo 26)
        if (f.fieldNo === 134) {
            const outerFields = scanWireFields(f.bytes);
            for (const ofield of outerFields) {
                if (ofield.fieldNo === 1 && ofield.wireType === 2 && ofield.bytes?.length) {
                    const innerFields = scanWireFields(ofield.bytes);
                    for (const ifield of innerFields) {
                        if (ifield.fieldNo === 26 && ifield.wireType === 2 && ifield.bytes?.length) {
                            const audioBytes = extraerAudioBytesDeStickerWire(ifield.bytes);
                            return {
                                source: 'wrapper_field_134',
                                stickerBytes: ifield.bytes,
                                audioBytes
                            };
                        }
                    }
                }
            }
        }

        // Caso 3: Envoltorios estándar (ephemeral, viewOnce, lottieSticker, associatedChild)
        if (FUTURE_PROOF_MESSAGE_FIELDS.has(f.fieldNo)) {
            const wrapperFields = scanWireFields(f.bytes);
            for (const wf of wrapperFields) {
                if (wf.fieldNo === 1 && wf.wireType === 2 && wf.bytes?.length) {
                    const nested = extraerStickerYAudioDesdeMessageWire(wf.bytes, depth + 1);
                    if (nested) return nested;
                }
            }
        }
    }

    return null;
}

export function normalizarBytes(raw) {
    if (!raw) return null;
    if (Buffer.isBuffer(raw)) return raw.length > 0 ? raw : null;
    if (raw instanceof Uint8Array) return raw.length > 0 ? Buffer.from(raw) : null;
    if (Array.isArray(raw)) {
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

export function normalizarSha256Hex(rawSha) {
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
        console.log('[SoundSticker Debug] Referencia registrada:', {
            msgId: msgId || null,
            shaHex: shaHex || null,
            cacheById: incomingByMsgId.size,
            cacheBySha: incomingBySha256.size
        });
    }
}

export function obtenerAudioDeSoundStickerEntrante(stanzaId, stickerMsg) {
    const now = Date.now();
    const shaHex = normalizarSha256Hex(stickerMsg?.fileSha256);

    if (stickerMsg?.audioMessage) {
        console.log('[SoundSticker Debug] Audio hallado directamente en stickerCitado.audioMessage');
        return normalizarCamposBinariosAudio(stickerMsg.audioMessage);
    }

    if (stanzaId) {
        const byId = incomingByMsgId.get(stanzaId);
        if (byId && byId.expires > now) {
            console.log('[SoundSticker Debug] Audio hallado en RAM por stanzaId:', stanzaId);
            return normalizarCamposBinariosAudio(byId.audioMessage);
        }
    }

    if (shaHex) {
        const bySha = incomingBySha256.get(shaHex);
        if (bySha && bySha.expires > now) {
            console.log('[SoundSticker Debug] Audio hallado en RAM por fileSha256:', shaHex);
            return normalizarCamposBinariosAudio(bySha.audioMessage);
        }
    }

    const dbKeys = [];
    if (stanzaId) dbKeys.push(`id:${stanzaId}`);
    if (shaHex) dbKeys.push(`sha:${shaHex}`);

    if (dbKeys.length > 0) {
        const desdeDb = obtenerReferenciaAudioSticker(dbKeys);
        if (desdeDb) {
            console.log('[SoundSticker Debug] Audio hallado en SQLite sound_sticker_refs:', dbKeys);
            return normalizarCamposBinariosAudio(desdeDb);
        }
    }

    console.log('[SoundSticker Debug] Audio NO encontrado en caché ni SQLite:', {
        stanzaId: stanzaId || null,
        shaHex: shaHex || null,
        cacheByIdSize: incomingByMsgId.size,
        cacheByShaSize: incomingBySha256.size
    });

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

    if (proto.Message?.decode) {
        const originalMessageDecode = proto.Message.decode;
        proto.Message.decode = function decodeMessageWithSoundSticker(input, ...restArgs) {
            const rawBytes = toUint8Array(input);
            const msg = originalMessageDecode.call(this, input, ...restArgs);

            if (rawBytes && msg && typeof msg === 'object') {
                try {
                    const found = extraerStickerYAudioDesdeMessageWire(rawBytes);
                    if (found) {
                        let targetSticker =
                            extraerStickerConAudioDeMessage(msg) ||
                            msg.stickerMessage ||
                            msg.lottieStickerMessage?.message?.stickerMessage ||
                            msg.ephemeralMessage?.message?.stickerMessage ||
                            msg.viewOnceMessage?.message?.stickerMessage ||
                            msg.viewOnceMessageV2?.message?.stickerMessage;

                        if (!targetSticker && found.stickerBytes && proto.Message?.StickerMessage?.decode) {
                            targetSticker = proto.Message.StickerMessage.decode(found.stickerBytes);
                            msg.stickerMessage = targetSticker;
                        }

                        if (
                            targetSticker &&
                            found.audioBytes &&
                            !targetSticker.audioMessage &&
                            proto.Message?.AudioMessage?.decode
                        ) {
                            targetSticker.audioMessage = proto.Message.AudioMessage.decode(found.audioBytes);
                        }

                        if (targetSticker?.audioMessage) {
                            console.log('[SoundSticker Debug] Audio decodificado desde wire:', {
                                source: found.source,
                                shaHex: normalizarSha256Hex(targetSticker.fileSha256),
                                mimetype: targetSticker.audioMessage.mimetype || null,
                                seconds: targetSticker.audioMessage.seconds || null,
                                hasMediaKey: Boolean(targetSticker.audioMessage.mediaKey),
                                hasDirectPath: Boolean(targetSticker.audioMessage.directPath),
                                hasUrl: Boolean(targetSticker.audioMessage.url)
                            });
                            registrarSoundStickerEntrante(null, targetSticker);
                        }
                    }
                } catch (err) {
                    console.warn('[SoundSticker Debug] Error inspeccionando wire bytes:', err.message);
                }
            }

            return msg;
        };
    }

    if (proto.WebMessageInfo?.decode) {
        const originalWebMessageDecode = proto.WebMessageInfo.decode;
        proto.WebMessageInfo.decode = function decodeWebMessageWithSoundSticker(input, ...restArgs) {
            const info = originalWebMessageDecode.call(this, input, ...restArgs);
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