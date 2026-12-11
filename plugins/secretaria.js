import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { jidNormalizedUser } from '@whiskeysockets/baileys';
import {
    safelyResponse,
    marcarLeidoSeguro,
    actualizarPresenciaSegura
} from '#core/response.js';
import { obtenerVariantesUsuario } from '#core/helpers.js';
import {
    crearRecordatorio,
    listarRecordatoriosPendientes,
    eliminarRecordatorio,
    registrarGasto,
    consultarGastos
} from '#core/database.js';
import { SETTINGS } from '#config/settings.js';

const ai = new GoogleGenAI({
    apiKey: SETTINGS.gemini.apiKey
});

const PERFILES_MODELOS_GEMINI = [
    {
        model: 'gemini-3.5-flash-lite',
        maxOutputTokens: 700,
        thinkingLevel: ThinkingLevel?.MINIMAL ?? 'MINIMAL',
        timeoutMs: 15_000
    },
    {
        model: 'gemini-3.1-flash-lite',
        maxOutputTokens: 700,
        thinkingLevel: ThinkingLevel?.MINIMAL ?? 'MINIMAL',
        timeoutMs: 15_000
    },
    {
        model: 'gemini-3.6-flash',
        maxOutputTokens: 800,
        thinkingLevel: ThinkingLevel?.MINIMAL ?? 'MINIMAL',
        timeoutMs: 18_000
    },
    {
        model: 'gemini-3.7-flash',
        maxOutputTokens: 800,
        thinkingLevel: ThinkingLevel?.MINIMAL ?? 'MINIMAL',
        timeoutMs: 18_000
    },
    {
        model: 'gemini-3.8-flash',
        maxOutputTokens: 900,
        thinkingLevel: ThinkingLevel?.LOW ?? 'LOW',
        timeoutMs: 18_000
    },
    {
        model: 'gemini-4-hydrogen',
        maxOutputTokens: 900,
        thinkingLevel: ThinkingLevel?.LOW ?? 'LOW',
        timeoutMs: 18_000
    }
];

const MAX_INPUT_CHARS = 2500;
const MAX_HISTORY_MESSAGES = 6;
const MAX_MEMORY_ENTRIES = 50;
const MEMORY_TTL_MS = 15 * 60 * 1000;
const MAX_TOOL_ROUNDS = 5;
const CARACAS_OFFSET_MS = 4 * 60 * 60 * 1000; // UTC-4 fijo todo el año en Venezuela

const peticionesEnCurso = new Set();

const DECLARACIONES_HERRAMIENTAS = [
    {
        name: 'crear_recordatorio',
        description: 'Guarda un nuevo recordatorio programado en la agenda del usuario.',
        parameters: {
            type: Type?.OBJECT ?? 'OBJECT',
            properties: {
                mensaje: {
                    type: Type?.STRING ?? 'STRING',
                    description: 'Texto claro y conciso de lo que se debe recordar.'
                },
                fecha_iso: {
                    type: Type?.STRING ?? 'STRING',
                    description: 'Fecha y hora exacta de ejecución en formato ISO-8601 con zona horaria America/Caracas (-04:00), por ejemplo: 2026-12-11T15:30:00-04:00.'
                }
            },
            required: ['mensaje', 'fecha_iso']
        }
    },
    {
        name: 'listar_recordatorios',
        description: 'Lista todos los recordatorios pendientes del usuario ordenados cronológicamente.',
        parameters: {
            type: Type?.OBJECT ?? 'OBJECT',
            properties: {}
        }
    },
    {
        name: 'eliminar_recordatorio',
        description: 'Cancela o elimina un recordatorio pendiente usando su ID numérico.',
        parameters: {
            type: Type?.OBJECT ?? 'OBJECT',
            properties: {
                id: {
                    type: Type?.INTEGER ?? 'INTEGER',
                    description: 'ID numérico del recordatorio pendiente a cancelar.'
                }
            },
            required: ['id']
        }
    },
    {
        name: 'registrar_gasto',
        description: 'Registra un gasto financiero en la base de datos.',
        parameters: {
            type: Type?.OBJECT ?? 'OBJECT',
            properties: {
                monto: {
                    type: Type?.NUMBER ?? 'NUMBER',
                    description: 'Monto numérico positivo del gasto.'
                },
                moneda: {
                    type: Type?.STRING ?? 'STRING',
                    description: 'Código de divisa: "USD" (por defecto si no se indica moneda) o "VES" (si se menciona bolívares, bs o VES).'
                },
                categoria: {
                    type: Type?.STRING ?? 'STRING',
                    description: 'Categoría breve del gasto (ej. Alimentación, Transporte, Servicios, Salud, Compras, Suscripciones, Ocio, Otros).'
                },
                descripcion: {
                    type: Type?.STRING ?? 'STRING',
                    description: 'Detalle breve de en qué se realizó el gasto.'
                }
            },
            required: ['monto', 'categoria', 'descripcion']
        }
    },
    {
        name: 'consultar_gastos',
        description: 'Consulta los gastos registrados y calcula los totales exactos por moneda desde SQLite para un periodo determinado.',
        parameters: {
            type: Type?.OBJECT ?? 'OBJECT',
            properties: {
                periodo: {
                    type: Type?.STRING ?? 'STRING',
                    description: 'Periodo a consultar: "hoy", "ayer", "semana", "mes" o "todo".'
                }
            },
            required: ['periodo']
        }
    }
];

function obtenerRelojCaracas(ahoraMs = Date.now()) {
    const caracasShifted = new Date(ahoraMs - CARACAS_OFFSET_MS);
    const pad = (n) => String(n).padStart(2, '0');

    const yyyy = caracasShifted.getUTCFullYear();
    const mm = pad(caracasShifted.getUTCMonth() + 1);
    const dd = pad(caracasShifted.getUTCDate());
    const hh = pad(caracasShifted.getUTCHours());
    const min = pad(caracasShifted.getUTCMinutes());
    const ss = pad(caracasShifted.getUTCSeconds());

    const diaSemana = new Intl.DateTimeFormat('es-VE', {
        timeZone: 'America/Caracas',
        weekday: 'long'
    }).format(new Date(ahoraMs));

    return {
        iso: `${yyyy}-${mm}-${dd}T${hh}:${min}:${ss}-04:00`,
        legible: `${diaSemana}, ${dd}/${mm}/${yyyy} ${hh}:${min}:${ss} (America/Caracas, UTC-4)`,
        timestampMs: ahoraMs
    };
}

function formatearFechaCaracas(timestampMs) {
    return new Intl.DateTimeFormat('es-VE', {
        timeZone: 'America/Caracas',
        weekday: 'short',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true
    }).format(new Date(timestampMs));
}

function parsearFechaIsoCaracas(fechaIso) {
    if (!fechaIso || typeof fechaIso !== 'string') return NaN;
    let limpia = fechaIso.trim();

    // Si solo viene fecha YYYY-MM-DD, asumir 09:00 AM Caracas
    if (/^\d{4}-\d{2}-\d{2}$/.test(limpia)) {
        limpia = `${limpia}T09:00:00-04:00`;
    } else if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(limpia)) {
        // Si el modelo omitió el offset, forzar -04:00 en lugar de UTC del servidor
        limpia = `${limpia}-04:00`;
    }

    return Date.parse(limpia);
}

function calcularRangoPeriodoCaracas(periodoRaw, ahoraMs = Date.now()) {
    const periodo = (periodoRaw || 'hoy').toLowerCase().trim();
    const sh = new Date(ahoraMs - CARACAS_OFFSET_MS);
    const y = sh.getUTCFullYear();
    const m = sh.getUTCMonth();
    const d = sh.getUTCDate();
    const dow = sh.getUTCDay(); // 0=Dom, 1=Lun...

    // Inicio de hoy 00:00:00.000 en America/Caracas convertido a epoch UTC
    const inicioHoyMs = Date.UTC(y, m, d, 0, 0, 0, 0) + CARACAS_OFFSET_MS;
    const finHoyMs = Date.UTC(y, m, d, 23, 59, 59, 999) + CARACAS_OFFSET_MS;

    if (periodo === 'ayer') {
        return {
            etiqueta: 'ayer',
            desdeMs: inicioHoyMs - 24 * 60 * 60 * 1000,
            hastaMs: inicioHoyMs - 1
        };
    }

    if (periodo === 'semana') {
        const diasDesdeLunes = dow === 0 ? 6 : dow - 1;
        return {
            etiqueta: 'esta semana',
            desdeMs: inicioHoyMs - diasDesdeLunes * 24 * 60 * 60 * 1000,
            hastaMs: finHoyMs
        };
    }

    if (periodo === 'mes') {
        const inicioMesMs = Date.UTC(y, m, 1, 0, 0, 0, 0) + CARACAS_OFFSET_MS;
        return {
            etiqueta: 'este mes',
            desdeMs: inicioMesMs,
            hastaMs: finHoyMs
        };
    }

    if (periodo === 'todo') {
        return {
            etiqueta: 'historial completo',
            desdeMs: 0,
            hastaMs: finHoyMs
        };
    }

    return {
        etiqueta: 'hoy',
        desdeMs: inicioHoyMs,
        hastaMs: finHoyMs
    };
}

function construirSystemInstructionSecretaria() {
    const reloj = obtenerRelojCaracas();
    return `
Eres una secretaria ejecutiva personal de alto nivel. Tu función es gestionar recordatorios, agenda y control de gastos con precisión absoluta.

CONTEXTO TEMPORAL EXACTO (OBLIGATORIO PARA CÁLCULOS DE FECHAS):
- Fecha y hora actual en Venezuela: ${reloj.legible}
- Fecha y hora ISO actual: ${reloj.iso}
- Zona horaria oficial: America/Caracas (UTC-4 fijo todo el año).
- Siempre que invoques crear_recordatorio, convierte expresiones relativas ("en 20 minutos", "hoy a las 6pm", "mañana", "el lunes") a formato ISO-8601 con el offset explícito "-04:00".

REGLAS DE OPERACIÓN Y PERSONALIDAD:
1. Tono directo, eficiente, organizado, profesional y conciso. Ve directo al grano sin saludos largos ni rodeos.
2. Prohibido usar emojis bajo cualquier circunstancia.
3. Prohibido hacer roleplay de personaje o hablar en tercera persona.
4. Cuando el usuario registre un gasto y no mencione la moneda, asume "USD". Si menciona bolívares, bs o VES, usa "VES".
5. Usa siempre las herramientas disponibles para leer o modificar datos reales en SQLite; nunca inventes IDs, fechas ni totales.
6. Al confirmar acciones o mostrar listados/totales, usa formato limpio de WhatsApp (*negritas* y viñetas simples con "-") con datos exactos.
`.trim();
}

function limpiarEmojis(texto) {
    return texto
        .replace(/[\p{Extended_Pictographic}\uFE0F]/gu, '')
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function ejecutarFuncionHerramienta(nombre, args, contextoDb) {
    const { canonicalChatId, allChatIds } = contextoDb;

    switch (nombre) {
        case 'crear_recordatorio': {
            const mensaje = String(args?.mensaje || '').trim();
            const fechaIso = String(args?.fecha_iso || '').trim();
            if (!mensaje || !fechaIso) {
                return { ok: false, error: 'Falta el mensaje o la fecha_iso del recordatorio.' };
            }

            const fechaMs = parsearFechaIsoCaracas(fechaIso);
            if (!Number.isFinite(fechaMs)) {
                return { ok: false, error: `Formato de fecha inválido: ${fechaIso}` };
            }

            if (fechaMs < Date.now() - 30_000) {
                return {
                    ok: false,
                    error: `La fecha indicada (${formatearFechaCaracas(fechaMs)}) ya pasó. Indica una hora futura.`
                };
            }

            const creado = crearRecordatorio({
                chatId: canonicalChatId,
                mensaje,
                fechaEjecucion: fechaMs
            });

            return {
                ok: true,
                id: creado.id,
                mensaje: creado.mensaje,
                fecha_caracas: formatearFechaCaracas(creado.fecha_ejecucion)
            };
        }

        case 'listar_recordatorios': {
            const filas = listarRecordatoriosPendientes(allChatIds);
            return {
                ok: true,
                total: filas.length,
                recordatorios: filas.map((r) => ({
                    id: r.id,
                    mensaje: r.mensaje,
                    fecha_caracas: formatearFechaCaracas(r.fecha_ejecucion)
                }))
            };
        }

        case 'eliminar_recordatorio': {
            const id = Number(args?.id);
            const res = eliminarRecordatorio(allChatIds, id);
            if (!res.eliminado) {
                return {
                    ok: false,
                    error: `No existe ningún recordatorio pendiente con ID ${id}.`
                };
            }

            return {
                ok: true,
                eliminado: {
                    id: res.registro.id,
                    mensaje: res.registro.mensaje,
                    fecha_caracas: formatearFechaCaracas(res.registro.fecha_ejecucion)
                }
            };
        }

        case 'registrar_gasto': {
            const monto = Number(args?.monto);
            const moneda = String(args?.moneda || 'USD').trim();
            const categoria = String(args?.categoria || 'General').trim();
            const descripcion = String(args?.descripcion || '').trim();

            if (!Number.isFinite(monto) || monto <= 0) {
                return { ok: false, error: 'El monto del gasto debe ser un número mayor que 0.' };
            }
            if (!descripcion) {
                return { ok: false, error: 'Falta la descripción del gasto.' };
            }

            const gasto = registrarGasto({
                chatId: canonicalChatId,
                monto,
                moneda,
                categoria,
                descripcion
            });

            return {
                ok: true,
                id: gasto.id,
                monto: Number(gasto.monto.toFixed(2)),
                moneda: gasto.moneda,
                categoria: gasto.categoria,
                descripcion: gasto.descripcion,
                fecha_caracas: formatearFechaCaracas(gasto.fecha)
            };
        }

        case 'consultar_gastos': {
            const rango = calcularRangoPeriodoCaracas(args?.periodo);
            const resultado = consultarGastos({
                chatIds: allChatIds,
                desdeMs: rango.desdeMs,
                hastaMs: rango.hastaMs
            });

            return {
                ok: true,
                periodo: rango.etiqueta,
                totales_por_moneda: resultado.totalesPorMoneda,
                movimientos: resultado.movimientos.map((g) => ({
                    id: g.id,
                    monto: Number(g.monto.toFixed(2)),
                    moneda: g.moneda,
                    categoria: g.categoria,
                    descripcion: g.descripcion,
                    fecha_caracas: formatearFechaCaracas(g.fecha)
                }))
            };
        }

        default:
            return { ok: false, error: `Herramienta desconocida: ${nombre}` };
    }
}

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

function obtenerMensajeErrorSecretaria(error) {
    const detalle = extraerDetalleError(error);

    if (detalle.includes('503') || detalle.includes('high demand') || detalle.includes('unavailable')) {
        return 'El servicio de procesamiento está saturado en este momento. Intenta nuevamente en unos segundos.';
    }

    if (
        detalle.includes('429') ||
        detalle.includes('quota') ||
        detalle.includes('resource_exhausted') ||
        detalle.includes('rate limit')
    ) {
        return 'Se alcanzó el límite temporal de consultas. Intenta nuevamente en un par de minutos.';
    }

    if (
        detalle.includes('timeout') ||
        detalle.includes('timed out') ||
        detalle.includes('aborterror') ||
        detalle.includes('deadline') ||
        detalle.includes('fetch failed') ||
        detalle.includes('network')
    ) {
        return 'Error de conexión al procesar la solicitud. Vuelve a intentarlo.';
    }

    return 'No se pudo completar la solicitud por un error interno. Intenta nuevamente.';
}

const esperar = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function ejecutarConFallbackYHerramientas(baseContents, contextoDb) {
    let ultimoError = null;
    const systemInstruction = construirSystemInstructionSecretaria();

    for (let i = 0; i < PERFILES_MODELOS_GEMINI.length; i += 1) {
        const perfil = PERFILES_MODELOS_GEMINI[i];
        const hayRespaldo = i < PERFILES_MODELOS_GEMINI.length - 1;

        try {
            const turnContents = [...baseContents];

            for (let ronda = 0; ronda < MAX_TOOL_ROUNDS; ronda += 1) {
                const response = await ai.models.generateContent({
                    model: perfil.model,
                    contents: turnContents,
                    config: {
                        systemInstruction,
                        maxOutputTokens: perfil.maxOutputTokens,
                        thinkingConfig: {
                            thinkingLevel: perfil.thinkingLevel
                        },
                        tools: [
                            {
                                functionDeclarations: DECLARACIONES_HERRAMIENTAS
                            }
                        ],
                        abortSignal: AbortSignal.timeout(perfil.timeoutMs)
                    }
                });

                const calls = response.functionCalls;

                if (Array.isArray(calls) && calls.length > 0) {
                    const modelContent = response.candidates?.[0]?.content;
                    if (modelContent) {
                        turnContents.push(modelContent);
                    } else {
                        turnContents.push({
                            role: 'model',
                            parts: calls.map((call) => ({ functionCall: call }))
                        });
                    }

                    const responseParts = calls.map((call) => {
                        const resultado = ejecutarFuncionHerramienta(
                            call.name,
                            call.args || {},
                            contextoDb
                        );
                        return {
                            functionResponse: {
                                name: call.name,
                                response: resultado,
                                ...(call.id ? { id: call.id } : {})
                            }
                        };
                    });

                    turnContents.push({
                        role: 'user',
                        parts: responseParts
                    });
                    continue;
                }

                const textoLimpio = limpiarEmojis(response.text || '');
                if (!textoLimpio) {
                    const errVacio = new Error('RESPUESTA_VACIA');
                    errVacio.status = 503;
                    throw errVacio;
                }

                if (i > 0) {
                    console.log(`[Secretaria AI] Respuesta generada con respaldo: ${perfil.model}`);
                }

                return textoLimpio;
            }

            throw new Error('Se excedió el máximo de rondas de herramientas.');
        } catch (error) {
            ultimoError = error;

            if (!hayRespaldo || !esErrorReintentable(error)) {
                throw error;
            }

            const siguientePerfil = PERFILES_MODELOS_GEMINI[i + 1];
            const codigoError = error?.status || error?.code;

            console.warn(
                `[Secretaria AI] ${perfil.model} falló (${codigoError || error?.message || 'error'}). Saltando a ${siguientePerfil.model}...`
            );

            if (codigoError === 503 || codigoError === 429) {
                await esperar(Math.min(500 * (i + 1), 2000));
            }
        }
    }

    throw ultimoError;
}

function obtenerMemoriaSecretaria(botState, memoryKey, now) {
    if (!botState.secMemory) {
        botState.secMemory = new Map();
    }

    for (const [key, entry] of botState.secMemory.entries()) {
        if (now - entry.updatedAt > MEMORY_TTL_MS) {
            botState.secMemory.delete(key);
        }
    }

    if (!botState.secMemory.has(memoryKey)) {
        if (botState.secMemory.size >= MAX_MEMORY_ENTRIES) {
            botState.secMemory.delete(botState.secMemory.keys().next().value);
        }
        botState.secMemory.set(memoryKey, {
            messages: [],
            updatedAt: now
        });
    }

    return botState.secMemory.get(memoryKey);
}

export const secretariaCmd = {
    name: 'secretaria',
    triggers: ['!sec'],
    cooldown: 3 * 1000,
    onlyAuthorized: true,
    onlyGroup: false,
    onlyPrivate: true,

    async execute(ctx) {
        const { sock, msg, chatId, rawText, timeNow, botState } = ctx;

        if (!SETTINGS.gemini.apiKey) {
            console.error('Falta GEMINI_API_KEY en el archivo .env');
            await safelyResponse(
                sock,
                msg,
                'Falta configurar GEMINI_API_KEY en el servidor.',
                true
            );
            return;
        }

        const promptUsuario = rawText.replace(/^!sec\b/i, '').trim();

        if (!promptUsuario) {
            await safelyResponse(
                sock,
                msg,
                'Indica la instrucción después de *!sec* (recordatorios, agenda o registro/consulta de gastos).',
                true
            );
            return;
        }

        const variantes =
            ctx.senderIdentities ||
            (await obtenerVariantesUsuario(sock, chatId, ctx.senderAlt || msg.key?.remoteJidAlt));

        // Normalización canónica a @lid para Baileys v7
        const canonicalChatId = variantes?.lid || jidNormalizedUser(chatId);
        const allChatIds = [...new Set([canonicalChatId, jidNormalizedUser(chatId), ...(variantes?.jids || [])])];

        if (promptUsuario.toLowerCase() === 'reset') {
            botState.secMemory?.delete(canonicalChatId);
            await safelyResponse(
                sock,
                msg,
                'Contexto de conversación reiniciado.',
                true
            );
            return;
        }

        if (promptUsuario.length > MAX_INPUT_CHARS) {
            await safelyResponse(
                sock,
                msg,
                `El mensaje excede el límite permitido (${promptUsuario.length}/${MAX_INPUT_CHARS} caracteres).`,
                true
            );
            return;
        }

        if (peticionesEnCurso.has(canonicalChatId)) {
            return;
        }

        peticionesEnCurso.add(canonicalChatId);

        try {
            await marcarLeidoSeguro(sock, msg);
            await actualizarPresenciaSegura(sock, chatId, 'composing');

            const registroMemoria = obtenerMemoriaSecretaria(botState, canonicalChatId, timeNow);

            const nuevoTurnoUsuario = {
                role: 'user',
                parts: [{ text: promptUsuario }]
            };

            const ventanaEnvio = [...registroMemoria.messages, nuevoTurnoUsuario].slice(-MAX_HISTORY_MESSAGES);
            while (ventanaEnvio.length > 1 && ventanaEnvio[0].role !== 'user') {
                ventanaEnvio.shift();
            }

            const respuestaFinal = await ejecutarConFallbackYHerramientas(ventanaEnvio, {
                canonicalChatId,
                allChatIds
            });

            registroMemoria.messages = [
                ...registroMemoria.messages,
                nuevoTurnoUsuario,
                { role: 'model', parts: [{ text: respuestaFinal }] }
            ].slice(-MAX_HISTORY_MESSAGES);
            registroMemoria.updatedAt = Date.now();

            await actualizarPresenciaSegura(sock, chatId, 'paused');
            await sock.sendMessage(
                chatId,
                { text: respuestaFinal },
                { quoted: msg }
            );
        } catch (error) {
            console.error('Error en comando secretaria (!sec):', error?.message || error);
            await actualizarPresenciaSegura(sock, chatId, 'paused');
            await safelyResponse(sock, msg, obtenerMensajeErrorSecretaria(error), true);
        } finally {
            peticionesEnCurso.delete(canonicalChatId);
        }
    }
};