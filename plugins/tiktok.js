import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
    safelyResponse,
    marcarLeidoSeguro,
    actualizarPresenciaSegura
} from '#core/response.js';
import { asegurarVideoCompatibleWhatsApp } from '#core/videoNormalize.js';
import { ejecutarEnColaDescarga, ColaDescargasLlenaError } from '#core/downloadQueue.js';

const execFileAsync = promisify(execFile);

const MAX_DURATION_SEC = 120; // 2 minutos
const MAX_SIZE_BYTES = 25 * 1024 * 1024; // ~25 MB
const MAX_SIZE_MB = Math.floor(MAX_SIZE_BYTES / (1024 * 1024));
const TEMP_DIR = path.join(os.tmpdir(), 'neeko-ytdlp');

function extraerUrl(texto) {
    const match = texto.match(/https?:\/\/[^\s]+/i);
    return match ? match[0].replace(/[)>.,]+$/, '') : null;
}

function esUrlPermitida(urlStr) {
    try {
        const parsed = new URL(urlStr);
        return parsed.protocol === 'https:' || parsed.protocol === 'http:';
    } catch {
        return false;
    }
}

function esCarruselFotoTiktok(urlStr) {
    if (!urlStr) return false;
    return /tiktok\.com\/@[^/]+\/photo\//i.test(urlStr) || /\/photo\/\d+/i.test(urlStr);
}

async function resolverUrlFinal(urlStr) {
    try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8000);

        const res = await fetch(urlStr, {
            method: 'GET',
            redirect: 'follow',
            signal: controller.signal,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36'
            }
        });

        clearTimeout(timer);
        return res.url || urlStr;
    } catch {
        return urlStr;
    }
}

export const tiktokCmd = {
    name: 'dl',
    triggers: ['!tik', '!tt'],
    cooldown: 10 * 1000,
    onlyAuthorized: false,
    onlyGroup: false,

    async execute(ctx) {
        const { sock, msg, chatId, rawText } = ctx;
        const urlInicial = extraerUrl(rawText);

        if (!urlInicial || !esUrlPermitida(urlInicial)) {
            await safelyResponse(
                sock,
                msg,
                'Envía un enlace válido. Ejemplo: *!tt https://vm.tiktok.com/...*',
                true
            );
            return;
        }

        const idArchivo = `tt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const plantillaSalida = path.join(TEMP_DIR, `${idArchivo}.%(ext)s`);
        let urlObjetivo = urlInicial;

        try {
            await marcarLeidoSeguro(sock, msg);

            await ejecutarEnColaDescarga(async () => {
                await fs.mkdir(TEMP_DIR, { recursive: true });
                await actualizarPresenciaSegura(sock, chatId, 'composing');

                urlObjetivo = await resolverUrlFinal(urlInicial);

                if (esCarruselFotoTiktok(urlObjetivo)) {
                    await actualizarPresenciaSegura(sock, chatId, 'paused');
                    await safelyResponse(
                        sock,
                        msg,
                        'Solo videos, eso es un carrusel de fotos.',
                        true
                    );
                    return;
                }

                const { stdout } = await execFileAsync(
                    'yt-dlp',
                    [
                        '--no-playlist',
                        '--no-warnings',
                        '--no-simulate',
                        '--socket-timeout',
                        '15',
                        '--max-filesize',
                        `${MAX_SIZE_MB}m`,
                        '--match-filter',
                        `duration <= ${MAX_DURATION_SEC}`,
                        '--print',
                        '%(duration)s\t%(title)s',
                        '-f',
                        'bestvideo[height<=720][vcodec^=avc]+bestaudio[acodec^=mp4a]/best[height<=720][vcodec^=avc][acodec^=mp4a]/bestvideo[ext=mp4][height<=720]+bestaudio[ext=m4a]/best[ext=mp4]/best',
                        '--merge-output-format',
                        'mp4',
                        '-o',
                        plantillaSalida,
                        urlObjetivo
                    ],
                    { timeout: 90_000, maxBuffer: 10 * 1024 * 1024 }
                );

                const archivos = await fs.readdir(TEMP_DIR);
                const archivoDescargado = archivos.find((f) => f.startsWith(`${idArchivo}.`));

                if (!archivoDescargado) {
                    await actualizarPresenciaSegura(sock, chatId, 'paused');
                    await safelyResponse(
                        sock,
                        msg,
                        `No se descargó el video. Puede superar el límite de *${MAX_DURATION_SEC}s* o *${MAX_SIZE_MB} MB*.`,
                        true
                    );
                    return;
                }

                const rutaBruta = path.join(TEMP_DIR, archivoDescargado);
                const rutaFinal = path.join(TEMP_DIR, `${idArchivo}_wa.mp4`);

                await asegurarVideoCompatibleWhatsApp(rutaBruta, rutaFinal);
                await fs.unlink(rutaBruta).catch(() => {});

                const stat = await fs.stat(rutaFinal);
                if (stat.size > MAX_SIZE_BYTES) {
                    await fs.unlink(rutaFinal).catch(() => {});
                    await actualizarPresenciaSegura(sock, chatId, 'paused');
                    await safelyResponse(
                        sock,
                        msg,
                        `El archivo pesa *${(stat.size / (1024 * 1024)).toFixed(1)} MB* y supera el límite.`,
                        true
                    );
                    return;
                }

                const lineaInfo = (stdout || '').trim().split('\n').pop() || '';
                const [, tituloRaw = ''] = lineaInfo.split('\t');
                const titulo = (tituloRaw && tituloRaw !== 'NA' ? tituloRaw : 'Video').slice(0, 120);

                await actualizarPresenciaSegura(sock, chatId, 'paused');
                await sock.sendMessage(
                    chatId,
                    {
                        video: { url: rutaFinal },
                        mimetype: 'video/mp4',
                        caption: titulo
                    },
                    {
                        quoted: msg,
                        mediaUploadTimeoutMs: 180_000
                    }
                );
            });
        } catch (error) {
            await actualizarPresenciaSegura(sock, chatId, 'paused');

            if (error instanceof ColaDescargasLlenaError) {
                await safelyResponse(
                    sock,
                    msg,
                    'Hay varias descargas en curso ahora mismo. Intenta de nuevo en unos segundos.',
                    true
                );
                return;
            }

            const stderrTexto = String(error?.stderr || '');
            if (esCarruselFotoTiktok(urlObjetivo) || esCarruselFotoTiktok(stderrTexto)) {
                await safelyResponse(
                    sock,
                    msg,
                    'Solo videos, eso es un carrusel de fotos.',
                    true
                );
                return;
            }

            console.error('Error en comando tiktok:', stderrTexto.trim() || error);
            await safelyResponse(
                sock,
                msg,
                'No pude descargar ese enlace. Verifica que sea público y compatible.',
                true
            );
        } finally {
            try {
                const restos = await fs.readdir(TEMP_DIR);
                for (const nombre of restos) {
                    if (nombre.startsWith(idArchivo)) {
                        await fs.unlink(path.join(TEMP_DIR, nombre)).catch(() => {});
                    }
                }
            } catch {
                // ignorar
            }
        }
    }
};