import path from 'node:path';
import { fork } from 'child_process';
import { downloadMediaMessage } from '@whiskeysockets/baileys';
import pino from 'pino';
import { safelyResponse } from '#core/response.js';
import { getContextInfo } from '#core/helpers.js';
import { guardarSticker } from '#core/database.js';
import { auditarFlujoSticker, inspeccionarBufferWebp } from '#core/stickerInspector.js';

const MAX_VIDEO_DURATION_SEC = 10;

function convertirStickerWorker(bufferMedia, esVideo = false, metadata = {}) {
    return new Promise((resolve, reject) => {
        const child = fork(new URL('../workers/convertirSticker.js', import.meta.url), [], {
            stdio: ['ignore', 'ignore', 'inherit', 'ipc']
        });

        let terminado = false;
        const timeoutMs = esVideo ? 50000 : 15000;

        const timer = setTimeout(() => {
            if (!terminado) {
                terminado = true;
                child.kill('SIGKILL');
                reject(new Error('Tiempo de espera agotado al convertir el medio'));
            }
        }, timeoutMs);

        child.on('message', (data) => {
            if (terminado) return;
            terminado = true;
            clearTimeout(timer);

            if (data?.ok && data?.bufferBase64) {
                resolve({
                    bufferWebp: Buffer.from(data.bufferBase64, 'base64'),
                    diagnosticoPre: data.diagnosticoPre,
                    diagnosticoPost: data.diagnosticoPost
                });
            } else {
                reject(new Error(data?.error || 'No se pudo convertir el medio'));
            }
        });

        child.on('error', (err) => {
            if (!terminado) {
                terminado = true;
                clearTimeout(timer);
                reject(err);
            }
        });

        child.on('exit', (code, signal) => {
            if (!terminado) {
                terminado = true;
                clearTimeout(timer);
                reject(new Error(`El worker terminó inesperadamente (code=${code}, signal=${signal})`));
            }
        });

        child.send({
            bufferBase64: bufferMedia.toString('base64'),
            esVideo,
            maxDuration: metadata.maxDuration || MAX_VIDEO_DURATION_SEC,
            durationHint: metadata.durationHint,
            packName: metadata.packName || 'Neeko || Bot',
            authorName: metadata.authorName || 'Made by neeko uwu'
        });
    });
}

export const stickerCmd = {
    name: 'sticker',
    triggers: ['!sticker', '!s'],
    cooldown: 5 * 1000,
    onlyAdmin: false,
    onlyGroup: false,

    async execute(ctx) {
        const { sock, msg, chatId } = ctx;

        const mensajePropio = msg.message || {};
        const tieneMedioPropio = Boolean(
            mensajePropio.imageMessage || mensajePropio.videoMessage
        );

        const ctxInfo = getContextInfo(msg);
        const mensajeCitado = ctxInfo?.quotedMessage;
        const usarCitado = !tieneMedioPropio && Boolean(mensajeCitado);
        const mensajeObjetivo = usarCitado ? mensajeCitado : mensajePropio;

        const tieneImagen = Boolean(mensajeObjetivo.imageMessage);
        const tieneVideo = Boolean(mensajeObjetivo.videoMessage);

        if (!tieneImagen && !tieneVideo) {
            await safelyResponse(
                sock,
                msg,
                'Envia una imagen o video con *!s*, o responde a un mensaje con *!s*.',
                true
            );
            return;
        }

        try {
            await sock.readMessages([msg.key]);
            await sock.sendPresenceUpdate('composing', chatId);

            const msgParaDescargar = usarCitado
                ? {
                    key: {
                        remoteJid: chatId,
                        fromMe: false,
                        id: ctxInfo.stanzaId,
                        participant: ctxInfo.participant
                    },
                    message: mensajeCitado
                }
                : msg;

            const loggerDescarga = pino({ level: 'silent' });
            const bufferMedia = await downloadMediaMessage(
                msgParaDescargar,
                'buffer',
                {},
                {
                    logger: loggerDescarga,
                    reuploadRequest: sock.updateMediaMessage
                }
            );

            const rawPushName = (msg.pushName || '').trim();
            const fallbackId = (msg.key?.participant || msg.key?.remoteJid || '')
                .split('@')[0]
                .slice(-6);
            const packName = 'Neeko || Bot';
            const authorName = `User: ${rawPushName || fallbackId || 'Usuario'}`;
            const durationHint = Number(mensajeObjetivo.videoMessage?.seconds) || undefined;

            const { bufferWebp } = await convertirStickerWorker(bufferMedia, tieneVideo, {
                packName,
                authorName,
                maxDuration: MAX_VIDEO_DURATION_SEC,
                durationHint
            });

            const senderId = ctx.msg.key?.participant || ctx.msg.key?.remoteJid || 'Yer';
            const savedFilename = guardarSticker(bufferWebp, {
                isAnimated: tieneVideo,
                createdBy: senderId
            });

            await sock.sendPresenceUpdate('paused', chatId);
            const sentMsg = await sock.sendMessage(
                chatId,
                { sticker: bufferWebp, isAnimated: tieneVideo },
                { quoted: msg }
            );

            auditarFlujoSticker({
                etapaEntrada: {
                    pushName: msg.pushName || null,
                    packName,
                    authorName,
                    esVideo: tieneVideo,
                    bytesEntrada: bufferMedia.length
                },
                bufferPostExif: bufferWebp,
                archivoGuardadoPath: savedFilename
                    ? path.resolve('data', 'stickers', savedFilename)
                    : null,
                respuestaBaileys: sentMsg
            });
        } catch (error) {
            console.error('Error al crear sticker:', error);
            await sock.sendPresenceUpdate('paused', chatId);

            const msgError = error?.message || '';
            const motivo = msgError.startsWith('STICKER_MUY_PESADO:')
                ? msgError.replace('STICKER_MUY_PESADO:', '')
                : `No pude convertir ese ${tieneVideo ? 'video' : 'archivo'}`;

            await safelyResponse(sock, msg, motivo, true);
        }
    }
};

export const debugStickerCmd = {
    name: 'debugsticker',
    triggers: ['!debugsticker', '!ds'],
    cooldown: 3 * 1000,
    onlyAdmin: false,
    onlyGroup: false,

    async execute(ctx) {
        const { sock, msg, chatId } = ctx;
        const ctxInfo = getContextInfo(msg);
        const citado = ctxInfo?.quotedMessage;

        if (!citado?.stickerMessage) {
            await safelyResponse(sock, msg, 'Responde a un sticker con *!debugsticker* para analizar sus metadatos.', true);
            return;
        }

        try {
            const buffer = await downloadMediaMessage(
                {
                    key: {
                        remoteJid: chatId,
                        fromMe: false,
                        id: ctxInfo.stanzaId,
                        participant: ctxInfo.participant
                    },
                    message: citado
                },
                'buffer',
                {},
                {
                    logger: pino({ level: 'silent' }),
                    reuploadRequest: sock.updateMediaMessage
                }
            );

            const info = inspeccionarBufferWebp(buffer, 'Sticker recibido en chat');
            const st = citado.stickerMessage;

            const reporte =
`*Inspección del Sticker*
• *Peso:* ${info.tamanoKB} KB
• *Chunks:* ${info.chunks.join(' → ')}
• *VP8X:* ${info.tieneVP8X ? 'Sí' : 'No'} | *Bit EXIF:* ${info.flagExifActivo ? 'Activo' : 'Apagado'}
• *Chunk EXIF:* ${info.tieneChunkExif ? 'Sí' : 'No'} | *Tag:* ${info.exifTagHex || 'N/A'} ${info.esTagWhatsApp ? '(WhatsApp OK)' : '(No es 0x5741)'}
• *isAnimated (proto):* ${Boolean(st.isAnimated)}
• *Pack:* ${info.jsonExif?.['sticker-pack-name'] || 'No encontrado'}
• *Autor:* ${info.jsonExif?.['sticker-pack-publisher'] || 'No encontrado'}
${info.errores.length ? `\n*Alertas:*\n- ${info.errores.join('\n- ')}` : ''}`;

            await safelyResponse(sock, msg, reporte, true);
        } catch (err) {
            await safelyResponse(sock, msg, `Error inspeccionando el sticker: ${err.message}`, true);
        }
    }
};