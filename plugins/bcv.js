import { safelyResponse } from "#core/response.js"
import { SETTINGS } from "#config/settings.js"
const API_KEY = SETTINGS.cotizave.apiKey;

const HOST = "https://api.cotizave.com";
const RUTA = "/v2/fx/VE/rates";
const URL_COMPLETA = HOST + RUTA;

async function obtenerTasasBCV() {
    if (!API_KEY === null) {
        return;
    }
    try {
        const response = await fetch(URL_COMPLETA, {
        method: "GET",
        headers: {
            "X-API-Key": API_KEY,
            "Accept": "application/json"
        }
        });

        if (!response.ok) {
            throw new Error(`Error HTTP: ${response.status}`);
        }

        const data = await response.json();

        // Filtramos solo dólar y euro oficial
        const dolar = data.rates.find((tasa) => tasa.id === "ve-bcv");
        const euro = data.rates.find((tasa) => tasa.id === "ve-euro");
        return {
            fecha: dolar?.effective_date,
            dolar: dolar?.mid, 
            euro: euro?.mid
        }    

    } catch (error) {
        console.error("Fallo la consulta:", error.message);
        return
    }
}

export const bcvCmd = {
    name: "bcv",
    triggers: ["!bcv", "!tasa"],
    cooldown: 5 * 1000,
    onlyAdmin: false,
    onlyGroup: false,
    async execute(ctx) {
        const { sock, msg, chatId, rawText, timeNow, botState } = ctx;

        const data = obtenerTasasBCV()
        if (!data) {
            return
        }
        await safelyResponse(
            sock, 
            msg, 
`Tasa BCV dia ${data.fecha}
Dolar: ${data.dolar}
Euro: ${data.euro}`, true)
            return
    }
}

