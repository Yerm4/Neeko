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
    descargarImagenBuffer,
    ejecutarGalleryDl,
    enviarAlbumImagenes,
    manejarErrorDescarga
} from '#core/downloadErrors.js';

const execFileAsync = promisify(execFile);

const MAX_DURATION_SEC = 150; // 2.5 minutos
const MAX_SIZE_BYTES = 25 * 1024 * 1024; // ~25 MB
const MAX_SIZE_MB = Math.floor(MAX_SIZE_BYTES / (1024 * 1024));
const MAX_IMAGES = 5;
const TEMP_DIR = path.join(os.tmpdir(), 'neeko-ytdlp');

function extraerUrl(texto) {
    const match = texto.match(/https?:\/\/[^\s]+/i);
    return match ? match[0].replace(/[)>.,]+$/, '') : null;
}

function analizarUrlX(urlStr) {
    try {
        const parsed = new URL(urlStr);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;

        const host = parsed.hostname.replace(/^www\.|^mobile\./i, '').toLowerCase();
        if (host !== 'x.com' && host !== 'twitter.com') return null;

        const match = parsed.pathname.match(/^\/[^/]+\/status\/(\d+)/i);
        if (!match) return null;

        return {
            url: urlStr,
            tweetId: match[1]
        };
    } catch {
        return null;
    }
}

function limpiarTextoTweet(texto) {
    if (!texto || typeof texto !== 'string') return '';
    return texto.replace(/https?:\/\/t\.co\/\w+/gi, '').trim();
}

function optimizarUrlImagenTwitter(rawUrl) {
    try {
        const u = new URL(rawUrl);
        if (u.hostname === 'pbs.twimg.com' && u.pathname.startsWith('/media/')) {
            u.searchParams.set('name', 'orig');
            return u.toString();
        }
    } catch {
        // ignorar
    }
    return rawUrl;
}

async function fetchJsonConTimeout(url, timeoutMs = 10_000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url, {
            signal: controller.signal,
            headers: {
                'User-Agent': 'Mozilla/5.0 (compatible; NeekoBot/1.0)',
                Accept: 'application/json'
            }
        });
        if (!res.ok) return null;
        return await res.json();
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

async function inspeccionarTweet(tweetId) {
    const fxData = await fetchJsonConTimeout(`https://api.fxtwitter.com/status/${tweetId}`);
    const tweet = fxData?.tweet;

    if (tweet) {
        const videosPrincipales = tweet.media?.videos?.length || 0;
        const videosCitados = tweet.quote?.media?.videos?.length || 0;
        const totalVideos = videosPrincipales > 0 ? videosPrincipales : videosCitados;

        const fotosPrincipales = (tweet.media?.photos || [])
            .map((p) => p?.url)
            .filter(Boolean);

        if (fotosPrincipales.length > 0) {
            return {
                imagenes: fotosPrincipales.slice(0, MAX_IMAGES),
                totalImagenes: fotosPrincipales.length,
                totalVideos,
                texto: limpiarTextoTweet(tweet.text)
            };
        }

        if (!videosPrincipales && tweet.quote) {
            const fotosCitadas = (tweet.quote.media?.photos || [])
                .map((p) => p?.url)
                .filter(Boolean);

            if (fotosCitadas.length > 0) {
                const textoPrincipal = limpiarTextoTweet(tweet.text);
                const textoCitado = limpiarTextoTweet(tweet.quote.text);
                return {
                    imagenes: fotosCitadas.slice(0, MAX_IMAGES),
                    totalImagenes: fotosCitadas.length,
                    totalVideos: 0,
                    texto: textoPrincipal || textoCitado
                };
            }
        }

        return {
            imagenes: [],
            totalImagenes: 0,
            totalVideos,
            texto: limpiarTextoTweet(tweet.text)
        };
    }

    const token = ((Number(tweetId) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
    const synData = await fetchJsonConTimeout(
        `https://cdn.syndication.twimg.com/tweet-result?id=${tweetId}&token=${token}`
    );

    if (!synData) {
        return { imagenes: [], totalImagenes: 0, totalVideos: 0, texto: '' };
    }

    const mediaPrincipal = synData.mediaDetails || [];
    const videosSyn = mediaPrincipal.filter(
        (m) => m?.type === 'video' || m?.type === 'animated_gif'
    );
    const fotosSyn = mediaPrincipal
        .filter((m) => m?.type === 'photo' && m?.media_url_https)
        .map((m) => m.media_url_https);

    if (fotosSyn.length > 0) {
        return {
            imagenes: fotosSyn.slice(0, MAX_IMAGES),
            totalImagenes: fotosSyn.length,
            totalVideos: videosSyn.length,
            texto: limpiarTextoTweet(synData.text)
        };
    }

    const mediaCitada = synData.quoted_tweet?.mediaDetails || [];
    const videosCitadosSyn = mediaCitada.filter(
        (m) => m?.type === 'video' || m?.type === 'animated_gif'
    );

    if (videosSyn.length === 0 && synData.quoted_tweet) {
        const fotosCitadasSyn = mediaCitada
            .filter((m) => m?.type === 'photo' && m?.media_url_https)
            .map((m) => m.media_url_https);

        if (fotosCitadasSyn.length > 0) {
            const textoPrincipal = limpiarTextoTweet(synData.text);
            const textoCitado = limpiarTextoTweet(synData.quoted_tweet.text);
            return {
                imagenes: fotosCitadasSyn.slice(0, MAX_IMAGES),
                totalImagenes: fotosCitadasSyn.length,
                totalVideos: 0,
                texto: textoPrincipal || textoCitado
            };
        }
    }

    return {
        imagenes: [],
        totalImagenes: 0,
        totalVideos: videosSyn.length || videosCitadosSyn.length,
        texto: limpiarTextoTweet(synData.text)
    };
}

async function descargarFotoTwitter(rawUrl) {
    const candidatos = [...new Set([optimizarUrlImagenTwitter(rawUrl), rawUrl])];
    for (const url of candidatos) {
        const imgData = await descargarImagenBuffer(url, {
            headers: {
                'User-Agent':
                    'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36'
            }
        });
        if (imgData) return imgData;
    }
    return null;
}

export const twitterCmd = {
    name: 'x',
    triggers: ['!x', '!tw', '!twitter'],
    cooldown: 10 * 1000,
    onlyAuthorized: false,
    onlyGroup: false,
    onlyPrivate: false,

    async execute(ctx) {
        const { sock, msg, chatId, rawText } = ctx;
        const urlRaw = extraerUrl(rawText);
        const infoUrl = urlRaw ? analizarUrlX(urlRaw) : null;

        if (!infoUrl) {
            await safelyResponse(
                sock,
                msg,
                'Envía un enlace válido de X (Twitter). Ejemplo: *!x https://x.com/usuario/status/123456789*',
                true
            );
            return;
        }

        const { url, tweetId } = infoUrl;
        const idArchivo = `x_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const plantillaSalida = path.join(TEMP_DIR, `${idArchivo}.%(ext)s`);

        try {
            await marcarLeidoSeguro(sock, msg);
            await actualizarPresenciaSegura(sock, chatId, 'composing');

            const metaTweet = await inspeccionarTweet(tweetId);

            // 1. Fotos públicas: ligeras y sin ffmpeg, salen directo en álbum
            if (metaTweet.imagenes.length > 0) {
                const descargadas = [];
                for (const imgUrl of metaTweet.imagenes) {
                    const imgData = await descargarFotoTwitter(imgUrl);
                    if (imgData) descargadas.push(imgData);
                }

                if (descargadas.length > 0) {
                    const notaExtra =
                        metaTweet.totalImagenes > MAX_IMAGES
                            ? `\n\n_Nota: Este tweet tiene ${metaTweet.totalImagenes} imágenes; Neeko envió las primeras ${MAX_IMAGES}._`
                            : '';
                    const caption = `${(metaTweet.texto || 'Imagen de X').slice(0, 900)}${notaExtra}`;

                    await actualizarPresenciaSegura(sock, chatId, 'paused');
                    await enviarAlbumImagenes(sock, chatId, msg, descargadas, caption);
                    return;
                }
            }

            // 2. Cola global: respaldo gallery-dl para tweets protegidos/+18 o descarga de video con yt-dlp
            await ejecutarEnColaDescarga(async () => {
                await fs.mkdir(TEMP_DIR, { recursive: true });
                const cookiesArgs = await obtenerArgsCookies('x');

                // Si fxtwitter/syndication no devolvieron media (p. ej. +18/NSFW), intentar gallery-dl con cookies
                if (metaTweet.imagenes.length === 0 && metaTweet.totalVideos === 0) {
                    try {
                        const gdl = await ejecutarGalleryDl(url, {
                            plataforma: 'x',
                            prefix: 'x_gdl',
                            maxItems: MAX_IMAGES,
                            maxSizeMb: MAX_SIZE_MB,
                            timeoutMs: 60_000
                        });

                        if (gdl.imagenes.length > 0) {
                            for (const vidPath of gdl.videos) {
                                await fs.unlink(vidPath).catch(() => {});
                            }
                            const caption = (limpiarTextoTweet(gdl.caption) || 'Imagen de X').slice(0, 900);
                            await actualizarPresenciaSegura(sock, chatId, 'paused');
                            await enviarAlbumImagenes(sock, chatId, msg, gdl.imagenes, caption);
                            return;
                        }

                        if (gdl.videos.length > 0) {
                            const rutaBruta = gdl.videos[0];
                            for (const extraVid of gdl.videos.slice(1)) {
                                await fs.unlink(extraVid).catch(() => {});
                            }

                            const rutaNorm = path.join(TEMP_DIR, `${idArchivo}_wa.mp4`);
                            try {
                                const { hasAudio } = await asegurarVideoCompatibleWhatsApp(
                                    rutaBruta,
                                    rutaNorm
                                );
                                await fs.unlink(rutaBruta).catch(() => {});
                                const statVid = await fs.stat(rutaNorm);

                                if (statVid.size > 0 && statVid.size <= MAX_SIZE_BYTES) {
                                    const esGif = !hasAudio;
                                    const caption = (
                                        limpiarTextoTweet(gdl.caption) ||
                                        (esGif ? 'GIF de X' : 'Video de X')
                                    ).slice(0, 120);

                                    await actualizarPresenciaSegura(sock, chatId, 'paused');
                                    await sock.sendMessage(
                                        chatId,
                                        {
                                            video: { url: rutaNorm },
                                            mimetype: 'video/mp4',
                                            gifPlayback: esGif,
                                            caption
                                        },
                                        {
                                            quoted: msg,
                                            mediaUploadTimeoutMs: 180_000
                                        }
                                    );
                                    return;
                                }
                            } finally {
                                await fs.unlink(rutaBruta).catch(() => {});
                            }
                        }
                    } catch (gdlErr) {
                        if (gdlErr?.code !== 'ENOENT') {
                            console.warn('[X] Respaldo gallery-dl sin resultados:', gdlErr?.message || gdlErr);
                        }
                    }
                }

                const { stdout: infoRaw } = await execFileAsync(
                    'yt-dlp',
                    [
                        ...cookiesArgs,
                        '--playlist-items',
                        '1',
                        '--no-warnings',
                        '--socket-timeout',
                        '30',
                        '--print',
                        '%(duration)s\t%(filesize,filesize_approx)s\t%(title)s',
                        url
                    ],
                    { timeout: 60_000, maxBuffer: 10 * 1024 * 1024 }
                );

                const lineaMeta = (infoRaw || '').trim().split('\n').pop() || '';
                const [durRaw = '', sizeRaw = '', tituloRaw = ''] = lineaMeta.split('\t');

                const duracion = Number(durRaw);
                if (Number.isFinite(duracion) && duracion > MAX_DURATION_SEC) {
                    await actualizarPresenciaSegura(sock, chatId, 'paused');
                    await safelyResponse(
                        sock,
                        msg,
                        `El video dura *${Math.round(duracion)}s* y el límite es de *${MAX_DURATION_SEC}s* (2.5 minutos).`,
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
                        ...cookiesArgs,
                        '--playlist-items',
                        '1',
                        '--socket-timeout',
                        '30',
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
                    { timeout: 120_000, maxBuffer: 10 * 1024 * 1024 }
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
                        `No se generó el archivo (puede superar los *${MAX_SIZE_MB} MB* o requerir inicio de sesión).`,
                        true
                    );
                    return;
                }

                const rutaOriginal = path.join(TEMP_DIR, archivoDescargado);
                const statOriginal = await fs.stat(rutaOriginal);

                if (statOriginal.size > MAX_SIZE_BYTES) {
                    await actualizarPresenciaSegura(sock, chatId, 'paused');
                    await safelyResponse(
                        sock,
                        msg,
                        `El archivo pesa *${(statOriginal.size / (1024 * 1024)).toFixed(1)} MB* y supera el límite de *${MAX_SIZE_MB} MB*.`,
                        true
                    );
                    return;
                }

                const rutaNormalizada = path.join(TEMP_DIR, `${idArchivo}_wa.mp4`);
                const { hasAudio } = await asegurarVideoCompatibleWhatsApp(
                    rutaOriginal,
                    rutaNormalizada
                );
                await fs.unlink(rutaOriginal).catch(() => {});
                const esGif = !hasAudio;

                const statFinal = await fs.stat(rutaNormalizada);
                if (!statFinal.size || statFinal.size > MAX_SIZE_BYTES) {
                    await actualizarPresenciaSegura(sock, chatId, 'paused');
                    await safelyResponse(
                        sock,
                        msg,
                        `El archivo final no es válido o supera el límite de *${MAX_SIZE_MB} MB*.`,
                        true
                    );
                    return;
                }

                const tituloBase = (
                    tituloRaw && tituloRaw !== 'NA'
                        ? tituloRaw
                        : esGif
                          ? 'GIF de X'
                          : 'Video de X'
                ).slice(0, 120);

                const avisoMultiVideo =
                    metaTweet.totalVideos > 1
                        ? `\n\n_Nota: Este tweet tiene ${metaTweet.totalVideos} videos/GIFs; Neeko solo puede descargar el primero._`
                        : '';

                await actualizarPresenciaSegura(sock, chatId, 'paused');
                await sock.sendMessage(
                    chatId,
                    {
                        video: { url: rutaNormalizada },
                        mimetype: 'video/mp4',
                        gifPlayback: esGif,
                        caption: `${tituloBase}${avisoMultiVideo}`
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
                plataforma: 'x',
                contextoLog: 'x'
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