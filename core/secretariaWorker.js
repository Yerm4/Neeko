import {
    obtenerRecordatoriosVencidos,
    marcarRecordatorioCompletado,
    revertirRecordatorioPendiente
} from '#core/database.js';
import { obtenerVariantesUsuario } from '#core/helpers.js';
import { rawError } from '#core/debug.js';

const INTERVALO_VIGILANTE_MS = 30 * 1000;

let vigilanteTimer = null;
let cicloEnCurso = false;
const enviandoIds = new Set();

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

async function enviarAvisoRecordatorio(sock, row) {
    const horaTexto = formatearFechaCaracas(row.fecha_ejecucion);
    const texto = `*Recordatorio programado*\n${row.mensaje}\n_Programado para: ${horaTexto}_`;

    try {
        await sock.sendMessage(row.chat_id, { text: texto });
        return;
    } catch (errPrincipal) {
        const variantes = await obtenerVariantesUsuario(sock, row.chat_id);
        const alterno = [...variantes.jids].find((j) => j !== row.chat_id);

        if (!alterno) {
            throw errPrincipal;
        }

        await sock.sendMessage(alterno, { text: texto });
    }
}

async function revisarRecordatoriosPendientes(sock, isActiveSocket) {
    if (cicloEnCurso) return;
    if (typeof isActiveSocket === 'function' && !isActiveSocket()) return;

    cicloEnCurso = true;
    try {
        const vencidos = obtenerRecordatoriosVencidos(Date.now());
        if (!vencidos.length) return;

        for (const row of vencidos) {
            if (typeof isActiveSocket === 'function' && !isActiveSocket()) break;
            if (enviandoIds.has(row.id)) continue;

            // Reclamo atómico en SQLite antes de enviar para impedir duplicados
            const reclamado = marcarRecordatorioCompletado(row.id);
            if (!reclamado) continue;

            enviandoIds.add(row.id);
            try {
                await enviarAvisoRecordatorio(sock, row);
            } catch (err) {
                revertirRecordatorioPendiente(row.id);
                rawError(`[Secretaria Worker] No se pudo enviar recordatorio #${row.id}:`, err);
            } finally {
                enviandoIds.delete(row.id);
            }
        }
    } catch (err) {
        rawError('[Secretaria Worker] Error revisando recordatorios:', err);
    } finally {
        cicloEnCurso = false;
    }
}

export function iniciarVigilanteSecretaria(sock, { isActiveSocket } = {}) {
    detenerVigilanteSecretaria();

    // Primera revisión inmediata al abrir la conexión (por si venció algo durante un reinicio)
    revisarRecordatoriosPendientes(sock, isActiveSocket).catch(() => {});

    vigilanteTimer = setInterval(() => {
        revisarRecordatoriosPendientes(sock, isActiveSocket).catch(() => {});
    }, INTERVALO_VIGILANTE_MS);

    vigilanteTimer.unref?.();
}

export function detenerVigilanteSecretaria() {
    if (vigilanteTimer) {
        clearInterval(vigilanteTimer);
        vigilanteTimer = null;
    }
}