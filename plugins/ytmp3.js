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
import { ejecutarEnColaDescarga, ColaDescargasLlenaError } from '#core/downloadQueue.js';

const execFileAsync = promisify(execFile);

const MAX_DURATION_SEC = 360; // 6 minutos
const MAX_SIZE_BYTES = 15 * 1024 * 1024; // ~15 MB
const MAX_SIZE_MB = Math.floor(MAX_SIZE_BYTES / (1024 * 1024));
const TEMP_DIR = path.join(os.tmpdir(), 'neeko-ytdlp');

function extraerUrl(texto) {
    const match = texto.match(/https?:\/\/[^\s]+/i);
    return match ? match[0].replace(/[)>.,]+$/, '') : null;
}

function esUrlYoutubeValida(urlStr) {
    try {
        const parsed = new URL(urlStr);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;

        const host = parsed.hostname.replace(/^www\.|^m\./i, '').toLowerCase();
        if (host === 'youtu.be') {
            return Boolean(parsed.pathname.replace(/^\/+/, '').split('/')[0]);
        }
        if (host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'music.youtube.com') {
            if (parsed.pathname === '/watch') {
                return Boolean(parsed.searchParams.get('v'));
            }
            return /^\/(shorts|embed|live)\/[^/?#]+/i.test(parsed.pathname);
        }
        return false;
    } catch {
        return false;
    }
}

function sanitizarNombreArchivo(nombre) {
    return (nombre || 'audio')
        .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80) || 'audio';
}

export const ytmp3Cmd = {
    name: 'ytmp3',
    triggers: ['!ytmp3'],
    cooldown: 10 * 1000,
    onlyAuthorized: false,
    onlyGroup: false,

    async execute(ctx) {
        const { sock, msg, chatId, rawText } = ctx;
        const url = extraerUrl(rawText);

        if (!url || !esUrlYoutubeValida(url)) {
            await safelyResponse(
                sock,
                msg,
                'Envía un enlace de YouTube o YouTube Music válido. Ejemplo: *!ytmp3 https://youtu.be/...*',
                true
            );
            return;
        }

        const idArchivo = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const plantillaSalida = path.join(TEMP_DIR, `${idArchivo}.%(ext)s`);

        try {
            await marcarLeidoSeguro(sock, msg);

            await ejecutarEnColaDescarga(async () => {
                await fs.mkdir(TEMP_DIR, { recursive: true });
                await actualizarPresenciaSegura(sock, chatId, 'composing');

                const { stdout: infoRaw } = await execFileAsync(
                    'yt-dlp',
                    [
                        '--no-playlist',
                        '--no-warnings',
                        '--socket-timeout',
                        '15',
                        '--print',
                        '%(duration)s\t%(title)s',
                        url
                    ],
                    { timeout: 25_000, maxBuffer: 10 * 1024 * 1024 }
                );

                const lineaMeta = (infoRaw || '').trim().split('\n').pop() || '';
                const [durRaw = '', tituloRaw = ''] = lineaMeta.split('\t');

                const duracion = Number(durRaw);
                if (Number.isFinite(duracion) && duracion > MAX_DURATION_SEC) {
                    await actualizarPresenciaSegura(sock, chatId, 'paused');
                    await safelyResponse(
                        sock,
                        msg,
                        `El audio dura *${Math.round(duracion)}s* y el límite es de *${MAX_DURATION_SEC}s* (${MAX_DURATION_SEC / 60} min).`,
                        true
                    );
                    return;
                }

                await execFileAsync(
                    'yt-dlp',
                    [
                        '--no-playlist',
                        '--socket-timeout',
                        '15',
                        '-f',
                        'bestaudio/best',
                        '-x',
                        '--audio-format',
                        'mp3',
                        '--audio-quality',
                        '128K',
                        '-o',
                        plantillaSalida,
                        url
                    ],
                    { timeout: 120_000, maxBuffer: 10 * 1024 * 1024 }
                );

                const archivos = await fs.readdir(TEMP_DIR);
                const archivoDescargado = archivos.find((f) => f.startsWith(`${idArchivo}.`));

                if (!archivoDescargado) {
                    await actualizarPresenciaSegura(sock, chatId, 'paused');
                    await safelyResponse(
                        sock,
                        msg,
                        'No se pudo generar el archivo MP3. Verifica que `ffmpeg` esté instalado en Termux.',
                        true
                    );
                    return;
                }

                const rutaFinal = path.join(TEMP_DIR, archivoDescargado);
                const stat = await fs.stat(rutaFinal);

                if (stat.size > MAX_SIZE_BYTES) {
                    await fs.unlink(rutaFinal).catch(() => {});
                    await actualizarPresenciaSegura(sock, chatId, 'paused');
                    await safelyResponse(
                        sock,
                        msg,
                        `El MP3 pesa *${(stat.size / (1024 * 1024)).toFixed(1)} MB* y supera el límite de *${MAX_SIZE_MB} MB*.`,
                        true
                    );
                    return;
                }

                const titulo = (tituloRaw && tituloRaw !== 'NA' ? tituloRaw : 'Audio de YouTube').slice(0, 120);
                const nombreArchivo = `${sanitizarNombreArchivo(titulo)}.mp3`;

                await actualizarPresenciaSegura(sock, chatId, 'paused');
                await sock.sendMessage(
                    chatId,
                    {
                        audio: { url: rutaFinal },
                        mimetype: 'audio/mpeg',
                        ptt: false,
                        fileName: nombreArchivo
                    },
                    {
                        quoted: msg,
                        mediaUploadTimeoutMs: 120_000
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
            console.error('Error en comando ytmp3:', error?.stderr || error);
            await safelyResponse(
                sock,
                msg,
                'No pude descargar ese audio. Revisa que el enlace sea público y válido.',
                true
            );
        } finally {
            try {
                const restos = await fs.readdir(TEMP_DIR);
                for (const nombre of restos) {
                    if (nombre.startsWith(`${idArchivo}.`)) {
                        await fs.unlink(path.join(TEMP_DIR, nombre)).catch(() => {});
                    }
                }
            } catch {
                // ignorar
            }
        }
    }
};