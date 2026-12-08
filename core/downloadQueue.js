const MAX_CONCURRENTES = 1;
const MAX_EN_ESPERA = 3;

let activos = 0;
const cola = [];

export class ColaDescargasLlenaError extends Error {
    constructor() {
        super('La cola de descargas está llena');
        this.name = 'ColaDescargasLlenaError';
    }
}

export function obtenerEstadoColaDescarga() {
    return {
        activos,
        enEspera: cola.length,
        maxConcurrentes: MAX_CONCURRENTES,
        maxEnEspera: MAX_EN_ESPERA
    };
}

export async function ejecutarEnColaDescarga(tarea) {
    if (activos >= MAX_CONCURRENTES) {
        if (cola.length >= MAX_EN_ESPERA) {
            throw new ColaDescargasLlenaError();
        }
        await new Promise((resolve) => cola.push(resolve));
    }

    activos += 1;
    try {
        return await tarea();
    } finally {
        activos = Math.max(0, activos - 1);
        const siguiente = cola.shift();
        if (siguiente) {
            siguiente();
        }
    }
}