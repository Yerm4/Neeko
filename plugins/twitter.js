import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { safelyResponse } from '#core/response.js';

const execFileAsync = promisify(execFile);

const MAX_DURATION_SEC = 300; // 5 minutos
const MAX_SIZE_BYTES = 35 * 1024 * 1024; // ~35 MB
const MAX_SIZE_MB = Math.floor(MAX_SIZE_BYTES / (1024 * 1024));
const TEMP_DIR = path.join(os.tmpdir(), 'neeko-ytdlp');
const COOKIES_PATH = path.resolve('config/x_cookies.txt');

function extraerUrl(texto) {
    const match = texto.match(/https?:\/\/[^\s]+/i);
    return match ? match[0].replace(/[)>.,]+$/, '') : null;
}

function esUrlXValida(urlStr) {
    try {
        const parsed = new URL(urlStr);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;

        const host = parsed.hostname.replace(/^www\.|^mobile\./i, '').toLowerCase();
        if (host !== 'x.com' && host !== 'twitter.com') return false;

        // Formato esperado: /usuario/status/1234567890 o /i/status/1234567890
        return /^\/[^/]+\/status\/\d+/i.test(parsed.pathname);
    } catch {
        return false;
    }
}

async function obtenerArgsCookies() {
    try {
        await fs.access(COOKIES_PATH);
        return ['--cookies', COOKIES_PATH];
    } catch {
        return [];
    }
}

async function tienePistaDeAudio(rutaArchivo) {
    try {
        const { stdout } = await execFileAsync(
            'ffprobe',
            [
                '-v', 'error',
                '-select_streams', 'a',
                '-show_entries', 'stream=index',
                '-of', 'csv=p=0',
                rutaArchivo
            ],
            { timeout: 15_000 }
        );
        return Boolean((stdout || '').trim());
    } catch {
        return false;
    }
}

async function normalizarParaWhatsApp(rutaEntrada, rutaSalida, esGifSinAudio) {
    const args = [
        '-y',
        '-i', rutaEntrada,
        '-c:v', 'libx264',
        '-profile:v', 'baseline',
        '-level', '3.1',
        '-pix_fmt', 'yuv420p',
        '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
        '-movflags', '+faststart'
    ];

    if (esGifSinAudio) {
        args.push('-an');
    } else {
        args.push('-c:a', 'aac', '-b:a', '128k', '-ac', '2');
    }

    args.push(rutaSalida);

    await execFileAsync('ffmpeg', args, {
        timeout: 120_000,
        maxBuffer: 10 * 1024 * 1024
    });
}

export const twitterCmd = {
    name: 'x',
    triggers: ['!x', '!tw', '!twitter'],
    cooldown: 10 * 1000,
    onlyAdmin: false,
    onlyGroup: false,

    async execute(ctx) {
        const { sock, msg, chatId, rawText } = ctx;
        const url = extraerUrl(rawText);

        if (!url || !esUrlXValida(url)) {
            await safelyResponse(
                sock,
                msg,
                'Envía un enlace válido de X (Twitter). Ejemplo: *!x https://x.com/usuario/status/123456789*',
                true
            );
            return;
        }

        await fs.mkdir(TEMP_DIR, { recursive: true });
        const idArchivo = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const plantillaSalida = path.join(TEMP_DIR, `${idArchivo}.%(ext)s`);
        const cookiesArgs = await obtenerArgsCookies();

        try {
            await sock.readMessages([msg.key]);
            await sock.sendPresenceUpdate('composing', chatId);

            // 1. Revisar metadatos rápido (solo el primer video si hay carrusel)
            const { stdout: infoRaw } = await execFileAsync(
                'yt-dlp',
                [
                    ...cookiesArgs,
                    '--playlist-items', '1',
                    '--no-warnings',
                    '--socket-timeout', '15',
                    '--print', '%(duration)s\t%(filesize,filesize_approx)s\t%(title)s',
                    url
                ],
                { timeout: 25_000, maxBuffer: 10 * 1024 * 1024 }
            );

            const lineaMeta = (infoRaw || '').trim().split('\n').pop() || '';
            const [durRaw = '', sizeRaw = '', tituloRaw = ''] = lineaMeta.split('\t');

            const duracion = Number(durRaw);
            if (Number.isFinite(duracion) && duracion > MAX_DURATION_SEC) {
                await sock.sendPresenceUpdate('paused', chatId);
                await safelyResponse(
                    sock,
                    msg,
                    `El video dura *${Math.round(duracion)}s* y el límite es de *${MAX_DURATION_SEC}s* (5 minutos).`,
                    true
                );
                return;
            }

            const tamanoEstimado = Number(sizeRaw);
            if (Number.isFinite(tamanoEstimado) && tamanoEstimado > MAX_SIZE_BYTES) {
                const mb = (tamanoEstimado / (1024 * 1024)).toFixed(1);
                await sock.sendPresenceUpdate('paused', chatId);
                await safelyResponse(
                    sock,
                    msg,
                    `El video pesa aprox. *${mb} MB* y el límite es de *${MAX_SIZE_MB} MB*.`,
                    true
                );
                return;
            }

            // 2. Descargar limitado a 720p y máximo MAX_SIZE_MB
            await execFileAsync(
                'yt-dlp',
                [
                    ...cookiesArgs,
                    '--playlist-items', '1',
                    '--socket-timeout', '15',
                    '--max-filesize', `${MAX_SIZE_MB}M`,
                    '-f', 'bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/best[height<=720][ext=mp4]/best[height<=720]/best',
                    '--merge-output-format', 'mp4',
                    '-o', plantillaSalida,
                    url
                ],
                { timeout: 120_000, maxBuffer: 10 * 1024 * 1024 }
            );

            const archivos = await fs.readdir(TEMP_DIR);
            const archivoDescargado = archivos.find(
                (f) => f.startsWith(`${idArchivo}.`) && !f.includes('_wa.')
            );

            if (!archivoDescargado) {
                await sock.sendPresenceUpdate('paused', chatId);
                await safelyResponse(
                    sock,
                    msg,
                    `No se generó el archivo (puede superar los *${MAX_SIZE_MB} MB* o requerir inicio de sesión).`,
                    true
                );
                return;
            }

            const rutaOriginal = path.join(TEMP_DIR, archivoDescargado);
            const statOriginal = await fs.stat(rutaOriginal);

            if (statOriginal.size > MAX_SIZE_BYTES) {
                await sock.sendPresenceUpdate('paused', chatId);
                await safelyResponse(
                    sock,
                    msg,
                    `El archivo pesa *${(statOriginal.size / (1024 * 1024)).toFixed(1)} MB* y supera el límite de *${MAX_SIZE_MB} MB*.`,
                    true
                );
                return;
            }

            // 3. Detectar si tiene audio (video normal) o no (GIF de X) y normalizar con ffmpeg
            const conAudio = await tienePistaDeAudio(rutaOriginal);
            const esGif = !conAudio;
            const rutaNormalizada = path.join(TEMP_DIR, `${idArchivo}_wa.mp4`);

            await normalizarParaWhatsApp(rutaOriginal, rutaNormalizada, esGif);

            const statFinal = await fs.stat(rutaNormalizada);
            if (!statFinal.size || statFinal.size > MAX_SIZE_BYTES) {
                await sock.sendPresenceUpdate('paused', chatId);
                await safelyResponse(
                    sock,
                    msg,
                    `El archivo final no es válido o supera el límite de *${MAX_SIZE_MB} MB*.`,
                    true
                );
                return;
            }

            const titulo = (tituloRaw && tituloRaw !== 'NA' ? tituloRaw : esGif ? 'GIF de X' : 'Video de X').slice(0, 120);
            const bufferFinal = await fs.readFile(rutaNormalizada);

            await sock.sendPresenceUpdate('paused', chatId);
            await sock.sendMessage(
                chatId,
                {
                    video: bufferFinal,
                    mimetype: 'video/mp4',
                    gifPlayback: esGif,
                    caption: titulo
                },
                { quoted: msg }
            );
        } catch (error) {
            console.error('Error en comando x:', error?.stderr || error);
            await sock.sendPresenceUpdate('paused', chatId);
            await safelyResponse(
                sock,
                msg,
                'No pude descargar ese contenido de X. Verifica que el post sea público y contenga video o GIF.',
                true
            );
        } finally {
            try {
                const restos = await fs.readdir(TEMP_DIR);
                for (const nombre of restos) {
                    if (nombre.startsWith(`${idArchivo}.`) || nombre.startsWith(`${idArchivo}_`)) {
                        await fs.unlink(path.join(TEMP_DIR, nombre)).catch(() => {});
                    }
                }
            } catch {
                // ignorar
            }
        }
    }
};
