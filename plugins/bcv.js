import https from 'node:https';
import zlib from 'node:zlib';
import { safelyResponse, channelHeaderResponse } from '#core/response.js';
import { SETTINGS } from '#config/settings.js';

const BCV_URL = 'https://www.bcv.org.ve/';
const COTIZAVE_URL = 'https://api.cotizave.com/v2/fx/VE/rates';
const CACHE_TTL_MS = 20 * 60 * 1000; // 20 minutos

let cacheTasas = {
    expiresAt: 0,
    data: null
};

// Aísla la excepción de certificado SSL incompleto únicamente para www.bcv.org.ve
const bcvHttpsAgent = new https.Agent({
    rejectUnauthorized: false
});

function fetchHtmlBcv(timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
        const req = https.get(
            BCV_URL,
            {
                agent: bcvHttpsAgent,
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                    'Accept-Language': 'es-VE,es;q=0.9',
                    'Accept-Encoding': 'gzip, deflate, br'
                }
            },
            (res) => {
                if (res.statusCode < 200 || res.statusCode >= 300) {
                    res.resume();
                    return reject(new Error(`BCV HTTP ${res.statusCode}`));
                }

                const encoding = (res.headers['content-encoding'] || '').toLowerCase();
                let stream = res;

                if (encoding === 'gzip') {
                    stream = res.pipe(zlib.createGunzip());
                } else if (encoding === 'deflate') {
                    stream = res.pipe(zlib.createInflate());
                } else if (encoding === 'br') {
                    stream = res.pipe(zlib.createBrotliDecompress());
                }

                const chunks = [];
                res.on('error', reject);
                stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
                stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
                stream.on('error', reject);
            }
        );

        req.setTimeout(timeoutMs, () => {
            req.destroy(new Error('Timeout conectando con bcv.org.ve'));
        });

        req.on('error', reject);
    });
}

function parsearNumeroBcv(texto) {
    if (!texto) return null;
    const limpio = texto.trim().replace(/\./g, '').replace(',', '.');
    const num = Number.parseFloat(limpio);
    return Number.isFinite(num) ? num : null;
}

function extraerTasaPorBloque(html, patronesInicio) {
    for (const patron of patronesInicio) {
        const match = patron.exec(html);
        if (!match) continue;

        const bloque = html
            .slice(match.index, match.index + 600)
            .replace(/<[^>]+>/g, ' ')
            .replace(/\s+/g, ' ');

        const numMatch = bloque.match(/\b(\d{1,3}(?:\.\d{3})*,\d{2,8})\b/);
        if (numMatch) {
            return parsearNumeroBcv(numMatch[1]);
        }
    }
    return null;
}

function formatearMonto(valor) {
    if (typeof valor !== 'number') return 'No disponible';
    return `${valor.toFixed(2)} Bs. (${valor.toFixed(4)})`;
}

async function consultarDirectoBCV() {
    const html = await fetchHtmlBcv();

    const dolar = extraerTasaPorBloque(html, [
        /id=["']dolar["']/i,
        />\s*USD\s*</i
    ]);

    const euro = extraerTasaPorBloque(html, [
        /id=["']euro["']/i,
        />\s*EUR\s*</i
    ]);

    const matchFecha = html.match(
        /Fecha Valor:[\s\S]{0,250}?(\d{1,2}\s+de\s+[a-záéíóú]+\s+de\s+\d{4}|\d{2}[/-]\d{2}[/-]\d{4})/i
    );
    const fecha = matchFecha?.[1]?.replace(/\s+/g, ' ').trim() || 'Vigente';

    if (!dolar && !euro) {
        throw new Error('No se pudieron extraer las tasas del HTML del BCV');
    }

    return {
        esRespaldo: false,
        fecha,
        dolar,
        euro
    };
}

async function consultarCotizaVE() {
    const apiKey = SETTINGS.cotizave?.apiKey;
    if (!apiKey) {
        throw new Error('Falta COTIZAVE_API_KEY en .env');
    }

    const response = await fetch(COTIZAVE_URL, {
        method: 'GET',
        headers: {
            'X-API-Key': apiKey,
            'Accept': 'application/json'
        }
    });

    if (!response.ok) {
        throw new Error(`CotizaVE HTTP ${response.status}`);
    }

    const data = await response.json();
    const rates = Array.isArray(data?.rates) ? data.rates : [];
    const dolar = rates.find((tasa) => tasa.id === 've-bcv');
    const euro = rates.find((tasa) => tasa.id === 've-euro');

    if (!dolar && !euro) {
        throw new Error('CotizaVE no devolvió tasas ve-bcv/ve-euro');
    }

    return {
        esRespaldo: true,
        fecha: dolar?.effective_date || euro?.effective_date || 'N/D',
        dolar: typeof dolar?.mid === 'number' ? dolar.mid : Number.parseFloat(dolar?.mid) || null,
        euro: typeof euro?.mid === 'number' ? euro.mid : Number.parseFloat(euro?.mid) || null
    };
}

async function obtenerTasasBCV() {
    if (cacheTasas.data && Date.now() < cacheTasas.expiresAt) {
        return { ok: true, ...cacheTasas.data };
    }

    try {
        const datosBcv = await consultarDirectoBCV();
        cacheTasas = {
            data: datosBcv,
            expiresAt: Date.now() + CACHE_TTL_MS
        };
        return { ok: true, ...datosBcv };
    } catch (bcvErr) {
        console.warn('BCV directo no disponible, usando respaldo CotizaVE:', bcvErr.message);
    }

    try {
        const datosRespaldo = await consultarCotizaVE();
        cacheTasas = {
            data: datosRespaldo,
            expiresAt: Date.now() + 5 * 60 * 1000
        };
        return { ok: true, ...datosRespaldo };
    } catch (apiErr) {
        console.error('Fallaron tanto BCV directo como CotizaVE:', apiErr.message);
        return {
            ok: false,
            motivo: 'No pude obtener la tasa BCV en este momento.'
        };
    }
}

export const bcvCmd = {
    name: 'bcv',
    triggers: ['!bcv', '!tasa'],
    cooldown: 5 * 1000,
    onlyAuthorized: false,
    onlyGroup: false,
    onlyPrivate: false,

    async execute(ctx) {
        const { sock, msg } = ctx;

        const resultado = await obtenerTasasBCV();

        if (!resultado.ok) {
            await safelyResponse(sock, msg, resultado.motivo, true);
            return;
        }

        const notaRespaldo = resultado.esRespaldo ? '\n_Fuente: respaldo CotizaVE_' : '';
        const mensaje =
`*Tasa BCV* (${resultado.fecha})
• *Dólar:* ${formatearMonto(resultado.dolar)}
• *Euro:* ${formatearMonto(resultado.euro)}${notaRespaldo}`;

        await channelHeaderResponse(sock, msg, mensaje, true);
    }
};