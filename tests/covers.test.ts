import {test} from "node:test";
import {join} from "node:path";
import {tmpdir} from "node:os";
import assert from "node:assert/strict";
import {mkdtemp, readdir, rm, writeFile} from "node:fs/promises";
import {CoverService, imageContentType, imageExtension, thumbnailDimensions} from "../src/main/services/covers.ts";


const sampleHash = "a".repeat(64);
const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
const webpBytes = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);


void test("imageContentType recognizes common embedded image headers", () => {
    assert.equal(imageContentType(jpegBytes), "image/jpeg");
    assert.equal(imageContentType(pngBytes), "image/png");
    assert.equal(imageContentType(webpBytes), "image/webp");
    assert.equal(imageContentType(Buffer.from("GIF89a")), "image/gif");
    assert.equal(imageContentType(Buffer.from("BM\x00\x00")), "image/bmp");
    assert.equal(imageContentType(Buffer.from([0x49, 0x49, 0x2a, 0x00])), "image/tiff");
    assert.equal(imageContentType(Buffer.from("unknown")), "application/octet-stream");
    assert.equal(imageExtension(jpegBytes), "jpg");
    assert.equal(imageExtension(pngBytes), "png");
    assert.equal(imageExtension(webpBytes), "webp");
    assert.equal(imageExtension(Buffer.from("unknown")), undefined);
});


void test("thumbnailDimensions preserves aspect ratio without upscaling and bounds extremes", () => {
    assert.deepEqual(thumbnailDimensions(1000, 1000, 96), { width: 96, height: 96 });
    assert.deepEqual(thumbnailDimensions(1280, 720, 96), { width: 171, height: 96 });
    assert.deepEqual(thumbnailDimensions(720, 1280, 384), { width: 384, height: 683 });
    assert.deepEqual(thumbnailDimensions(4000, 80, 96), { width: 384, height: 8 });
    assert.equal(thumbnailDimensions(80, 80, 96), undefined);
    assert.equal(thumbnailDimensions(96, 96, 96), undefined);
    assert.equal(thumbnailDimensions(0, 100, 96), undefined);
});


void test("CoverService caches resized thumbnails, deduplicates in-flight work, and sets Content-Type", async () => {
    const directory = await mkdtemp(join(tmpdir(), "btunes-cover-service-"));

    try {
        await writeFile(join(directory, sampleHash), pngBytes);
        const thumbnailBytes = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x01, 0x02]);
        let resizeCalls = 0;
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });

        const service = new CoverService(directory, async (_data, width) => {
            resizeCalls++;
            assert.equal(width, 96);
            await gate;
            return thumbnailBytes;
        });

        const originalUrl = new URL(`btunes://cover/${sampleHash}`);
        const originalResponse = await service.serve(originalUrl, new Request(originalUrl));
        assert.equal(originalResponse.status, 200);
        assert.equal(originalResponse.headers.get("Content-Type"), "image/png");
        assert.equal(originalResponse.headers.get("Cache-Control"), "private, max-age=31536000, immutable");
        assert.deepEqual(Buffer.from(await originalResponse.arrayBuffer()), pngBytes);

        const thumbUrl = new URL(`btunes://cover/${sampleHash}?w=96`);
        const first = service.serve(thumbUrl, new Request(thumbUrl));
        const second = service.serve(thumbUrl, new Request(thumbUrl));
        release();
        const [firstResponse, secondResponse] = await Promise.all([first, second]);

        assert.equal(resizeCalls, 1, "Concurrent thumbnail requests should coalesce");
        assert.equal(firstResponse.headers.get("Content-Type"), "image/jpeg");
        assert.deepEqual(Buffer.from(await firstResponse.arrayBuffer()), thumbnailBytes);
        assert.deepEqual(Buffer.from(await secondResponse.arrayBuffer()), thumbnailBytes);
        assert.deepEqual((await readdir(directory)).sort(), [sampleHash, `${sampleHash}-96.jpg`].sort());

        const cachedResponse = await service.serve(thumbUrl, new Request(thumbUrl));
        assert.equal(resizeCalls, 1, "Subsequent requests should read from the disk cache");
        assert.deepEqual(Buffer.from(await cachedResponse.arrayBuffer()), thumbnailBytes);

        const invalidSizeUrl = new URL(`btunes://cover/${sampleHash}?w=123`);
        const invalidResponse = await service.serve(invalidSizeUrl, new Request(invalidSizeUrl));
        assert.equal(invalidResponse.status, 400);
    }
    finally {
        await rm(directory, { recursive: true, force: true });
    }
});


void test("CoverService falls back to original bytes when resize returns undefined", async () => {
    const directory = await mkdtemp(join(tmpdir(), "btunes-cover-fallback-"));

    try {
        await writeFile(join(directory, sampleHash), webpBytes);
        const service = new CoverService(directory, () => undefined);
        const url = new URL(`btunes://cover/${sampleHash}?w=384`);
        const response = await service.serve(url, new Request(url));

        assert.equal(response.status, 200);
        assert.equal(response.headers.get("Content-Type"), "image/webp");
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), webpBytes);
        assert.deepEqual(await readdir(directory), [sampleHash]);
    }
    finally {
        await rm(directory, { recursive: true, force: true });
    }
});
