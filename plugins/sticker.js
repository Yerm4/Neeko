import { fork } from 'child_process';
import { downloadMediaMessage } from '@whiskeysockets/baileys';
import pino from 'pino';
import { safelyResponse } from '#core/response.js';
import { getContextInfo, extraerContenidoMensaje } from '#core/helpers.js';
import { guardarSticker, obtenerAudioStickerPorBuffer } from '#core/database.js';
import {
    DEFAULT_PACK_NAME,
    construirExifWhatsApp,
    inyectarExifDirecto,
    esWebpAnimado
} from '#core/stickerExif.js';
import { sendSoundSticker } from '#core/soundSticker.js';

const MAX_VIDEO_DURATION_SEC = 10;

function extraerStickerMessage(mensajeObj) {
    const contenido = extraerContenidoMensaje(mensajeObj);
    return (
        contenido.stickerMessage ||
        contenido.lottieStickerMessage?.message?.stickerMessage ||
        null
    );
}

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
            packName: metadata.packName || DEFAULT_PACK_NAME,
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

        const mensajePropio = extraerContenidoMensaje(msg.message || {});
        const tieneMedioPropio = Boolean(
            mensajePropio.imageMessage || mensajePropio.videoMessage
        );

        const ctxInfo = getContextInfo(msg);
        const mensajeCitado = ctxInfo?.quotedMessage;
        const usarCitado = !tieneMedioPropio && Boolean(mensajeCitado);
        const mensajeObjetivo = usarCitado
            ? extraerContenidoMensaje(mensajeCitado)
            : mensajePropio;

        const tieneImagen = Boolean(mensajeObjetivo.imageMessage);
        const tieneVideo = Boolean(mensajeObjetivo.videoMessage);
        const stickerCitado = usarCitado ? extraerStickerMessage(mensajeCitado) : null;

        if (!tieneImagen && !tieneVideo && !stickerCitado) {
            await safelyResponse(
                sock,
                msg,
                'Envía una imagen o video con *!s*, o responde a una imagen, video o sticker con *!s*.',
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
                    message: stickerCitado
                        ? { ...mensajeCitado, stickerMessage: stickerCitado }
                        : mensajeCitado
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
            const packName = DEFAULT_PACK_NAME;
            const authorName = `User: ${rawPushName || fallbackId || 'Usuario'}`;
            const senderId = msg.key?.participant || msg.key?.remoteJid || 'Yer';

            // Caso 1: Respondió a un sticker existente -> re-etiquetar y guardar en BD
            if (stickerCitado) {
                const audioPrevio = obtenerAudioStickerPorBuffer(bufferMedia);
                const esAnimado = Boolean(
                    stickerCitado.isAnimated ||
                    stickerCitado.isLottie ||
                    esWebpAnimado(bufferMedia) ||
                    audioPrevio
                );

                const exifData = construirExifWhatsApp(packName, authorName);
                const bufferReetiquetado = inyectarExifDirecto(bufferMedia, exifData);

                guardarSticker(bufferReetiquetado, {
                    isAnimated: esAnimado,
                    createdBy: senderId,
                    audioBuffer: audioPrevio?.audioBuffer || null,
                    audioDuration: audioPrevio?.audioDuration || null
                });

                await sock.sendPresenceUpdate('paused', chatId);

                if (audioPrevio?.audioBuffer) {
                    try {
                        await sendSoundSticker(sock, chatId, bufferReetiquetado, audioPrevio.audioBuffer, {
                            quoted: msg,
                            durationSec: audioPrevio.audioDuration || undefined
                        });
                        return;
                    } catch (err) {
                        console.error('Falló envío de sound sticker re-etiquetado, enviando como animado:', err);
                    }
                }

                await sock.sendMessage(
                    chatId,
                    { sticker: bufferReetiquetado, isAnimated: esAnimado },
                    { quoted: msg }
                );
                return;
            }

            // Caso 2: Imagen o video -> convertir y guardar
            const durationHint = Number(mensajeObjetivo.videoMessage?.seconds) || undefined;

            const { bufferWebp } = await convertirStickerWorker(bufferMedia, tieneVideo, {
                packName,
                authorName,
                maxDuration: MAX_VIDEO_DURATION_SEC,
                durationHint
            });

            guardarSticker(bufferWebp, {
                isAnimated: tieneVideo,
                createdBy: senderId
            });

            await sock.sendPresenceUpdate('paused', chatId);
            await sock.sendMessage(
                chatId,
                { sticker: bufferWebp, isAnimated: tieneVideo },
                { quoted: msg }
            );
        } catch (error) {
            console.error('Error al procesar sticker:', error);
            await sock.sendPresenceUpdate('paused', chatId);

            const msgError = error?.message || '';
            const motivo = msgError.startsWith('STICKER_MUY_PESADO:')
                ? msgError.replace('STICKER_MUY_PESADO:', '')
                : stickerCitado
                    ? 'No pude guardar o re-etiquetar ese sticker.'
                    : `No pude convertir ese ${tieneVideo ? 'video' : 'archivo'}`;

            await safelyResponse(sock, msg, motivo, true);
        }
    }
};