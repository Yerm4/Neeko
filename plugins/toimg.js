import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { downloadMediaMessage, jidNormalizedUser } from '@whiskeysockets/baileys';
import pino from 'pino';
import WebP from 'node-webpmux';
import {
    safelyResponse,
    marcarLeidoSeguro,
    actualizarPresenciaSegura
} from '#core/response.js';
import { getContextInfo, extraerContenidoMensaje } from '#core/helpers.js';
import { esWebpAnimado } from '#core/stickerExif.js';

const execFileAsync = promisify(execFile);

function extraerStickerMessage(mensajeObj) {
    const contenido = extraerContenidoMensaje(mensajeObj);
    return (
        contenido.stickerMessage ||
        contenido.lottieStickerMessage?.message?.stickerMessage ||
        null
    );
}

export const toImgCmd = {
    name: 'toimg',
    triggers: ['!toimg', '!img', '!stickerimg'],
    cooldown: 5 * 1000,
    onlyAuthorized: false,
    onlyGroup: false,

    async execute(ctx) {
        const { sock, msg, chatId } = ctx;
        const ctxInfo = getContextInfo(msg);
        const mensajeCitado = ctxInfo?.quotedMessage;
        const stickerCitado = mensajeCitado ? extraerStickerMessage(mensajeCitado) : null;

        if (!stickerCitado) {
            await safelyResponse(
                sock,
                msg,
                'Responde a un sticker con *!toimg* para convertirlo en imagen.',
                true
            );
            return;
        }

        const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neeko-toimg-'));
        const webpPath = path.join(tempDir, 'sticker.webp');
        const pngPath = path.join(tempDir, 'salida.png');

        try {
            await marcarLeidoSeguro(sock, msg);
            await actualizarPresenciaSegura(sock, chatId, 'composing');

            const quotedParticipant = ctxInfo.participant ? jidNormalizedUser(ctxInfo.participant) : '';
            const selfIds = new Set(
                [
                    ...(sock.neekoIds || []),
                    sock.neekoJid,
                    sock.neekoLid,
                    sock.user?.id ? jidNormalizedUser(sock.user.id) : null,
                    sock.user?.lid ? jidNormalizedUser(sock.user.lid) : null,
                    sock.user?.phoneNumber ? jidNormalizedUser(sock.user.phoneNumber) : null
                ].filter(Boolean)
            );
            const isFromMe = Boolean(quotedParticipant && selfIds.has(quotedParticipant));

            const msgParaDescargar = {
                key: {
                    remoteJid: chatId,
                    fromMe: isFromMe,
                    id: ctxInfo.stanzaId,
                    participant: ctxInfo.participant
                },
                message: { ...mensajeCitado, stickerMessage: stickerCitado }
            };

            const webpBuffer = await downloadMediaMessage(
                msgParaDescargar,
                'buffer',
                {},
                {
                    logger: pino({ level: 'silent' }),
                    reuploadRequest: sock.updateMediaMessage
                }
            );

            await fs.writeFile(webpPath, webpBuffer);
            let rutaEntradaFfmpeg = webpPath;

            if (esWebpAnimado(webpBuffer) || stickerCitado.isAnimated) {
                try {
                    const img = new WebP.Image();
                    await img.load(webpBuffer);
                    await img.demux({ path: tempDir, prefix: 'frame', frame: 0 });

                    const archivos = await fs.readdir(tempDir);
                    const primerFrame = archivos.find((f) => f.startsWith('frame') && f.endsWith('.webp'));
                    if (primerFrame) {
                        rutaEntradaFfmpeg = path.join(tempDir, primerFrame);
                    }
                } catch {
                    // Intentar conversión directa como respaldo
                }
            }

            await execFileAsync(
                'ffmpeg',
                ['-y', '-i', rutaEntradaFfmpeg, '-frames:v', '1', pngPath],
                { timeout: 20_000, maxBuffer: 10 * 1024 * 1024 }
            );

            const pngBuffer = await fs.readFile(pngPath);
            await actualizarPresenciaSegura(sock, chatId, 'paused');

            await sock.sendMessage(
                chatId,
                {
                    image: pngBuffer,
                    mimetype: 'image/png'
                },
                { quoted: msg }
            );
        } catch (error) {
            console.error('Error en comando !toimg:', error?.stderr || error);
            await actualizarPresenciaSegura(sock, chatId, 'paused');
            await safelyResponse(
                sock,
                msg,
                'No pude convertir ese sticker a imagen (si es animado, prueba con un sticker estático).',
                true
            );
        } finally {
            await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
        }
    }
};