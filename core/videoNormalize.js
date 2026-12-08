import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export async function inspeccionarMedia(rutaArchivo) {
    try {
        const { stdout: vOut } = await execFileAsync(
            'ffprobe',
            [
                '-v', 'error',
                '-select_streams', 'v:0',
                '-show_entries', 'stream=codec_name,pix_fmt,width,height',
                '-of', 'default=noprint_wrappers=1:nokey=1',
                rutaArchivo
            ],
            { timeout: 12_000 }
        );

        const [vCodec = '', pixFmt = '', widthRaw = '0', heightRaw = '0'] = vOut
            .trim()
            .split(/\r?\n/);

        const { stdout: aOut } = await execFileAsync(
            'ffprobe',
            [
                '-v', 'error',
                '-select_streams', 'a:0',
                '-show_entries', 'stream=codec_name',
                '-of', 'default=noprint_wrappers=1:nokey=1',
                rutaArchivo
            ],
            { timeout: 12_000 }
        );

        const aCodec = aOut.trim().split(/\r?\n/)[0] || '';

        return {
            vCodec: vCodec.trim(),
            pixFmt: pixFmt.trim(),
            width: Number(widthRaw) || 0,
            height: Number(heightRaw) || 0,
            aCodec: aCodec.trim()
        };
    } catch {
        return { vCodec: '', pixFmt: '', width: 0, height: 0, aCodec: '' };
    }
}

/**
 * Normaliza un archivo de video para que sea 100% compatible con WhatsApp.
 * Devuelve { hasAudio, reencoded } para que comandos como !x detecten GIFs sin audio.
 */
export async function asegurarVideoCompatibleWhatsApp(
    rutaEntrada,
    rutaSalida,
    { forceBaseline = false, timeoutMs = 120_000 } = {}
) {
    const { vCodec, pixFmt, width, height, aCodec } = await inspeccionarMedia(rutaEntrada);

    const dimensionesPares = width > 0 && height > 0 && width % 2 === 0 && height % 2 === 0;
    const videoOk = vCodec === 'h264' && pixFmt === 'yuv420p' && dimensionesPares;
    const hasAudio = Boolean(aCodec);
    const audioOk = !hasAudio || aCodec === 'aac' || aCodec === 'mp3';

    let argsFfmpeg;
    let reencoded = false;

    if (videoOk && audioOk && !forceBaseline) {
        argsFfmpeg = ['-y', '-i', rutaEntrada, '-c', 'copy', '-movflags', '+faststart', rutaSalida];
    } else if (videoOk && !forceBaseline) {
        argsFfmpeg = [
            '-y',
            '-i', rutaEntrada,
            '-c:v', 'copy',
            '-c:a', 'aac',
            '-b:a', '128k',
            '-movflags', '+faststart',
            rutaSalida
        ];
    } else {
        reencoded = true;
        argsFfmpeg = [
            '-y',
            '-i', rutaEntrada,
            '-c:v', 'libx264',
            '-preset', 'veryfast',
            '-crf', '24',
            ...(forceBaseline ? ['-profile:v', 'baseline', '-level', '3.1'] : []),
            '-pix_fmt', 'yuv420p',
            '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
            ...(hasAudio ? ['-c:a', 'aac', '-b:a', '128k'] : ['-an']),
            '-movflags', '+faststart',
            rutaSalida
        ];
    }

    await execFileAsync('ffmpeg', argsFfmpeg, {
        timeout: timeoutMs,
        maxBuffer: 10 * 1024 * 1024
    });

    return { hasAudio, reencoded };
}