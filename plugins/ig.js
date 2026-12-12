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
    construirHeaderCookie,
    extraerValorCookie,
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

function analizarUrlInstagram(urlStr) {
    try {
        const parsed = new URL(urlStr);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;

        const host = parsed.hostname.replace(/^www\.|^m\./i, '').toLowerCase();
        if (host !== 'instagram.com' && !host.endsWith('.instagram.com')) {
            return null;
        }

        const match = parsed.pathname.match(/^\/(?:reel|reels|p|tv|share\/(?:reel|p))\/([^/?#]+)/i);
        if (!match) return null;

        return {
            url: urlStr,
            shortcode: match[1]
        };
    } catch {
        return null;
    }
}

function shortcodeToMediaId(shortcode) {
    if (!shortcode || typeof shortcode !== 'string') return null;
    const limpio = shortcode.slice(0, 11);
    const alfabeto = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    let id = 0n;

    for (const ch of limpio) {
        const idx = alfabeto.indexOf(ch);
        if (idx === -1) return null;
        id = id * 64n + BigInt(idx);
    }

    return id > 0n ? id.toString() : null;
}

function esErrorSinVideoIg(error) {
    const detalle = `${error?.stderr || ''} ${error?.message || ''}`.toLowerCase();
    return (
        detalle.includes('there is no video in this post') ||
        detalle.includes('no video formats found')
    );
}

function extraerMejorCandidatoIg(item) {
    const candidatos = item?.image_versions2?.candidates;
    if (!Array.isArray(candidatos) || candidatos.length === 0) return null;

    const ordenados = [...candidatos].sort(
        (a, b) => (b.width || 0) * (b.height || 0) - (a.width || 0) * (a.height || 0)
    );
    return ordenados[0]?.url || null;
}

function extraerMediaDeItemIg(item) {
    if (!item || typeof item !== 'object') return null;

    const caption =
        item?.caption?.text ||
        item?.edge_media_to_caption?.edges?.[0]?.node?.text ||
        '';

    if (Array.isArray(item.carousel_media) && item.carousel_media.length > 0) {
        const urls = item.carousel_media
            .map((slide) => extraerMejorCandidatoIg(slide) || slide?.display_url)
            .filter(Boolean);
        if (urls.length > 0) {
            return { imagenes: [...new Set(urls)], caption };
        }
    }

    if (Array.isArray(item?.edge_sidecar_to_children?.edges) && item.edge_sidecar_to_children.edges.length > 0) {
        const urls = item.edge_sidecar_to_children.edges
            .map((e) => e?.node?.display_url)
            .filter(Boolean);
        if (urls.length > 0) {
            return { imagenes: [...new Set(urls)], caption };
        }
    }

    const unica = extraerMejorCandidatoIg(item) || item.display_url;
    if (unica) {
        return { imagenes: [unica], caption };
    }

    return null;
}

function buscarItemMediaEnJsonIg(nodo, shortcodeObjetivo, visitados = new Set()) {
    if (!nodo || typeof nodo !== 'object') return null;
    if (visitados.has(nodo)) return null;
    visitados.add(nodo);

    if (
        (Array.isArray(nodo.carousel_media) && nodo.carousel_media.length > 0) ||
        (nodo.image_versions2?.candidates && (!shortcodeObjetivo || nodo.code === shortcodeObjetivo))
    ) {
        const extraido = extraerMediaDeItemIg(nodo);
        if (extraido) return extraido;
    }

    if (Array.isArray(nodo)) {
        for (const el of nodo) {
            const hallado = buscarItemMediaEnJsonIg(el, shortcodeObjetivo, visitados);
            if (hallado) return hallado;
        }
        return null;
    }

    for (const val of Object.values(nodo)) {
        if (val && typeof val === 'object') {
            const hallado = buscarItemMediaEnJsonIg(val, shortcodeObjetivo, visitados);
            if (hallado) return hallado;
        }
    }

    return null;
}

async function obtenerImagenesPostInstagram(shortcode, urlPost) {
    const cookieHeader = await construirHeaderCookie('ig', ['instagram.com']);
    const csrfToken = await extraerValorCookie('ig', 'csrftoken', ['instagram.com']);
    const mediaId = shortcodeToMediaId(shortcode);

    const headersBase = {
        'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
        Referer: `https://www.instagram.com/p/${shortcode}/`,
        ...(cookieHeader ? { Cookie: cookieHeader } : {})
    };

    // 1. Endpoint privado web /api/v1/media/{mediaId}/info/ usando cookies y csrftoken
    if (mediaId) {
        try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 15_000);

            const resApi = await fetch(`https://www.instagram.com/api/v1/media/${mediaId}/info/`, {
                signal: controller.signal,
                headers: {
                    ...headersBase,
                    Accept: 'application/json',
                    'X-IG-App-ID': '936619743392459',
                    'X-Requested-With': 'XMLHttpRequest',
                    ...(csrfToken ? { 'X-CSRFToken': csrfToken } : {})
                }
            });
            clearTimeout(timer);

            if (resApi.ok) {
                const json = await resApi.json();
                const item = json?.items?.[0];
                const extraido = extraerMediaDeItemIg(item);
                if (extraido) {
                    return extraido;
                }
            }
        } catch {
            // Continuar con respaldo HTML
        }
    }

    // 2. Respaldo HTML: parsear bloques <script type="application/json" ... data-sjs>
    try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 18_000);

        const resHtml = await fetch(urlPost, {
            signal: controller.signal,
            redirect: 'follow',
            headers: {
                ...headersBase,
                Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
            }
        });
        clearTimeout(timer);

        if (!resHtml.ok) return null;
        const html = await resHtml.text();

        const scriptRegex = /<script[^>]+type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/gi;
        let match;
        while ((match = scriptRegex.exec(html)) !== null) {
            const contenido = match[1]?.trim();
            if (!contenido || !contenido.includes('image_versions2')) continue;

            try {
                const parsed = JSON.parse(contenido);
                const hallado = buscarItemMediaEnJsonIg(parsed, shortcode);
                if (hallado) {
                    return hallado;
                }
            } catch {
                // Ignorar bloque JSON no válido
            }
        }

        // 3. Último recurso: og:image (si no es el logo genérico de Instagram)
        const ogMatch = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i);
        if (ogMatch?.[1] && !ogMatch[1].includes('static.cdninstagram.com')) {
            return {
                imagenes: [ogMatch[1].replace(/&amp;/g, '&')],
                caption: ''
            };
        }
    } catch {
        // Ignorar
    }

    return null;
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

        const { url, shortcode } = infoUrl;
        const idArchivo = `ig_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const plantillaSalida = path.join(TEMP_DIR, `${idArchivo}.%(ext)s`);

        try {
            await marcarLeidoSeguro(sock, msg);

            await ejecutarEnColaDescarga(async () => {
                await fs.mkdir(TEMP_DIR, { recursive: true });
                await actualizarPresenciaSegura(sock, chatId, 'composing');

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
                    if (esErrorSinVideoIg(errMeta)) {
                        const packFotos = await obtenerImagenesPostInstagram(shortcode, url);
                        if (packFotos && packFotos.imagenes.length > 0) {
                            const seleccion = packFotos.imagenes.slice(0, MAX_IMAGES);
                            const descargadas = [];

                            for (const imgUrl of seleccion) {
                                const imgData = await descargarImagenBuffer(imgUrl);
                                if (imgData) descargadas.push(imgData);
                            }

                            if (descargadas.length > 0) {
                                const notaExtra =
                                    packFotos.imagenes.length > MAX_IMAGES
                                        ? `\n\n_Nota: Esta publicación tiene ${packFotos.imagenes.length} imágenes; Neeko envió las primeras ${MAX_IMAGES}._`
                                        : '';
                                const caption = `${(packFotos.caption || 'Imagen de Instagram').slice(0, 900)}${notaExtra}`;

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
                const archivoDescargado = archivos.find((f) => f.startsWith(`${idArchivo}.`));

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