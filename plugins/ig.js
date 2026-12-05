import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { safelyResponse } from '#core/response.js';

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MAX_DURATION_SEC = 180; // 3 minutos
const MAX_SIZE_BYTES = 35 * 1024 * 1024; // ~35 MB
const MAX_SIZE_MB = Math.floor(MAX_SIZE_BYTES / (1024 * 1024));
const TEMP_DIR = path.join(os.tmpdir(), 'neeko-ytdlp');

// Busca ig_cookies.txt en la raíz del proyecto (~/neeko/ig_cookies.txt) o en cwd
const RUTA_COOKIES_PROYECTO = path.resolve(__dirname, '..', 'ig_cookies.txt');
const RUTA_COOKIES_CWD = path.join(process.cwd(), 'ig_cookies.txt');

async function obtenerArgsCookiesIg() {
    for (const ruta of [RUTA_COOKIES_PROYECTO, RUTA_COOKIES_CWD]) {
        try {
            await fs.access(ruta);
            return ['--cookies', ruta];
        } catch {
            // probar siguiente ruta
        }
    }
    return [];
}

function extraerUrl(texto) {
    const match = texto.match(/https?:\/\/[^\s]+/i);
    return match ? match[0].replace(/[)>.,]+$/, '') : null;
}

function esUrlInstagramValida(urlStr) {
    try {
        const parsed = new URL(urlStr);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;

        const host = parsed.hostname.replace(/^www\.|^m\./i, '').toLowerCase();
        if (host !== 'instagram.com' && !host.endsWith('.instagram.com')) {
            return false;
        }

        return /^\/(reel|reels|p|tv|share\/(reel|p))\/[^/?#]+/i.test(parsed.pathname);
    } catch {
        return false;
    }
}

async function inspeccionarCodecs(rutaArchivo) {
    try {
        const { stdout: vOut } = await execFileAsync(
            'ffprobe',
            [
                '-v', 'error',
                '-select_streams', 'v:0',
                '-show_entries', 'stream=codec_name,pix_fmt',
                '-of', 'default=noprint_wrappers=1:nokey=1',
                rutaArchivo
            ],
            { timeout: 10_000 }
        );
        const [vCodec = '', pixFmt = ''] = vOut.trim().split(/\r?\n/);

        const { stdout: aOut } = await execFileAsync(
            'ffprobe',
            [
                '-v', 'error',
                '-select_streams', 'a:0',
                '-show_entries', 'stream=codec_name',
                '-of', 'default=noprint_wrappers=1:nokey=1',
                rutaArchivo
            ],
            { timeout: 10_000 }
        );
        const aCodec = aOut.trim().split(/\r?\n/)[0] || '';

        return { vCodec, pixFmt, aCodec };
    } catch {
        return { vCodec: '', pixFmt: '', aCodec: '' };
    }
}

async function asegurarVideoCompatibleWhatsApp(rutaEntrada, rutaSalida) {
    const { vCodec, pixFmt, aCodec } = await inspeccionarCodecs(rutaEntrada);

    const videoOk = vCodec === 'h264' && pixFmt === 'yuv420p';
    const audioOk = !aCodec || aCodec === 'aac' || aCodec === 'mp3';

    let argsFfmpeg;
    if (videoOk && audioOk) {
        // Remux instantáneo sin recodificar: solo mueve el átomo moov al inicio
        argsFfmpeg = ['-y', '-i', rutaEntrada, '-c', 'copy', '-movflags', '+faststart', rutaSalida];
    } else if (videoOk) {
        // Video compatible, pero audio (ej. opus) convertido a AAC
        argsFfmpeg = ['-y', '-i', rutaEntrada, '-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', rutaSalida];
    } else {
        // Convierte AV1 / VP9 / HEVC / 10-bit a H.264 8-bit estándar para WhatsApp
        argsFfmpeg = [
            '-y',
            '-i', rutaEntrada,
            '-c:v', 'libx264',
            '-preset', 'veryfast',
            '-crf', '24',
            '-pix_fmt', 'yuv420p',
            '-c:a', 'aac',
            '-b:a', '128k',
            '-movflags', '+faststart',
            rutaSalida
        ];
    }

    await execFileAsync('ffmpeg', argsFfmpeg, { timeout: 90_000, maxBuffer: 10 * 1024 * 1024 });
}

export const igCmd = {
    name: 'ig',
    triggers: ['!ig', '!insta', '!reel'],
    cooldown: 10 * 1000,
    onlyAdmin: false,
    onlyGroup: false,

    async execute(ctx) {
        const { sock, msg, chatId, rawText } = ctx;
        const url = extraerUrl(rawText);

        if (!url || !esUrlInstagramValida(url)) {
            await safelyResponse(
                sock,
                msg,
                'Envía un enlace de Instagram válido. Ejemplo: *!ig https://www.instagram.com/reel/...*',
                true
            );
            return;
        }

        await fs.mkdir(TEMP_DIR, { recursive: true });
        const idArchivo = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const plantillaSalida = path.join(TEMP_DIR, `${idArchivo}.%(ext)s`);

        try {
            await sock.readMessages([msg.key]);
            await sock.sendPresenceUpdate('composing', chatId);

            const argsCookies = await obtenerArgsCookiesIg();

            // 1. Revisar metadatos rápido (duración, tamaño estimado y título)
            const { stdout: infoRaw } = await execFileAsync(
                'yt-dlp',
                [
                    '--no-playlist',
                    '--no-warnings',
                    '--socket-timeout',
                    '15',
                    ...argsCookies,
                    '--print',
                    '%(duration)s\t%(filesize,filesize_approx)s\t%(title)s',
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
                    `El video dura *${Math.round(duracion)}s* y el límite es de *${MAX_DURATION_SEC}s* (${MAX_DURATION_SEC / 60} min).`,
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

            // 2. Descargar priorizando H.264 (avc) + AAC (mp4a) hasta 720p
            await execFileAsync(
                'yt-dlp',
                [
                    '--no-playlist',
                    '--socket-timeout',
                    '15',
                    ...argsCookies,
                    '--max-filesize',
                    `${MAX_SIZE_MB}M`,
                    '-f',
                    'bestvideo[height<=720][vcodec^=avc]+bestaudio[acodec^=mp4a]/best[height<=720][vcodec^=avc][acodec^=mp4a]/bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/best[height<=720][ext=mp4]/best[height<=720]/best',
                    '--merge-output-format',
                    'mp4',
                    '-o',
                    plantillaSalida,
                    url
                ],
                { timeout: 90_000, maxBuffer: 10 * 1024 * 1024 }
            );

            const archivos = await fs.readdir(TEMP_DIR);
            const archivoDescargado = archivos.find((f) => f.startsWith(`${idArchivo}.`));

            if (!archivoDescargado) {
                await sock.sendPresenceUpdate('paused', chatId);
                await safelyResponse(
                    sock,
                    msg,
                    `No se descargó el video de Instagram (puede ser una foto/carrusel, superar los *${MAX_SIZE_MB} MB* o requerir cuenta pública).`,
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
                await sock.sendPresenceUpdate('paused', chatId);
                await safelyResponse(
                    sock,
                    msg,
                    `El archivo pesa *${(stat.size / (1024 * 1024)).toFixed(1)} MB* y supera el límite de *${MAX_SIZE_MB} MB*.`,
                    true
                );
                return;
            }

            const titulo = (tituloRaw && tituloRaw !== 'NA' ? tituloRaw : 'Instagram Video').slice(0, 120);
            const bufferVideo = await fs.readFile(rutaFinal);
            await fs.unlink(rutaFinal).catch(() => {});

            await sock.sendPresenceUpdate('paused', chatId);
            await sock.sendMessage(
                chatId,
                {
                    video: bufferVideo,
                    mimetype: 'video/mp4',
                    caption: titulo
                },
                { quoted: msg }
            );
        } catch (error) {
            console.error('Error en comando ig:', error?.stderr || error);
            await sock.sendPresenceUpdate('paused', chatId);
            await safelyResponse(
                sock,
                msg,
                'No pude descargar ese enlace de Instagram. Revisa que sea público y tenga video.',
                true
            );
        } finally {
            try {
                const restos = await fs.readdir(TEMP_DIR);
                for (const nombre of restos) {
                    if (nombre.startsWith(`${idArchivo}`)) {
                        await fs.unlink(path.join(TEMP_DIR, nombre)).catch(() => {});
                    }
                }
            } catch {
                // ignorar
            }
        }
    }
};
