import { safelyResponse } from '#core/response.js';
import { isSpam } from '#core/cooldown.js';

const RESPUESTAS_SUELTAS = new Map([
    ['hola', { texto: (ctx) => `*${ctx.botState.botName}*`, citar: false, cooldown: 30 * 60 * 1000 }],
    ['buenas', { texto: (ctx) => `*${ctx.botState.botName}*`, citar: false, cooldown: 30 * 60 * 1000 }],
    ['gato', { texto: () => '🐱 miau', citar: true, cooldown: 10 * 60 * 1000 }]
]);

function escapaRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function randomCmd(ctx) {
    const { sock, msg, text } = ctx;
    const limpio = text.trim().toLowerCase();

    if (!limpio) {
        return false;
    }

    for (const [palabra, regla] of RESPUESTAS_SUELTAS.entries()) {
        // Busca la palabra dentro de cualquier parte del texto (respetando bordes de palabra)
        const regex = new RegExp(`(?:^|[^\\p{L}\\p{N}_])${escapaRegex(palabra)}(?=$|[^\\p{L}\\p{N}_])`, 'iu');

        if (regex.test(limpio)) {
            if (regla.cooldown && isSpam(ctx, `suelto_${palabra}`, regla.cooldown)) {
                return true;
            }

            const contenido = typeof regla.texto === 'function' ? regla.texto(ctx) : regla.texto;
            await safelyResponse(sock, msg, contenido, regla.citar);
            return true;
        }
    }

    return false;
}

/* queria hacer una limpieza de estos stickers con audio que no se robaron bien, iba a hacerlo manualmente, creo que es la unica manera, no me fastidia, asi que me preguntaba como copiar la carpeta de stickers a mi pc y asi ir viendo, ya que no creo exista algo para poder ver imagenes desde terminal, y como luego moveria toda la nueva carpeta al vps otra vez, quiza se pueda mas rapido con interserver (el del vps)? */