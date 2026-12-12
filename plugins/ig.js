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
import { ejecutarEnColaDescarga } from '#core/downloadQueue.js';
import {
    obtenerArgsCookies,
    ejecutarGalleryDl,
    enviarAlbumImagenes,
    clasificarErrorDescarga,
    manejarErrorDescarga
} from '#core/downloadErrors.js';

const execFileAsync = promisify(execFile);

const MAX_DURATION_SEC = 120; // 2 minutos
const MAX_SIZE_BYTES = 25 * 1024 * 1024; // ~25 MB
const MAX_SIZE_MB = Math.floor(MAX_SIZE_BYTES / (1024 * 1024));
const MAX_IMAGES = 5;
const TEMP_DIR = path.join(os.tmpdir(), 'neeko-ytdlp');

function extraerUrl(texto) {
    const match = texto.match(/https?:\/\/[^\s]+/i);
    return match ? match[0].replace(/[)>.,]+$/, '') : null;
}

function analizarUrlInstagram(urlStr) {
    try {
        const parsed = new URL(urlStr);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;

        const host = parsed.hostname.replace(/^www\.|^m\./i, '').toLowerCase();
        if (host !== 'instagram.com' && !host.endsWith('.instagram.com')) {
            return null;
        }

        const match = parsed.pathname.match(
            /^(?:\/(?!reel|reels|p|tv|stories|share\b)[^/]+)?\/(reel|reels|p|tv|stories|share\/(?:reel|p))\/([^/?#]+)/i
        );
        if (!match) return null;

        const tipoRuta = match[1].toLowerCase();
        const shortcode = match[2];
        let urlLimpia = urlStr;

        if (tipoRuta === 'stories') {
            urlLimpia = `https://www.instagram.com${parsed.pathname}`;
        } else if (!tipoRuta.startsWith('share/')) {
            urlLimpia = `https://www.instagram.com/${tipoRuta}/${shortcode}/`;
        }

        return {
            url: urlLimpia,
            tipoRuta,
            shortcode
        };
    } catch {
        return null;
    }
}

function esFallbackGalleryDlIg(error) {
    const detalle = `${error?.stderr || ''} ${error?.message || ''}`.toLowerCase();
    return (
        detalle.includes('there is no video in this post') ||
        detalle.includes('no video formats found') ||
        detalle.includes('unsupported url')
    );
}

async function enviarVideosNormalizadosIg(sock, chatId, msg, rutasBrutas, idArchivo, captionBase) {
    let enviados = 0;

    for (let i = 0; i < rutasBrutas.length; i++) {
        const rutaBruta = rutasBrutas[i];
        const rutaFinal = path.join(TEMP_DIR, `${idArchivo}_gdl_wa_${i}.mp4`);

        try {
            await asegurarVideoCompatibleWhatsApp(rutaBruta, rutaFinal);
            await fs.unlink(rutaBruta).catch(() => {});

            const stat = await fs.stat(rutaFinal);
            if (!stat.size || stat.size > MAX_SIZE_BYTES) {
                continue;
            }

            await sock.sendMessage(
                chatId,
                {
                    video: { url: rutaFinal },
                    mimetype: 'video/mp4',
                    ...(enviados === 0 && captionBase ? { caption: captionBase } : {})
                },
                {
                    ...(enviados === 0 ? { quoted: msg } : {}),
                    mediaUploadTimeoutMs: 180_000
                }
            );
            enviados++;
        } finally {
            await fs.unlink(rutaBruta).catch(() => {});
            await fs.unlink(rutaFinal).catch(() => {});
        }
    }

    return enviados;
}

async function descargarYEnviarConGalleryDl({ sock, msg, chatId, url, shortcode, idArchivo }) {
    const gdl = await ejecutarGalleryDl(url, {
        plataforma: 'ig',
        prefix: 'ig_gdl',
        maxItems: MAX_IMAGES,
        maxSizeMb: MAX_SIZE_MB,
        timeoutMs: 90_000
    });

    const totalItems = gdl.imagenes.length + gdl.videos.length;
    console.log(
        `[IG] gallery-dl ${shortcode}: ${gdl.imagenes.length} fotos, ${gdl.videos.length} videos.`
    );

    const notaLimite =
        totalItems >= MAX_IMAGES
            ? `\n\n_Nota: Neeko muestra hasta ${MAX_IMAGES} elementos por publicación._`
            : '';
    const caption = `${(gdl.caption || 'Publicación de Instagram').slice(0, 900)}${notaLimite}`;

    await actualizarPresenciaSegura(sock, chatId, 'paused');

    if (gdl.imagenes.length > 0) {
        await enviarAlbumImagenes(sock, chatId, msg, gdl.imagenes, caption);
    }

    if (gdl.videos.length > 0) {
        const enviados = await enviarVideosNormalizadosIg(
            sock,
            chatId,
            msg,
            gdl.videos,
            idArchivo,
            gdl.imagenes.length === 0 ? caption : ''
        );

        if (gdl.imagenes.length === 0 && enviados === 0) {
            await safelyResponse(
                sock,
                msg,
                `El video de la publicación supera el límite de *${MAX_SIZE_MB} MB*.`,
                true
            );
        }
    }
}

export const igCmd = {
    name: 'ig',
    triggers: ['!ig', '!insta', '!reel'],
    cooldown: 10 * 1000,
    onlyAuthorized: false,
    onlyGroup: false,
    onlyPrivate: false,

    async execute(ctx) {
        const { sock, msg, chatId, rawText } = ctx;
        const urlRaw = extraerUrl(rawText);
        const infoUrl = urlRaw ? analizarUrlInstagram(urlRaw) : null;

        if (!infoUrl) {
            await safelyResponse(
                sock,
                msg,
                'Envía un enlace de Instagram válido. Ejemplo: *!ig https://www.instagram.com/reel/...*',
                true
            );
            return;
        }

        const { url, tipoRuta, shortcode } = infoUrl;
        const idArchivo = `ig_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const plantillaSalida = path.join(TEMP_DIR, `${idArchivo}.%(ext)s`);

        try {
            await marcarLeidoSeguro(sock, msg);

            await ejecutarEnColaDescarga(async () => {
                await fs.mkdir(TEMP_DIR, { recursive: true });
                await actualizarPresenciaSegura(sock, chatId, 'composing');

                // Los posts (/p/) suelen ser fotos o carruseles: gallery-dl los resuelve en una sola llamada
                if (tipoRuta === 'p' || tipoRuta === 'share/p') {
                    try {
                        await descargarYEnviarConGalleryDl({
                            sock,
                            msg,
                            chatId,
                            url,
                            shortcode,
                            idArchivo
                        });
                        return;
                    } catch (errGdl) {
                        const { tipo } = clasificarErrorDescarga(errGdl);
                        if (
                            tipo === 'auth_requerida' ||
                            tipo === 'no_disponible' ||
                            tipo === 'rate_limit' ||
                            tipo === 'geo_bloqueo'
                        ) {
                            throw errGdl;
                        }
                        // Si falló por otra razón en /p/, intentar respaldo con yt-dlp
                    }
                }

                const argsCookies = await obtenerArgsCookies('ig');
                let infoRaw = '';

                try {
                    const resMeta = await execFileAsync(
                        'yt-dlp',
                        [
                            '--no-playlist',
                            '--no-warnings',
                            '--socket-timeout',
                            '30',
                            ...argsCookies,
                            '--print',
                            '%(duration)s\t%(filesize,filesize_approx)s\t%(title)s',
                            url
                        ],
                        { timeout: 60_000, maxBuffer: 10 * 1024 * 1024 }
                    );
                    infoRaw = resMeta.stdout || '';
                } catch (errMeta) {
                    if (esFallbackGalleryDlIg(errMeta)) {
                        await descargarYEnviarConGalleryDl({
                            sock,
                            msg,
                            chatId,
                            url,
                            shortcode,
                            idArchivo
                        });
                        return;
                    }

                    throw errMeta;
                }

                const lineaMeta = infoRaw.trim().split('\n').pop() || '';
                const [durRaw = '', sizeRaw = '', tituloRaw = ''] = lineaMeta.split('\t');

                const duracion = Number(durRaw);
                if (Number.isFinite(duracion) && duracion > MAX_DURATION_SEC) {
                    await actualizarPresenciaSegura(sock, chatId, 'paused');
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
                    await actualizarPresenciaSegura(sock, chatId, 'paused');
                    await safelyResponse(
                        sock,
                        msg,
                        `El video pesa aprox. *${mb} MB* y el límite es de *${MAX_SIZE_MB} MB*.`,
                        true
                    );
                    return;
                }

                await execFileAsync(
                    'yt-dlp',
                    [
                        '--no-playlist',
                        '--socket-timeout',
                        '30',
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
                const archivoDescargado = archivos.find(
                    (f) => f.startsWith(`${idArchivo}.`) && !f.includes('_wa.')
                );

                if (!archivoDescargado) {
                    await actualizarPresenciaSegura(sock, chatId, 'paused');
                    await safelyResponse(
                        sock,
                        msg,
                        `No se descargó el video de Instagram (puede superar los *${MAX_SIZE_MB} MB* o requerir sesión).`,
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
                        `El archivo pesa *${(stat.size / (1024 * 1024)).toFixed(1)} MB* y supera el límite de *${MAX_SIZE_MB} MB*.`,
                        true
                    );
                    return;
                }

                const titulo = (tituloRaw && tituloRaw !== 'NA' ? tituloRaw : 'Instagram Video').slice(0, 120);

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
            await manejarErrorDescarga(sock, msg, error, {
                plataforma: 'ig',
                contextoLog: 'ig'
            });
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