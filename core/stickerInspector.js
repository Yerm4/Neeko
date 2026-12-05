import fs from 'node:fs';

export function inspeccionarBufferWebp(webpBuffer, origen = 'Buffer') {
    const resultado = {
        origen,
        valido: false,
        tamanoKB: 0,
        chunks: [],
        tieneVP8X: false,
        flagExifActivo: false,
        flagAnimActivo: false,
        tieneChunkExif: false,
        exifTagHex: null,
        esTagWhatsApp: false,
        jsonExif: null,
        errores: []
    };

    if (!Buffer.isBuffer(webpBuffer) || webpBuffer.length < 12) {
        resultado.errores.push('Buffer vacío o menor a 12 bytes.');
        return resultado;
    }

    resultado.tamanoKB = Number((webpBuffer.length / 1024).toFixed(2));

    const riff = webpBuffer.toString('ascii', 0, 4);
    const webp = webpBuffer.toString('ascii', 8, 12);
    if (riff !== 'RIFF' || webp !== 'WEBP') {
        resultado.errores.push(`Cabecera inválida (${riff}/${webp}).`);
        return resultado;
    }

    resultado.valido = true;

    let offset = 12;
    let exifPayload = null;

    while (offset + 8 <= webpBuffer.length) {
        const fourCC = webpBuffer.toString('ascii', offset, offset + 4);
        const size = webpBuffer.readUInt32LE(offset + 4);

        if (offset + 8 + size > webpBuffer.length) {
            resultado.errores.push(`Chunk '${fourCC}' truncado en offset ${offset}.`);
            break;
        }

        const payload = webpBuffer.subarray(offset + 8, offset + 8 + size);
        resultado.chunks.push(`${fourCC}(${size}B)`);

        if (fourCC === 'VP8X' && payload.length >= 10) {
            resultado.tieneVP8X = true;
            const flags = payload[0];
            resultado.flagExifActivo = Boolean(flags & 0x08);
            resultado.flagAnimActivo = Boolean(flags & 0x02);
        }

        if (fourCC === 'EXIF') {
            resultado.tieneChunkExif = true;
            exifPayload = payload;
        }

        offset += 8 + size + (size & 1);
    }

    if (!resultado.tieneVP8X) {
        resultado.errores.push('Falta el chunk VP8X (sin él, WhatsApp ignora EXIF).');
    } else if (!resultado.flagExifActivo) {
        resultado.errores.push('El bit EXIF (0x08) está apagado en VP8X.');
    }

    if (!resultado.tieneChunkExif || !exifPayload) {
        resultado.errores.push('No existe chunk EXIF en el WebP final.');
        return resultado;
    }

    if (exifPayload.length < 22) {
        resultado.errores.push(`Chunk EXIF demasiado corto (${exifPayload.length}B).`);
        return resultado;
    }

    const tagLE = exifPayload.readUInt16LE(10);
    resultado.exifTagHex = `0x${tagLE.toString(16).padStart(4, '0')}`;
    resultado.esTagWhatsApp = tagLE === 0x5741;

    if (!resultado.esTagWhatsApp) {
        resultado.errores.push(
            `Tag EXIF incorrecto (${resultado.exifTagHex}). WhatsApp exige 0x5741 (bytes 0x41 0x57).`
        );
    }

    const jsonLength = exifPayload.readUInt32LE(14);
    const dataOffset = exifPayload.readUInt32LE(18);

    if (dataOffset + jsonLength > exifPayload.length) {
        resultado.errores.push(
            `Offset/longitud JSON fuera de rango (offset=${dataOffset}, len=${jsonLength}, total=${exifPayload.length}).`
        );
        return resultado;
    }

    const jsonStr = exifPayload.subarray(dataOffset, dataOffset + jsonLength).toString('utf8');
    try {
        resultado.jsonExif = JSON.parse(jsonStr);
    } catch (err) {
        resultado.errores.push(`JSON EXIF inválido: ${err.message}`);
    }

    return resultado;
}

export function auditarFlujoSticker({
    etapaEntrada,
    bufferPostFfmpeg,
    bufferPostExif,
    archivoGuardadoPath,
    respuestaBaileys
}) {
    console.log('\n================ [AUDITORÍA DE STICKER] ================');

    if (etapaEntrada) {
        console.log('1) Entrada:', JSON.stringify(etapaEntrada));
    }

    if (bufferPostFfmpeg) {
        const pre = inspeccionarBufferWebp(bufferPostFfmpeg, 'Post-FFmpeg');
        console.log(`2) Salida FFmpeg: ${pre.tamanoKB} KB | Chunks: ${pre.chunks.join(' -> ')}`);
    }

    if (bufferPostExif) {
        const post = inspeccionarBufferWebp(bufferPostExif, 'Post-EXIF');
        console.log(
            `3) Post-EXIF: ${post.tamanoKB} KB | VP8X=${post.tieneVP8X} | BitEXIF=${post.flagExifActivo} | Tag=${post.exifTagHex} (WA=${post.esTagWhatsApp})`
        );
        console.log('   JSON incrustado:', post.jsonExif || 'NINGUNO');
        if (post.errores.length > 0) {
            console.warn('   ⚠️ Errores detectados Post-EXIF:', post.errores);
        }
    }

    if (archivoGuardadoPath) {
        if (fs.existsSync(archivoGuardadoPath)) {
            const diskBuf = fs.readFileSync(archivoGuardadoPath);
            const disco = inspeccionarBufferWebp(diskBuf, 'Archivo en disco');
            console.log(
                `4) Disco (${archivoGuardadoPath}): OK (${disco.tamanoKB} KB) | Tag=${disco.exifTagHex} | Pack="${disco.jsonExif?.['sticker-pack-name'] || 'N/A'}" | Autor="${disco.jsonExif?.['sticker-pack-publisher'] || 'N/A'}"`
            );
        } else {
            console.warn(`4) Disco: No existe el archivo ${archivoGuardadoPath}`);
        }
    }

    if (respuestaBaileys) {
        const st = respuestaBaileys?.message?.stickerMessage;
        console.log('5) Baileys sendMessage:', {
            msgId: respuestaBaileys?.key?.id || null,
            tieneStickerMessage: Boolean(st),
            isAnimated: st?.isAnimated ?? null,
            mimetype: st?.mimetype ?? null,
            fileLength: st?.fileLength ? Number(st.fileLength) : null
        });
    }

    console.log('========================================================\n');
}