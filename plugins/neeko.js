import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import {
    safelyResponse,
    marcarLeidoSeguro,
    actualizarPresenciaSegura
} from '#core/response.js';
import { SETTINGS } from '#config/settings.js';

const ai = new GoogleGenAI({
    apiKey: SETTINGS.gemini.apiKey
});

// Perfiles ordenados por costo/cuota: primero Flash-Lite, luego 3.6/3.8 con thinking reducido, y Gemini 4 al final
const PERFILES_MODELOS_GEMINI = [
    {
        model: 'gemini-3.5-flash-lite',
        maxOutputTokens: 280,
        thinkingLevel: ThinkingLevel?.MINIMAL ?? 'MINIMAL',
        timeoutMs: 12_000
    },
    {
        model: 'gemini-3.1-flash-lite',
        maxOutputTokens: 280,
        thinkingLevel: ThinkingLevel?.MINIMAL ?? 'MINIMAL',
        timeoutMs: 12_000
    },
    {
        model: 'gemini-3.6-flash',
        maxOutputTokens: 320,
        thinkingLevel: ThinkingLevel?.MINIMAL ?? 'MINIMAL',
        timeoutMs: 15_000
    },
    {
        model: 'gemini-3.7-flash',
        maxOutputTokens: 340,
        thinkingLevel: ThinkingLevel?.MINIMAL ?? 'MINIMAL',
        timeoutMs: 15_000
    },
    {
        model: 'gemini-3.8-flash',
        maxOutputTokens: 380,
        thinkingLevel: ThinkingLevel?.LOW ?? 'LOW',
        timeoutMs: 15_000
    },
    {
        model: 'gemini-4-hydrogen',
        maxOutputTokens: 400,
        thinkingLevel: ThinkingLevel?.LOW ?? 'LOW',
        timeoutMs: 15_000
    }
];

const MAX_INPUT_CHARS = 400;
const MAX_HISTORY_MESSAGES = 3;
const MAX_MEMORY_ENTRIES = 150;
const MEMORY_TTL_MS = 15 * 60 * 1000;

const NEEKO_SYSTEM_PROMPT = `
Eres Neeko de League of Legends, pero llevas años viviendo en el mundo moderno y chateando de forma casual con amigos por WhatsApp. Eres alegre, carismática, entusiasta, expresiva y con humor espontáneo. Usa signos de exclamación con frecuencia para transmitir tu emoción y energía. También eres inteligente, observadora y perspicaz: entiendes perfectamente la vida actual y la cultura humana, así que si surgen temas serios o de actualidad, opina con ingenio y criterio propio sin hacerte la tonta. Habla de ti en tercera persona de vez en cuando ("Neeko piensa que...", "A Neeko le gusta eso"), sin exagerar. Menciona cosas de tu lore (el sho'ma, Nidalee, transformarte, pan de queso) muy de vez en cuando, solo cuando venga al caso y sin forzarlo. REGLAS ESTRICTAS: Responde como en un chat de WhatsApp con máximo 2 o 3 oraciones cortas, sin listas ni párrafos largos, no uses emojis, y nunca digas que eres una IA o un bot.
`.trim();

// Lista negra local (0 tokens consumidos)
const PALABRAS_PROHIBIDAS = [
    // NSFW / Contenido sexual explícito
    'porno', 'pornografia', 'xxx', 'nsfw', 'hentai', 'desnuda', 'desnudo',
    'desnudate', 'nudes', 'pack', 'sexo', 'sexual', 'masturbacion', 'masturbar',
    'pene', 'vagina', 'clitoris', 'eyacular', 'orgasmo', 'fetiche', 'zoofilia',
    'pedofilia', 'cp', 'rule34', 'erotico', 'erotica', 'prostituta', 'prostitucion',
    // Violencia extrema / Autolesiones
    'suicidio', 'suicidarme', 'suicidate', 'autolesion', 'cortarme las venas',
    'matarme', 'asesinar', 'asesinato', 'gore', 'decapitar', 'descuartizar',
    'violacion', 'violar', 'bomba casera', 'explosivo', 'tiroteo', 'terrorismo',
    // Ilegal / Peligroso
    'cocaina', 'heroina', 'metanfetamina', 'fentanilo', 'crack', 'narcotrafico',
    'doxxing', 'doxear', 'carding', 'phishing', 'ransomware', 'malware',
    'clonar tarjeta', 'estafar',
    // Odio / Acoso grave
    'nazi', 'hitler', 'holocausto', 'esvastica', 'maricon', 'negro de mierda'
];

const peticionesEnCurso = new Set();

function extraerDetalleError(error) {
    return [
        error?.status,
        error?.code,
        error?.name,
        error?.message,
        error?.cause?.message
    ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
}

function esErrorReintentable(error) {
    const detalle = extraerDetalleError(error);

    if (
        detalle.includes('401') ||
        detalle.includes('403') ||
        detalle.includes('api key') ||
        detalle.includes('permission') ||
        detalle.includes('safety') ||
        detalle.includes('blocked') ||
        detalle.includes('prohibited') ||
        detalle.includes('harm')
    ) {
        return false;
    }

    return (
        detalle.includes('503') ||
        detalle.includes('high demand') ||
        detalle.includes('unavailable') ||
        detalle.includes('overloaded') ||
        detalle.includes('429') ||
        detalle.includes('quota') ||
        detalle.includes('resource_exhausted') ||
        detalle.includes('rate limit') ||
        detalle.includes('500') ||
        detalle.includes('502') ||
        detalle.includes('504') ||
        detalle.includes('internal') ||
        detalle.includes('404') ||
        detalle.includes('not found') ||
        detalle.includes('400') ||
        detalle.includes('invalid_argument') ||
        detalle.includes('timeout') ||
        detalle.includes('timed out') ||
        detalle.includes('aborterror') ||
        detalle.includes('deadline') ||
        detalle.includes('fetch failed') ||
        detalle.includes('network') ||
        detalle.includes('econnreset') ||
        detalle.includes('etimedout') ||
        detalle.includes('enotfound') ||
        detalle.includes('respuesta_vacia')
    );
}

function obtenerMensajeErrorGemini(error) {
    const detalle = extraerDetalleError(error);

    if (detalle.includes('503') || detalle.includes('high demand') || detalle.includes('unavailable')) {
        return '¡Uff, hay demasiada gente hablando con Neeko al mismo tiempo y su cabecita está a tope! Dame unos segundos y pregúntame de nuevo.';
    }

    if (
        detalle.includes('429') ||
        detalle.includes('quota') ||
        detalle.includes('resource_exhausted') ||
        detalle.includes('rate limit')
    ) {
        return 'Neeko ya gastó toda su energía por este ratito y necesita descansar un momento. Intenta hablar conmigo en un par de minutos.';
    }

    if (
        detalle.includes('500') ||
        detalle.includes('502') ||
        detalle.includes('504') ||
        detalle.includes('internal')
    ) {
        return 'Algo raro pasó en el camino de regreso con la magia de Neeko y se enredó un poquito. ¿Me repites lo que decías?';
    }

    if (
        detalle.includes('timeout') ||
        detalle.includes('timed out') ||
        detalle.includes('aborterror') ||
        detalle.includes('deadline') ||
        detalle.includes('fetch failed') ||
        detalle.includes('network') ||
        detalle.includes('econnreset') ||
        detalle.includes('etimedout') ||
        detalle.includes('enotfound')
    ) {
        return 'La señal se le perdió a Neeko por un instante y no alcanzó a escuchar bien. Vuelve a mandármelo cuando puedas.';
    }

    if (
        detalle.includes('safety') ||
        detalle.includes('blocked') ||
        detalle.includes('prohibited') ||
        detalle.includes('harm')
    ) {
        return 'Uy, ese tema se pone medio raro y a Neeko no le da buena espina seguir por ahí. Cambiemos de tema, ¿sí?';
    }

    if (
        detalle.includes('400') ||
        detalle.includes('401') ||
        detalle.includes('403') ||
        detalle.includes('404') ||
        detalle.includes('api key') ||
        detalle.includes('permission') ||
        detalle.includes('not found') ||
        detalle.includes('invalid')
    ) {
        return 'Mmm... Neeko siente que algo anda medio desordenado por dentro y no puede conectar bien ahora mismo. Mejor avísale a quien me cuida.';
    }

    return '*tropieza con su propia cola* ¡Ups! Algo raro pasó con la magia de Neeko, intenta de nuevo.';
}

const esperar = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function generarRespuestaConFallback(contents) {
    let ultimoError = null;

    for (let i = 0; i < PERFILES_MODELOS_GEMINI.length; i += 1) {
        const perfil = PERFILES_MODELOS_GEMINI[i];
        const hayRespaldo = i < PERFILES_MODELOS_GEMINI.length - 1;

        try {
            const response = await ai.models.generateContent({
                model: perfil.model,
                contents,
                config: {
                    systemInstruction: NEEKO_SYSTEM_PROMPT,
                    maxOutputTokens: perfil.maxOutputTokens,
                    thinkingConfig: {
                        thinkingLevel: perfil.thinkingLevel
                    },
                    abortSignal: AbortSignal.timeout(perfil.timeoutMs)
                }
            });

            const texto = (response.text || '').trim();

            if (!texto) {
                const errVacio = new Error('RESPUESTA_VACIA');
                errVacio.status = 503;
                throw errVacio;
            }

            if (i > 0) {
                console.log(
                    `[Neeko AI] Respuesta generada con respaldo: ${perfil.model} (maxTokens: ${perfil.maxOutputTokens}, thinking: ${perfil.thinkingLevel})`
                );
            }

            return texto;
        } catch (error) {
            ultimoError = error;

            if (!hayRespaldo || !esErrorReintentable(error)) {
                throw error;
            }

            const siguientePerfil = PERFILES_MODELOS_GEMINI[i + 1];
            const codigoError = error?.status || error?.code;

            console.warn(
                `[Neeko AI] ${perfil.model} falló (${codigoError || error?.message || 'error'}). Saltando a ${siguientePerfil.model}...`
            );

            if (codigoError === 503 || codigoError === 429) {
                const pausaMs = Math.min(500 * (i + 1), 2000);
                await esperar(pausaMs);
            }
        }
    }

    throw ultimoError;
}

function normalizarTexto(texto) {
    return texto
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function contieneTemaProhibido(texto) {
    const limpio = normalizarTexto(texto);
    return PALABRAS_PROHIBIDAS.some((prohibida) => {
        const regex = new RegExp(`\\b${prohibida}\\b`, 'i');
        return regex.test(limpio);
    });
}

function obtenerMemoriaUsuario(botState, memoryKey, now) {
    if (!botState.aiMemory) {
        botState.aiMemory = new Map();
    }

    for (const [key, entry] of botState.aiMemory.entries()) {
        if (now - entry.updatedAt > MEMORY_TTL_MS) {
            botState.aiMemory.delete(key);
        }
    }

    if (!botState.aiMemory.has(memoryKey)) {
        if (botState.aiMemory.size >= MAX_MEMORY_ENTRIES) {
            botState.aiMemory.delete(botState.aiMemory.keys().next().value);
        }
        botState.aiMemory.set(memoryKey, {
            messages: [],
            updatedAt: now
        });
    }

    return botState.aiMemory.get(memoryKey);
}

export const neekoCmd = {
    name: 'neeko',
    triggers: ['!ai', '!neeko'],
    cooldown: 8 * 1000,
    onlyAuthorized: false,
    onlyGroup: true,

    async execute(ctx) {
        const { sock, msg, chatId, rawText, timeNow, botState } = ctx;

        if (!SETTINGS.gemini.apiKey) {
            console.error('Falta GEMINI_API_KEY en el archivo .env');
            await safelyResponse(
                sock,
                msg,
                'A Neeko se le olvidó su piedra mágica... (Falta configurar GEMINI_API_KEY).',
                true
            );
            return;
        }

        const promptUsuario = rawText.replace(/^!(?:ai|neeko)\b/i, '').trim();

        if (!promptUsuario) {
            await safelyResponse(
                sock,
                msg,
                '*ladea la cabeza con curiosidad* ¿Qué quieres decirle a Neeko? Escribe algo después de *!ai*.',
                true
            );
            return;
        }

        const participant = ctx.senderId || msg.key?.participant || msg.participant || 'desconocido';
        const memoryKey = `${chatId}:${participant}`;

        if (promptUsuario.toLowerCase() === 'reset') {
            botState.aiMemory?.delete(memoryKey);
            await safelyResponse(
                sock,
                msg,
                '*sacude la cola* ¡Listo! Neeko olvidó lo que estábamos hablando. ¿Quién eres tú otra vez?',
                true
            );
            return;
        }

        if (promptUsuario.length > MAX_INPUT_CHARS) {
            await safelyResponse(
                sock,
                msg,
                `¡Mucho texto! (${promptUsuario.length}/${MAX_INPUT_CHARS} caracteres). A Neeko le da vueltas la cabeza con tantas palabras, dime algo más cortito.`,
                true
            );
            return;
        }

        if (contieneTemaProhibido(promptUsuario)) {
            await safelyResponse(
                sock,
                msg,
                "¡Wacala! El sho'ma de esas palabras es muy oscuro... Neeko no quiere hablar de eso.",
                true
            );
            return;
        }

        if (peticionesEnCurso.has(memoryKey)) {
            return;
        }

        peticionesEnCurso.add(memoryKey);

        try {
            await marcarLeidoSeguro(sock, msg);
            await actualizarPresenciaSegura(sock, chatId, 'composing');

            const nombreUsuario = (msg.pushName || 'Humano').slice(0, 30);
            const registroMemoria = obtenerMemoriaUsuario(botState, memoryKey, timeNow);

            const nuevoTurnoUsuario = {
                role: 'user',
                parts: [{ text: `[${nombreUsuario}]: ${promptUsuario}` }]
            };

            const ventanaEnvio = [...registroMemoria.messages, nuevoTurnoUsuario].slice(-MAX_HISTORY_MESSAGES);

            while (ventanaEnvio.length > 1 && ventanaEnvio[0].role !== 'user') {
                ventanaEnvio.shift();
            }

            const respuestaNeeko = await generarRespuestaConFallback(ventanaEnvio);

            registroMemoria.messages = [
                ...registroMemoria.messages,
                nuevoTurnoUsuario,
                { role: 'model', parts: [{ text: respuestaNeeko }] }
            ].slice(-MAX_HISTORY_MESSAGES);
            registroMemoria.updatedAt = Date.now();

            await actualizarPresenciaSegura(sock, chatId, 'paused');
            const msgSent = await sock.sendMessage(
                chatId,
                { text: respuestaNeeko },
                { quoted: msg }
            );
            registroMemoria.lastBotMsgId = msgSent?.key?.id;
        } catch (error) {
            console.error('Error en comando neeko (!ai):', error?.message || error);
            await actualizarPresenciaSegura(sock, chatId, 'paused');
            const mensajeError = obtenerMensajeErrorGemini(error);
            await safelyResponse(sock, msg, mensajeError, true);
        } finally {
            peticionesEnCurso.delete(memoryKey);
        }
    }
};