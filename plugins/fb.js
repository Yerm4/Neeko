import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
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
    construirHeaderCookie,
    descargarImagenBuffer,
    enviarAlbumImagenes,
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

function esUrlFacebookValida(urlStr) {
    try {
        const parsed = new URL(urlStr);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;

        const host = parsed.hostname.replace(/^www\.|^m\.|^web\.|^mbasic\./i, '').toLowerCase();
        if (host === 'fb.watch') {
            return parsed.pathname.length > 1;
        }
        if (host !== 'facebook.com' && !host.endsWith('.facebook.com') && host !== 'fb.com') {
            return false;
        }

        return parsed.pathname.length > 1 || parsed.search.length > 1;
    } catch {
        return false;
    }
}

function esUrlExclusivaDeVideoFb(urlStr) {
    return /\/(?:share\/(?:v|r)|reel|watch|videos)\b|fb\.watch/i.test(urlStr);
}

function esErrorFallbackFb(error) {
    const detalle = `${error?.stderr || ''} ${error?.message || ''}`.toLowerCase();
    return (
        detalle.includes('no video found') ||
        detalle.includes('no video formats found') ||
        detalle.includes('cannot parse data') ||
        detalle.includes('unsupported url')
    );
}

function decodificarUrlJsonFb(raw) {
    return raw
        .replace(/\\u0026/g, '&')
        .replace(/\\\//g, '/')
        .replace(/&amp;/g, '&');
}

function normalizarUrlVideoFb(urlStr) {
    try {
        const u = new URL(urlStr);
        const matchReel = u.pathname.match(/\/reel\/(\d+)/i);
        if (matchReel) {
            return `https://www.facebook.com/reel/${matchReel[1]}/`;
        }
        const matchVideo = u.pathname.match(/\/videos\/(\d+)/i);
        if (matchVideo) {
            return `https://www.facebook.com/watch/?v=${matchVideo[1]}`;
        }
        const vParam = u.searchParams.get('v');
        if (vParam && /^\d+$/.test(vParam)) {
            return `https://www.facebook.com/watch/?v=${vParam}`;
        }
    } catch {
        // Ignorar
    }
    return urlStr;
}

async function resolverEnlaceCompartidoFb(urlOriginal) {
    if (!/\/share\/|fb\.watch/i.test(urlOriginal)) {
        return normalizarUrlVideoFb(urlOriginal);
    }

    const cookieHeader = await construirHeaderCookie('fb', ['facebook.com']);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);

    try {
        const res = await fetch(urlOriginal, {
            signal: controller.signal,
            redirect: 'follow',
            headers: {
                'User-Agent':
                    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
                ...(cookieHeader ? { Cookie: cookieHeader } : {})
            }
        });

        const urlFinal = res.url || urlOriginal;
        if (urlFinal.includes('/checkpoint/') || urlFinal.includes('/login')) {
            return urlOriginal;
        }

        if (urlFinal !== urlOriginal) {
            return normalizarUrlVideoFb(urlFinal);
        }

        const html = await res.text();
        const ogUrlMatch = html.match(/<meta[^>]+property=["']og:url["'][^>]+content=["']([^"']+)["']/i);
        if (ogUrlMatch?.[1]) {
            const ogUrl = ogUrlMatch[1].replace(/&amp;/g, '&');
            return normalizarUrlVideoFb(ogUrl);
        }

        return urlOriginal;
    } catch {
        return urlOriginal;
    } finally {
        clearTimeout(timer);
    }
}

function buscarUrlVideoEnHtml(html) {
    const clavesVideo = [
        'browser_native_hd_url',
        'playable_url_quality_hd',
        'hd_src_no_ratelimit',
        'hd_src',
        'progressive_url',
        'browser_native_sd_url',
        'playable_url',
        'sd_src_no_ratelimit',
        'sd_src'
    ];

    for (const clave of clavesVideo) {
        const regex = new RegExp(`"${clave}"\\s*:\\s*"(https:[^"]+)"`, 'gi');
        for (const m of html.matchAll(regex)) {
            if (!m?.[1]) continue;
            const videoUrl = decodificarUrlJsonFb(m[1]);
            if (videoUrl.includes('fbcdn.net') || videoUrl.includes('.mp4')) {
                return videoUrl;
            }
        }
    }

    const redirectMatch = html.match(/\/video_redirect\/\?src=([^"'&]+)/i);
    if (redirectMatch?.[1]) {
        try {
            const decoded = decodeURIComponent(redirectMatch[1]);
            if (decoded.startsWith('http')) {
                return decoded;
            }
        } catch {
            // Ignorar
        }
    }

    return null;
}

async function extraerMediaDesdeHtmlFacebook(urlPost, soloVideo = false) {
    const cookieHeader = await construirHeaderCookie('fb', ['facebook.com']);
    const variantesUrl = [
        urlPost,
        urlPost.replace(/^https:\/\/(?:www\.)?facebook\.com/i, 'https://m.facebook.com')
    ];

    let htmlPrincipal = '';
    let titulo = 'Publicación de Facebook';

    for (const candidatoUrl of [...new Set(variantesUrl)]) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 20_000);

        try {
            const isMobile = candidatoUrl.includes('m.facebook.com');
            const res = await fetch(candidatoUrl, {
                signal: controller.signal,
                redirect: 'follow',
                headers: {
                    'User-Agent': isMobile
                        ? 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'
                        : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                    'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
                    'Sec-Fetch-Dest': 'document',
                    'Sec-Fetch-Mode': 'navigate',
                    'Sec-Fetch-Site': 'none',
                    ...(cookieHeader ? { Cookie: cookieHeader } : {})
                }
            });

            if (!res.ok) continue;
            const urlFinal = res.url || candidatoUrl;
            const html = await res.text();

            if (
                urlFinal.includes('/checkpoint/') ||
                html.includes('checkpoint_interstitial') ||
                html.includes('id="login_form"')
            ) {
                const errAuth = new Error('Facebook checkpoint or login required');
                errAuth.neekoTipo = 'auth_requerida';
                throw errAuth;
            }

            if (!htmlPrincipal) {
                htmlPrincipal = html;
                const tituloMatch = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i);
                if (tituloMatch?.[1]) {
                    titulo = tituloMatch[1].replace(/&amp;/g, '&').trim();
                }
            }

            const videoUrl = buscarUrlVideoEnHtml(html);
            if (videoUrl) {
                return {
                    tipo: 'video',
                    videoUrl,
                    titulo
                };
            }
        } catch (e) {
            if (e?.neekoTipo === 'auth_requerida') throw e;
        } finally {
            clearTimeout(timer);
        }
    }

    if (soloVideo || !htmlPrincipal) {
        return null;
    }

    const candidatos = [];
    for (const m of htmlPrincipal.matchAll(/"photo_image"\s*:\s*\{\s*"uri"\s*:\s*"(https:[^"]+scontent[^"]+)"/g)) {
        candidatos.push(decodificarUrlJsonFb(m[1]));
    }

    if (candidatos.length === 0) {
        const ogMatch = htmlPrincipal.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i);
        if (ogMatch?.[1] && ogMatch[1].includes('scontent')) {
            candidatos.push(ogMatch[1].replace(/&amp;/g, '&'));
        }
    }

    const filtradas = [];
    const vistas = new Set();
    for (const u of candidatos) {
        if (/\/(s|p)(?:32|36|40|48|50|60|72|80)x\d+\//i.test(u)) continue;
        if (u.includes('cp0') || u.includes('emoji.php')) continue;

        const claveBase = u.split('?')[0];
        if (vistas.has(claveBase)) continue;
        vistas.add(claveBase);
        filtradas.push(u);
    }

    if (filtradas.length > 0) {
        return {
            tipo: 'imagenes',
            imagenes: filtradas,
            titulo
        };
    }

    return null;
}

async function descargarVideoDirectoFb(videoUrl, rutaDestino) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45_000);

    try {
        const res = await fetch(videoUrl, {
            signal: controller.signal,
            headers: {
                'User-Agent':
                    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                Referer: 'https://www.facebook.com/'
            }
        });

        if (!res.ok || !res.body) return false;

        const contentLength = Number(res.headers.get('content-length'));
        if (Number.isFinite(contentLength) && contentLength > MAX_SIZE_BYTES) {
            controller.abort();
            return false;
        }

        let descargados = 0;
        const limitador = new Transform({
            transform(chunk, _encoding, callback) {
                descargados += chunk.length;
                if (descargados > MAX_SIZE_BYTES) {
                    callback(new Error('MAX_SIZE_EXCEEDED'));
                    return;
                }
                callback(null, chunk);
            }
        });

        await pipeline(Readable.fromWeb(res.body), limitador, createWriteStream(rutaDestino));
        return descargados > 0;
    } catch {
        await fs.unlink(rutaDestino).catch(() => {});
        return false;
    } finally {
        clearTimeout(timer);
    }
}

export const fbCmd = {
    name: 'fb',
    triggers: ['!fb', '!facebook'],
    cooldown: 10 * 1000,
    onlyAuthorized: false,
    onlyGroup: false,
    onlyPrivate: false,

    async execute(ctx) {
        const { sock, msg, chatId, rawText } = ctx;
        const urlInicial = extraerUrl(rawText);

        if (!urlInicial || !esUrlFacebookValida(urlInicial)) {
            await safelyResponse(
                sock,
                msg,
                'Envía un enlace de Facebook válido. Ejemplo: *!fb https://www.facebook.com/reel/...*',
                true
            );
            return;
        }

        const idArchivo = `fb_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const plantillaSalida = path.join(TEMP_DIR, `${idArchivo}.%(ext)s`);

        try {
            await marcarLeidoSeguro(sock, msg);

            await ejecutarEnColaDescarga(async () => {
                await fs.mkdir(TEMP_DIR, { recursive: true });
                await actualizarPresenciaSegura(sock, chatId, 'composing');

                const url = await resolverEnlaceCompartidoFb(urlInicial);
                const soloVideo = esUrlExclusivaDeVideoFb(urlInicial) || esUrlExclusivaDeVideoFb(url);
                const argsCookies = await obtenerArgsCookies('fb');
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
                    if (esErrorFallbackFb(errMeta)) {
                        const mediaHtml = await extraerMediaDesdeHtmlFacebook(url, soloVideo);

                        if (mediaHtml?.tipo === 'video') {
                            const rutaBruta = path.join(TEMP_DIR, `${idArchivo}_direct.mp4`);
                            const rutaFinal = path.join(TEMP_DIR, `${idArchivo}_wa.mp4`);
                            const bajado = await descargarVideoDirectoFb(mediaHtml.videoUrl, rutaBruta);

                            if (bajado) {
                                await asegurarVideoCompatibleWhatsApp(rutaBruta, rutaFinal);
                                await fs.unlink(rutaBruta).catch(() => {});

                                const stat = await fs.stat(rutaFinal);
                                if (stat.size > 0 && stat.size <= MAX_SIZE_BYTES) {
                                    await actualizarPresenciaSegura(sock, chatId, 'paused');
                                    await sock.sendMessage(
                                        chatId,
                                        {
                                            video: { url: rutaFinal },
                                            mimetype: 'video/mp4',
                                            caption: mediaHtml.titulo.slice(0, 120)
                                        },
                                        {
                                            quoted: msg,
                                            mediaUploadTimeoutMs: 180_000
                                        }
                                    );
                                    return;
                                }
                            }
                        }

                        if (!soloVideo && mediaHtml?.tipo === 'imagenes' && mediaHtml.imagenes.length > 0) {
                            const seleccion = mediaHtml.imagenes.slice(0, MAX_IMAGES);
                            const descargadas = [];

                            for (const imgUrl of seleccion) {
                                const imgData = await descargarImagenBuffer(imgUrl);
                                if (imgData) descargadas.push(imgData);
                            }

                            if (descargadas.length > 0) {
                                const notaExtra =
                                    mediaHtml.imagenes.length > MAX_IMAGES
                                        ? `\n\n_Nota: Esta publicación tiene ${mediaHtml.imagenes.length} imágenes; Neeko envió las primeras ${MAX_IMAGES}._`
                                        : '';
                                const caption = `${mediaHtml.titulo.slice(0, 900)}${notaExtra}`;

                                await actualizarPresenciaSegura(sock, chatId, 'paused');
                                await enviarAlbumImagenes(sock, chatId, msg, descargadas, caption);
                                return;
                            }
                        }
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
                        'No se descargó el video de Facebook (puede ser una publicación privada o superar el límite de peso).',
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

                const titulo = (tituloRaw && tituloRaw !== 'NA' ? tituloRaw : 'Facebook Video').slice(0, 120);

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
                plataforma: 'fb',
                contextoLog: 'fb'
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