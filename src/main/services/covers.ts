import {join} from "node:path";
import {Readable} from "node:stream";
import {randomUUID} from "node:crypto";
import {createReadStream} from "node:fs";
import {link, open, readFile, rm, writeFile} from "node:fs/promises";


const immutableCache = "private, max-age=31536000, immutable";
const allowedThumbnailWidths = new Set(["96", "384"]);
const maxAspectRatio = 4;


interface CoverPayload {
    data: Uint8Array;
    contentType: string;
}


interface ImageFormat {
    extension: string;
    contentType: string;
}


export type CoverResizer = (data: Buffer, targetWidth: number) => Buffer | Uint8Array | undefined | Promise<Buffer | Uint8Array | undefined>;


function detectImageFormat(data: Uint8Array): ImageFormat | undefined {
    if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
        return { extension: "jpg", contentType: "image/jpeg" };
    }

    if (
        data.length >= 8
        && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47
        && data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a
    ) {
        return { extension: "png", contentType: "image/png" };
    }

    if (
        data.length >= 12
        && data[0] === 0x52 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x46
        && data[8] === 0x57 && data[9] === 0x45 && data[10] === 0x42 && data[11] === 0x50
    ) {
        return { extension: "webp", contentType: "image/webp" };
    }

    if (
        data.length >= 6
        && data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x38
        && (data[4] === 0x37 || data[4] === 0x39) && data[5] === 0x61
    ) {
        return { extension: "gif", contentType: "image/gif" };
    }

    if (data.length >= 2 && data[0] === 0x42 && data[1] === 0x4d) {
        return { extension: "bmp", contentType: "image/bmp" };
    }

    if (
        data.length >= 4
        && (
            (data[0] === 0x49 && data[1] === 0x49 && data[2] === 0x2a && data[3] === 0x00)
            || (data[0] === 0x4d && data[1] === 0x4d && data[2] === 0x00 && data[3] === 0x2a)
        )
    ) {
        return { extension: "tif", contentType: "image/tiff" };
    }

    return undefined;
}


export function imageExtension(data: Uint8Array): string | undefined {
    return detectImageFormat(data)?.extension;
}


export function imageContentType(data: Uint8Array): string {
    return detectImageFormat(data)?.contentType ?? "application/octet-stream";
}


export function thumbnailDimensions(width: number, height: number, target: number): { width: number; height: number } | undefined {
    if (width <= 0 || height <= 0 || target <= 0) return undefined;

    const coverScale = Math.max(target / width, target / height);
    const boundScale = (target * maxAspectRatio) / Math.max(width, height);
    const scale = Math.min(1, coverScale, boundScale);
    const nextWidth = Math.max(1, Math.round(width * scale));
    const nextHeight = Math.max(1, Math.round(height * scale));

    if (nextWidth >= width && nextHeight >= height) return undefined;

    return { width: nextWidth, height: nextHeight };
}


export class CoverService {
    private readonly directory: string;
    private readonly resize: CoverResizer;
    private readonly pending = new Map<string, Promise<CoverPayload>>();

    constructor(directory: string, resize: CoverResizer) {
        this.directory = directory;
        this.resize = resize;
    }

    async serve(url: URL, request: Request): Promise<Response> {
        if (request.method !== "GET" && request.method !== "HEAD") {
            return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
        }

        const hash = url.pathname.slice(1);
        if (!/^[a-f0-9]{64}$/.test(hash)) {
            return new Response("Not found", { status: 404 });
        }

        const widthParam = url.searchParams.get("w");
        if (widthParam === null) {
            return this.serveOriginal(hash, request);
        }

        if (!allowedThumbnailWidths.has(widthParam)) {
            return new Response("Invalid cover size", { status: 400 });
        }

        const payload = await this.thumbnail(hash, Number(widthParam));
        const headers = new Headers({
            "Cache-Control": immutableCache,
            "Content-Type": payload.contentType,
            "Content-Length": String(payload.data.byteLength),
        });

        if (request.method === "HEAD") {
            return new Response(null, { headers });
        }

        const body = payload.data.buffer instanceof ArrayBuffer
            && payload.data.byteOffset === 0
            && payload.data.byteLength === payload.data.buffer.byteLength
            ? new Uint8Array(payload.data.buffer)
            : new Uint8Array(payload.data);

        return new Response(body, { headers });
    }

    private async serveOriginal(hash: string, request: Request): Promise<Response> {
        const path = join(this.directory, hash);
        const handle = await open(path, "r");
        let size = 0;
        const header = new Uint8Array(12);
        let bytesRead = 0;

        try {
            const info = await handle.stat();
            if (!info.isFile()) {
                return new Response("Cover not found", { status: 404 });
            }

            size = info.size;
            if (size > 0) {
                bytesRead = (await handle.read(header, 0, Math.min(header.length, size), 0)).bytesRead;
            }
        }
        finally {
            await handle.close();
        }

        const headers = new Headers({
            "Cache-Control": immutableCache,
            "Content-Length": String(size),
            "Content-Type": imageContentType(header.subarray(0, bytesRead)),
        });

        if (request.method === "HEAD" || size === 0 || request.signal.aborted) {
            return new Response(null, { headers });
        }

        const stream = createReadStream(path);
        const abort = () => stream.destroy();

        request.signal.addEventListener("abort", abort, { once: true });
        stream.once("close", () => request.signal.removeEventListener("abort", abort));

        return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, { headers });
    }

    private async thumbnail(hash: string, width: number): Promise<CoverPayload> {
        const target = join(this.directory, `${hash}-${width}.jpg`);
        try {
            return { data: await readFile(target), contentType: "image/jpeg" };
        }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }

        const key = `${hash}:${width}`;
        const active = this.pending.get(key);
        if (active) return active;

        const work = this.generateThumbnail(hash, width, target).finally(() => {
            this.pending.delete(key);
        });
        this.pending.set(key, work);
        return work;
    }

    private async generateThumbnail(hash: string, width: number, target: string): Promise<CoverPayload> {
        const original = await readFile(join(this.directory, hash));
        const resized = await this.resize(original, width);
        if (!resized || resized.byteLength === 0) {
            return { data: original, contentType: imageContentType(original) };
        }

        const temporary = join(this.directory, ".thumb-" + randomUUID() + ".tmp");
        try {
            await writeFile(temporary, resized, { flag: "wx" });
            await link(temporary, target).catch((error: NodeJS.ErrnoException) => {
                if (error.code !== "EEXIST") throw error;
            });
        }
        catch (error) {
            console.warn("Could not cache cover thumbnail:", error);
        }
        finally {
            await rm(temporary, { force: true }).catch(() => undefined);
        }

        return { data: resized, contentType: "image/jpeg" };
    }
}
