import { SETTINGS } from '#config/settings.js';
import {
    safelyResponse,
    marcarLeidoSeguro,
    actualizarPresenciaSegura
} from '#core/response.js';
import { isAuthorized, responderNoAutorizado } from '#core/permisos.js';
import { isGroupNsfwEnabled, setGroupNsfwEnabled } from '#core/database.js';
import { normalizarImagenParaWhatsApp } from '#core/downloadErrors.js';

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const EXTENSIONES_IMAGEN = ['.jpg', '.jpeg', '.png', '.webp'];

const ALIAS_SERIES = {
    jjk: 'jujutsu_kaisen',
    genshin: 'genshin_impact',
    hsr: 'honkai:_star_rail',
    starrail: 'honkai:_star_rail',
    csm: 'chainsaw_man',
    aot: 'shingeki_no_kyojin',
    snk: 'shingeki_no_kyojin',
    mha: 'boku_no_hero_academia',
    bnha: 'boku_no_hero_academia',
    ds: 'kimetsu_no_yaiba',
    kny: 'kimetsu_no_yaiba',
    op: 'one_piece',
    frieren: 'sousou_no_frieren',
    ba: 'blue_archive',
    al: 'azur_lane',
    nikke: 'goddess_of_victory:_nikke',
    uma: 'uma_musume',
    umamusume: 'uma_musume',
    zzz: 'zenless_zone_zero',
    wuwa: 'wuthering_waves'
};

function esImagenSoportada(url = '') {
    const limpia = url.split('?')[0].toLowerCase();
    return EXTENSIONES_IMAGEN.some((ext) => limpia.endsWith(ext));
}

function detectarMimetypeYValidez(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 100) {
        return null;
    }

    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
        return 'image/jpeg';
    }

    if (
        buffer[0] === 0x89 &&
        buffer[1] === 0x50 &&
        buffer[2] === 0x4e &&
        buffer[3] === 0x47
    ) {
        return 'image/png';
    }

    if (
        buffer.toString('ascii', 0, 4) === 'RIFF' &&
        buffer.toString('ascii', 8, 12) === 'WEBP'
    ) {
        return 'image/webp';
    }

    return null;
}

function obtenerOrdenRatingsSfw() {
    return Math.random() < 0.5
        ? ['rating:general', 'rating:sensitive']
        : ['rating:sensitive', 'rating:general'];
}

async function resolverEtiquetaUnica(termino, apiKey, userId) {
    const limpio = termino.toLowerCase().trim();
    if (!limpio) return null;

    if (ALIAS_SERIES[limpio]) {
        return ALIAS_SERIES[limpio];
    }

    if (/[_:()~*{}-]/.test(limpio)) {
        return limpio;
    }

    try {
        const endpoint = new URL('/index.php', 'https://gelbooru.com');
        endpoint.search = new URLSearchParams({
            page: 'dapi',
            s: 'tag',
            q: 'index',
            json: '1',
            limit: '10',
            name_pattern: `%${limpio}%`,
            orderby: 'count',
            api_key: apiKey,
            user_id: userId
        }).toString();

        const res = await fetch(endpoint, {
            signal: AbortSignal.timeout(10_000),
            headers: {
                'User-Agent': 'Mozilla/5.0',
                Referer: 'https://gelbooru.com/'
            }
        });

        if (!res.ok) return limpio;

        const data = await res.json();
        const tags = Array.isArray(data?.tag) ? data.tag : [];
        if (tags.length === 0) return limpio;

        const exacta = tags.find((t) => t.name === limpio);
        if (exacta) return exacta.name;

        const personaje = tags.find(
            (t) =>
                (t.type === 4 || t.type === 3 || t.type === 0) &&
                (t.name.endsWith(`_${limpio}`) || t.name.startsWith(`${limpio}_(`))
        );
        if (personaje) return personaje.name;

        return tags[0].name || limpio;
    } catch {
        return limpio;
    }
}

async function resolverBusquedaNaturalGelbooru(textoLibre, apiKey, userId) {
    const tokens = textoLibre.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return '';

    const metaTokens = [];
    const palabrasBusqueda = [];

    for (const token of tokens) {
        if (/^(?:rating|sort|score|id|user|fav|parent|width|height):/i.test(token)) {
            metaTokens.push(token);
        } else {
            palabrasBusqueda.push(token);
        }
    }

    if (palabrasBusqueda.length === 0) {
        return metaTokens.join(' ');
    }

    if (
        palabrasBusqueda.length === 2 &&
        palabrasBusqueda.every((w) => !/[_:()~*{}-]/.test(w))
    ) {
        const [p1, p2] = palabrasBusqueda.map((w) => w.toLowerCase());
        const serieExpandida = ALIAS_SERIES[p2] || p2;
        const combinado = `${p1}_(${serieExpandida})`;
        const checkCombinado = await resolverEtiquetaUnica(combinado, apiKey, userId);
        if (checkCombinado && checkCombinado !== combinado) {
            return [...metaTokens, checkCombinado].join(' ');
        }
    }

    const resueltas = await Promise.all(
        palabrasBusqueda.map((palabra) => resolverEtiquetaUnica(palabra, apiKey, userId))
    );

    const unicas = [...new Set(resueltas.filter(Boolean))];
    return [...metaTokens, ...unicas].join(' ');
}

async function consultarPostsGelbooru(tags, apiKey, userId) {
    const endpoint = new URL('/index.php', 'https://gelbooru.com');
    endpoint.search = new URLSearchParams({
        page: 'dapi',
        s: 'post',
        q: 'index',
        json: '1',
        limit: '25',
        tags,
        api_key: apiKey,
        user_id: userId
    }).toString();

    const resApi = await fetch(endpoint, {
        signal: AbortSignal.timeout(12_000),
        headers: {
            'User-Agent': 'Mozilla/5.0',
            Referer: 'https://gelbooru.com/'
        }
    });

    if (!resApi.ok) {
        throw new Error(`HTTP ${resApi.status} al consultar Gelbooru`);
    }

    const data = await resApi.json();
    const posts = Array.isArray(data?.post) ? data.post : [];
    return posts.filter((p) => esImagenSoportada(p?.file_url));
}

export const gelbooruCmd = {
    name: 'gelbooru',
    triggers: ['!gb', '!gelbooru'],
    cooldown: 5 * 1000,
    onlyAuthorized: false,
    onlyGroup: false,

    async execute(ctx) {
        const { sock, msg, chatId, rawText, senderId, senderAlt, senderIdentities } = ctx;
        const { apiKey, userId } = SETTINGS.gelbooru || {};
        if (!apiKey || !userId) {
            await safelyResponse(sock, msg, 'Archivo .env falta.', true);
            return;
        }

        const baseText = rawText.replace(/^!(?:gelbooru|gb)\s*/i, '').trim();
        const subCmd = baseText.toLowerCase();

        if (subCmd === 'nsfw' || subCmd === 'sfw' || subCmd === 'estado' || subCmd === 'status') {
            const autorizado = await isAuthorized(
                sock,
                chatId,
                senderId,
                senderAlt,
                senderIdentities,
                msg
            );

            if (!autorizado) {
                await responderNoAutorizado(sock, msg);
                return;
            }

            if (subCmd === 'estado' || subCmd === 'status') {
                const activo = isGroupNsfwEnabled(chatId);
                await safelyResponse(
                    sock,
                    msg,
                    `${activo ? 'NSFW permitido' : 'Solo SFW'}\nUsa *!gb nsfw* o *!gb sfw* para cambiarlo.`,
                    true
                );
                return;
            }

            const activarNsfw = subCmd === 'nsfw';
            setGroupNsfwEnabled(chatId, activarNsfw);

            await safelyResponse(
                sock,
                msg,
                activarNsfw
                    ? '*NSFW activado*. Ahora se permiten búsquedas por rating (rating:explicit, questionable, general, sensitive).'
                    : '*Modo SFW activado*. Limitado a contenido general y sensitive.',
                true
            );
            return;
        }

        const nsfwPermitido = isGroupNsfwEnabled(chatId);
        const textoLimpio = nsfwPermitido
            ? baseText
            : baseText.replace(/rating:\S+/gi, '').trim();

        try {
            await marcarLeidoSeguro(sock, msg);
            await actualizarPresenciaSegura(sock, chatId, 'composing');

            const tagsResueltos = textoLimpio
                ? await resolverBusquedaNaturalGelbooru(textoLimpio, apiKey, userId)
                : '';

            let soloImagenes = [];
            let tagsFinales = '';

            if (nsfwPermitido) {
                tagsFinales = `${tagsResueltos} sort:random`.trim();
                soloImagenes = await consultarPostsGelbooru(tagsFinales, apiKey, userId);

                if (soloImagenes.length === 0 && tagsResueltos && tagsResueltos !== textoLimpio) {
                    tagsFinales = `${textoLimpio} sort:random`.trim();
                    soloImagenes = await consultarPostsGelbooru(tagsFinales, apiKey, userId);
                }
            } else {
                const ratingsSfw = obtenerOrdenRatingsSfw();
                for (const ratingTag of ratingsSfw) {
                    tagsFinales = `${tagsResueltos} ${ratingTag} sort:random`.trim();
                    soloImagenes = await consultarPostsGelbooru(tagsFinales, apiKey, userId);
                    if (soloImagenes.length > 0) break;
                }

                if (soloImagenes.length === 0 && tagsResueltos && tagsResueltos !== textoLimpio) {
                    for (const ratingTag of ratingsSfw) {
                        tagsFinales = `${textoLimpio} ${ratingTag} sort:random`.trim();
                        soloImagenes = await consultarPostsGelbooru(tagsFinales, apiKey, userId);
                        if (soloImagenes.length > 0) break;
                    }
                }
            }

            if (soloImagenes.length === 0) {
                await actualizarPresenciaSegura(sock, chatId, 'paused');
                await safelyResponse(
                    sock,
                    msg,
                    `No encontré imágenes compatibles para: *${tagsFinales || baseText || 'sort:random'}*`,
                    true
                );
                return;
            }

            const candidatos = [...soloImagenes].sort(() => Math.random() - 0.5).slice(0, 4);
            let imagenFinal = null;
            let elegido = candidatos[0];

            for (const cand of candidatos) {
                const urlDescarga =
                    cand.sample_url && esImagenSoportada(cand.sample_url)
                        ? cand.sample_url
                        : cand.file_url;

                try {
                    const resImg = await fetch(urlDescarga, {
                        signal: AbortSignal.timeout(15_000),
                        headers: {
                            'User-Agent': 'Mozilla/5.0',
                            Referer: 'https://gelbooru.com/'
                        }
                    });
                    if (!resImg.ok) continue;

                    const contentLength = Number(resImg.headers.get('content-length'));
                    if (Number.isFinite(contentLength) && contentLength > MAX_IMAGE_BYTES) {
                        continue;
                    }

                    const bufferImg = Buffer.from(await resImg.arrayBuffer());
                    if (bufferImg.length > MAX_IMAGE_BYTES) continue;

                    const mimetypeDetectado = detectarMimetypeYValidez(bufferImg);
                    if (!mimetypeDetectado) continue;

                    const normalizada = await normalizarImagenParaWhatsApp(
                        bufferImg,
                        mimetypeDetectado
                    );
                    if (normalizada) {
                        imagenFinal = normalizada;
                        elegido = cand;
                        break;
                    }
                } catch {
                    // Probar siguiente candidato
                }
            }

            if (!imagenFinal) {
                throw new Error('No se pudo descargar ninguna imagen válida de Gelbooru');
            }

            await actualizarPresenciaSegura(sock, chatId, 'paused');
            await sock.sendMessage(
                chatId,
                {
                    image: imagenFinal.buffer,
                    mimetype: imagenFinal.mimetype,
                    caption: `🆔 ${elegido.id} | ⭐ ${elegido.score ?? 0}\n🏷️ ${tagsFinales}`
                },
                { quoted: msg }
            );
        } catch (error) {
            console.error('Error en comando gelbooru:', error);
            await actualizarPresenciaSegura(sock, chatId, 'paused');
            await safelyResponse(
                sock,
                msg,
                'Neeko no pudo enviar la imagen:(, habla con mi admin',
                true
            );
        }
    }
};