import { fork } from 'child_process';
import { downloadMediaMessage } from '@whiskeysockets/baileys';
import pino from 'pino';
import {
    safelyResponse,
    marcarLeidoSeguro,
    actualizarPresenciaSegura
} from '#core/response.js';
import {
    getContextInfo,
    extraerContenidoMensaje,
    obtenerVariantesUsuario
} from '#core/helpers.js';
import { guardarSticker } from '#core/database.js';
import { DEFAULT_PACK_NAME } from '#core/stickerExif.js';
import { obtenerStickerCitado, robarSticker } from '#core/steal.js';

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
            packName: metadata.packName || DEFAULT_PACK_NAME,
            authorName: metadata.authorName || 'Made by neeko uwu'
        });
    });
}

export const stickerCmd = {
    name: 'sticker',
    triggers: ['!sticker', '!s'],
    cooldown: 5 * 1000,
    onlyAuthorized: false,
    onlyGroup: false,

    async execute(ctx) {
        const { sock, msg, chatId } = ctx;

        const mensajePropio = extraerContenidoMensaje(msg.message || {});
        const tieneMedioPropio = Boolean(
            mensajePropio.imageMessage || mensajePropio.videoMessage
        );

        if (!tieneMedioPropio) {
            const stickerCitadoInfo = obtenerStickerCitado(msg);
            if (stickerCitadoInfo) {
                await robarSticker(ctx, stickerCitadoInfo);
                return;
            }
        }

        const ctxInfo = getContextInfo(msg);
        const mensajeCitado = ctxInfo?.quotedMessage;
        const usarCitado = !tieneMedioPropio && Boolean(mensajeCitado);
        const mensajeObjetivo = usarCitado
            ? extraerContenidoMensaje(mensajeCitado)
            : mensajePropio;

        const tieneImagen = Boolean(mensajeObjetivo.imageMessage);
        const tieneVideo = Boolean(mensajeObjetivo.videoMessage);

        if (!tieneImagen && !tieneVideo) {
            await safelyResponse(
                sock,
                msg,
                'Envía una imagen o video con *!s*, o responde a una imagen, video o sticker con *!s*.',
                true
            );
            return;
        }

        try {
            await marcarLeidoSeguro(sock, msg);
            await actualizarPresenciaSegura(sock, chatId, 'composing');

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
            const rawSender = ctx.senderId || msg.key?.participant || msg.key?.remoteJid || 'Yer';
            const rawSenderAlt = ctx.senderAlt || msg.key?.participantAlt || msg.key?.remoteJidAlt || null;
            const { pn } = await obtenerVariantesUsuario(sock, rawSender, rawSenderAlt);
            const senderId = pn || rawSender;

            const fallbackId = senderId.split('@')[0].slice(-6);
            const packName = DEFAULT_PACK_NAME;
            const authorName = `User: ${rawPushName || fallbackId || 'Usuario'}`;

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

            await actualizarPresenciaSegura(sock, chatId, 'paused');
            await sock.sendMessage(
                chatId,
                { sticker: bufferWebp, isAnimated: tieneVideo },
                { quoted: msg }
            );
        } catch (error) {
            console.error('Error al procesar sticker:', error);
            await actualizarPresenciaSegura(sock, chatId, 'paused');

            const msgError = error?.message || '';
            const motivo = msgError.startsWith('STICKER_MUY_PESADO:')
                ? msgError.replace('STICKER_MUY_PESADO:', '')
                : `No pude convertir ese ${tieneVideo ? 'video' : 'archivo'}`;

            await safelyResponse(sock, msg, motivo, true);
        }
    }
};

