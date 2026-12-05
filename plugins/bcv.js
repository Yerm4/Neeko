import { safelyResponse } from '#core/response.js';
import { SETTINGS } from '#config/settings.js';

const HOST = 'https://api.cotizave.com';
const RUTA = '/v2/fx/VE/rates';
const URL_COMPLETA = `${HOST}${RUTA}`;

async function obtenerTasasBCV() {
    const apiKey = SETTINGS.cotizave?.apiKey;
    if (!apiKey) {
        return {
            ok: false,
            motivo: 'Falta configurar COTIZAVE_API_KEY en el archivo .env.'
        };
    }

    try {
        const response = await fetch(URL_COMPLETA, {
            method: 'GET',
            headers: {
                'X-API-Key': apiKey,
                'Accept': 'application/json'
            }
        });

        if (!response.ok) {
            const detalle = await response.text().catch(() => '');
            console.error(`Error HTTP ${response.status} en CotizaVE:`, detalle || response.statusText);

            if (response.status === 401 || response.status === 403) {
                return {
                    ok: false,
                    motivo: 'La API Key de CotizaVE fue rechazada (401). Verifica COTIZAVE_API_KEY en .env.'
                };
            }

            return {
                ok: false,
                motivo: `El servicio de tasas respondió con error (${response.status}).`
            };
        }

        const data = await response.json();
        const rates = Array.isArray(data?.rates) ? data.rates : [];

        const dolar = rates.find((tasa) => tasa.id === 've-bcv');
        const euro = rates.find((tasa) => tasa.id === 've-euro');

        if (!dolar && !euro) {
            return {
                ok: false,
                motivo: 'La API respondió, pero no incluyó las tasas oficiales del BCV.'
            };
        }

        return {
            ok: true,
            fecha: dolar?.effective_date || euro?.effective_date || 'N/D',
            dolar: dolar?.mid ?? 'No disponible',
            euro: euro?.mid ?? 'No disponible'
        };
    } catch (error) {
        console.error('Fallo la consulta a CotizaVE:', error.message);
        return {
            ok: false,
            motivo: 'No pude conectarme con la API de CotizaVE en este momento.'
        };
    }
}

export const bcvCmd = {
    name: 'bcv',
    triggers: ['!bcv', '!tasa'],
    cooldown: 5 * 1000,
    onlyAdmin: false,
    onlyGroup: false,

    async execute(ctx) {
        const { sock, msg } = ctx;

        const resultado = await obtenerTasasBCV();

        if (!resultado.ok) {
            await safelyResponse(sock, msg, resultado.motivo, true);
            return;
        }

        await safelyResponse(
            sock,
            msg,
            `Tasa BCV día ${resultado.fecha}\nDólar: ${resultado.dolar}\nEuro: ${resultado.euro}`,
            true
        );
    }
};