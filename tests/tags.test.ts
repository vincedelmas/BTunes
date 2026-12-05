import {test} from "node:test";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {promisify} from "node:util";
import {createHash} from "node:crypto";
import assert from "node:assert/strict";
import {parseFile} from "music-metadata";
import {execFile} from "node:child_process";
import {TagService} from "../src/main/services/tags.ts";
import {tagPatchSchema} from "../src/shared/schemas/tags.ts";
import {LibraryService} from "../src/main/services/library.ts";
import {normalizeArtwork} from "../src/main/services/artwork.ts";
import {LibraryRepository} from "../src/main/repositories/library.ts";
import {appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile} from "node:fs/promises";

const run = promisify(execFile);

function readComment(metadata: Awaited<ReturnType<typeof parseFile>>) {
    const common = metadata.common.comment?.[0]?.text;
    if (common !== undefined) return common;

    // FFmpeg 6.x encodes bare `-metadata comment=...` as TXXX:comment instead of COMM.
    const frames = Object.values(metadata.native).flat();
    const custom = frames.find((tag) => tag.id === "TXXX:comment");
    return typeof custom?.value === "string" ? custom.value : undefined;
}

function decodeSynchsafe(buffer: Buffer, offset: number) {
    return (buffer[offset] << 21) | (buffer[offset + 1] << 14) | (buffer[offset + 2] << 7) | buffer[offset + 3];
}

function writeSynchsafe(buffer: Buffer, offset: number, value: number) {
    buffer[offset] = (value >> 21) & 0x7f;
    buffer[offset + 1] = (value >> 14) & 0x7f;
    buffer[offset + 2] = (value >> 7) & 0x7f;
    buffer[offset + 3] = value & 0x7f;
}

function patchId3v23ApicMime(file: Buffer, occurrence: number, fromMime: string, toMime: string) {
    let searchFrom = 10;
    let apic = -1;

    for (let index = 0; index <= occurrence; index++) {
        apic = file.indexOf("APIC", searchFrom);
        assert.ok(apic >= 10, `Expected APIC frame #${occurrence}`);
        searchFrom = apic + 4;
    }

    const mimeOffset = file.indexOf(fromMime, apic + 10);
    assert.ok(mimeOffset > apic, `Expected MIME ${fromMime} inside APIC frame #${occurrence}`);

    const replacement = Buffer.from(toMime);
    const delta = replacement.length - fromMime.length;
    const patched = Buffer.concat([
        file.subarray(0, mimeOffset),
        replacement,
        file.subarray(mimeOffset + fromMime.length),
    ]);

    patched.writeUInt32BE(file.readUInt32BE(apic + 4) + delta, apic + 4);
    writeSynchsafe(patched, 6, decodeSynchsafe(file, 6) + delta);
    return patched;
}

function patchFlacPictureMime(file: Buffer, fromMime: string, toMime: string, zeroDimensions = false) {
    const mimeOffset = file.indexOf(fromMime);
    assert.ok(mimeOffset >= 12, `Expected FLAC picture MIME ${fromMime}`);

    const descriptionLength = file.readUInt32BE(mimeOffset + fromMime.length);
    const replacement = Buffer.from(toMime);
    const delta = replacement.length - fromMime.length;
    const patched = Buffer.concat([
        file.subarray(0, mimeOffset),
        replacement,
        file.subarray(mimeOffset + fromMime.length),
    ]);

    patched.writeUInt32BE(replacement.length, mimeOffset - 4);
    patched.writeUInt32BE(file.readUInt32BE(mimeOffset - 12) + delta, mimeOffset - 12);

    if (zeroDimensions) {
        const dimensionsOffset = mimeOffset + replacement.length + 4 + descriptionLength;
        patched.writeUInt32BE(0, dimensionsOffset);
        patched.writeUInt32BE(0, dimensionsOffset + 4);
    }

    return patched;
}

async function fixture() {
    const root = await mkdtemp(join(tmpdir(), "btunes-tags-"));
    const wav = Buffer.alloc(44 + 16000);
    wav.write("RIFF", 0);
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(8000, 24);
    wav.writeUInt32LE(16000, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write("data", 36);
    wav.writeUInt32LE(16000, 40);
    await writeFile(join(root, "source.wav"), wav);
    await run("ffmpeg", [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=green:s=32x32",
        "-frames:v",
        "1",
        join(root, "cover.png"),
    ]);

    const repo = new LibraryRepository(":memory:");

    async function index(path: string) {
        const metadata = await parseFile(path);
        repo.upsert({
            path,
            title: metadata.common.title || "Untitled",
            artist: metadata.common.artist || "Unknown artist",
            album: metadata.common.album || "Unknown album",
            genre: metadata.common.genre?.[0] || "Uncategorized",
            year: metadata.common.year || 0,
            duration: metadata.format.duration || 0,
            cover: null,
            size: (await readFile(path)).length,
        });
    }

    async function create(extension: "mp3" | "flac" | "m4a") {
        const path = join(root, "sample." + extension);
        const codec = { mp3: "libmp3lame", flac: "flac", m4a: "aac" }[extension];

        await run("ffmpeg", [
            "-v",
            "error",
            "-i",
            join(root, "source.wav"),
            "-i",
            join(root, "cover.png"),
            "-map",
            "0:a",
            "-map",
            "1:v",
            "-c:a",
            codec,
            "-c:v",
            "copy",
            "-disposition:v",
            "attached_pic",
            "-metadata",
            "title=Before",
            "-metadata",
            "artist=Test artist",
            "-metadata",
            "album=Test album",
            "-metadata",
            "genre=Jazz",
            "-metadata",
            "date=1999",
            "-metadata",
            "track=3",
            "-metadata",
            "comment=Keep this comment",
            path,
        ]);

        await index(path);
        return repo.snapshot().tracks.find((track) => track.path === path)!;
    }

    async function audioHash(path: string) {
        const result = await run("ffmpeg", [
            "-v",
            "error",
            "-i",
            path,
            "-map",
            "0:a",
            "-c",
            "copy",
            "-f",
            "hash",
            "-",
        ]);
        return result.stdout;
    }

    return {
        root,
        repo,
        index,
        create,
        audioHash,
        service: new TagService({ repo, index }, join(root, "backups")),
        async close() {
            repo.db.close();
            await rm(root, { recursive: true, force: true });
        },
    };
}

void test("tag edits round-trip MP3, FLAC, and M4A without changing audio or artwork", async () => {
    const f = await fixture();

    try {
        for (const extension of ["mp3", "flac", "m4a"] as const) {
            const track = await f.create(extension);
            f.repo.favorite(track.id);
            const original = await readFile(track.path);
            const before = await parseFile(track.path);
            const hash = await f.audioHash(track.path);
            const preview = await f.service.preview([track.id], {
                title: "After – 夜",
                genre: "Ambient",
                year: 2026,
            });

            assert.equal(preview.files[0].changes.length, 3);
            assert.deepEqual(
                await readFile(track.path),
                original,
                "Preview must not write the source",
            );

            const result = await f.service.save(preview.token);
            const after = await parseFile(track.path);

            assert.equal(result.updated, 1);
            assert.equal(after.common.title, "After – 夜");
            assert.equal(after.common.genre?.[0], "Ambient");
            assert.equal(after.common.year, 2026);
            assert.equal(after.common.artist, before.common.artist);
            assert.equal(after.common.track.no, 3);
            assert.deepEqual(after.common.comment, before.common.comment);
            assert.ok(before.common.picture?.length);
            assert.deepEqual(after.common.picture, before.common.picture);
            assert.equal(await f.audioHash(track.path), hash);
            assert.equal(f.repo.get(track.id)?.favorite, 1);
            assert.equal(f.repo.get(track.id)?.title, "After – 夜");
            assert.deepEqual(await readdir(join(f.root, "backups")), []);
            await assert.rejects(f.service.save(preview.token), /expired/);
        }
    }
    finally {
        await f.close();
    }
});

void test("batch edits, unchanged previews, and clearing the year", async () => {
    const f = await fixture();

    try {
        const tracks = await Promise.all([f.create("mp3"), f.create("flac")]);
        const preview = await f.service.preview(
            tracks.map((track) => track.id),
            { album: "Shared album", year: 0 },
        );
        assert.equal(preview.files.length, 2);
        assert.equal((await f.service.save(preview.token)).updated, 2);

        for (const track of tracks) {
            assert.equal((await parseFile(track.path)).common.year, undefined);
            assert.equal(f.repo.get(track.id)?.album, "Shared album");
        }

        const unchanged = await f.service.preview([tracks[0].id], {
            album: "Shared album",
        });
        assert.equal(unchanged.files.length, 0);
    }
    finally {
        await f.close();
    }
});

void test("stale previews and unsupported files cannot modify originals", async () => {
    const f = await fixture();

    try {
        const track = await f.create("mp3");
        const preview = await f.service.preview([track.id], {
            title: "Should not be saved",
        });
        await appendFile(track.path, Buffer.from([0]));
        const changed = await readFile(track.path);

        await assert.rejects(f.service.save(preview.token), /changed since/);
        assert.deepEqual(await readFile(track.path), changed);

        await f.index(join(f.root, "source.wav"));
        const wav = f.repo
            .snapshot()
            .tracks.find((item) => item.path.endsWith(".wav"))!;
        await assert.rejects(
            f.service.preview([wav.id], { title: "Unsupported" }),
            /supports MP3/,
        );
        assert.equal(tagPatchSchema.safeParse({ title: "" }).success, false);
        assert.equal(tagPatchSchema.safeParse({}).success, false);
        assert.equal(tagPatchSchema.safeParse({ year: -1 }).success, false);
    }
    finally {
        await f.close();
    }
});

void test("a failure after replacement restores every source in a batch", async () => {
    const f = await fixture();

    try {
        const tracks = await Promise.all([f.create("mp3"), f.create("flac")]);
        const originals = await Promise.all(
            tracks.map((track) => readFile(track.path)),
        );
        let failed = false;
        const service = new TagService(
            {
                repo: f.repo,
                async index(path) {
                    if (!failed) {
                        failed = true;
                        throw new Error("Simulated index failure");
                    }
                    await f.index(path);
                },
            },
            join(f.root, "rollback-backups"),
        );

        const preview = await service.preview(
            tracks.map((track) => track.id),
            { artist: "New artist" },
        );
        await assert.rejects(
            service.save(preview.token),
            /Simulated index failure/,
        );

        for (const [index, track] of tracks.entries()) {
            assert.deepEqual(await readFile(track.path), originals[index]);
            assert.equal(f.repo.get(track.id)?.artist, "Test artist");
        }
        assert.deepEqual(await readdir(join(f.root, "rollback-backups")), []);
    }
    finally {
        await f.close();
    }
});

void test("an incomplete rollback retains the original backup for recovery", async () => {
    const f = await fixture();

    try {
        const track = await f.create("mp3");
        const original = await readFile(track.path);
        const backupRoot = join(f.root, "recovery-backups");
        const service = new TagService({
            repo: f.repo,
            async index() {
                throw new Error("Simulated persistent index failure");
            },
        }, backupRoot);

        const preview = await service.preview([track.id], { artist: "New artist" });
        await assert.rejects(service.save(preview.token), /Original backups:/);
        await service.removeCompletedBackups();

        const backup = join(backupRoot, preview.token, track.id + ".mp3");
        assert.deepEqual(await readFile(backup), original);
    }
    finally {
        await f.close();
    }
});

void test("album artist and a new embedded cover apply to every selected file without changing audio", async () => {
    const f = await fixture();

    try {
        await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=red:s=64x64", "-frames:v", "1", join(f.root, "replacement.png")]);
        const data = await normalizeArtwork(await readFile(join(f.root, "replacement.png")));
        const artwork = { data, hash: createHash("sha256").update(data).digest("hex") };
        const tracks = await Promise.all([f.create("mp3"), f.create("flac"), f.create("m4a")]);
        const hashes = await Promise.all(tracks.map((track) => f.audioHash(track.path)));
        const prepared = await f.service.preview(tracks.map((track) => track.id), { albumArtist: "Album artist" }, artwork);
        const result = await f.service.save(prepared.token);
        assert.equal(result.updated, 3);

        for (const [index, track] of tracks.entries()) {
            const after = await parseFile(track.path);
            assert.equal(after.common.albumartist, "Album artist");
            assert.equal(after.common.artist, "Test artist");
            assert.equal(after.common.title, "Before");
            assert.equal(after.common.track.no, 3);
            assert.equal(after.common.picture?.length, 1);
            assert.deepEqual(Buffer.from(after.common.picture![0].data), data);
            assert.equal(await f.audioHash(track.path), hashes[index]);
        }

        assert.deepEqual(await readdir(join(f.root, "backups")), []);

        const coverOnly = await f.service.preview([tracks[0].id], {}, artwork);
        assert.equal((await f.service.save(coverOnly.token)).updated, 1);
        await assert.rejects(f.service.preview([tracks[0].id], {}), /Choose a tag or cover/);
    }
    finally {
        await f.close();
    }
});

void test("saving a genre reuses the spelling already present in the library", async () => {
    const f = await fixture();

    try {
        const reference = await f.create("flac");
        const target = await f.create("mp3");
        const first = await f.service.preview([reference.id], { genre: "Pop" });
        await f.service.save(first.token);

        const prepared = await f.service.preview([target.id], { genre: "pOp" });
        assert.equal(prepared.files[0].changes[0].after, "Pop");
        await f.service.save(prepared.token);

        assert.equal((await parseFile(target.path)).common.genre?.[0], "Pop");
        assert.equal(f.repo.get(target.id)?.genre, "Pop");
        assert.equal(f.repo.snapshot().tracks.some((track) => track.genre === "pOp"), false);
    }
    finally {
        await f.close();
    }
});

void test("startup removes marked backups and preserves unmarked recovery backups", async () => {
    const root = await mkdtemp(join(tmpdir(), "btunes-backup-retention-"));
    const repo = new LibraryRepository(":memory:");
    const service = new TagService({ repo, index: async () => {} }, root);
    const completed = join(root, "00000000-0000-4000-8000-000000000001");
    const recovery = "00000000-0000-4000-8000-000000000002";

    try {
        await mkdir(completed);
        await mkdir(join(root, recovery));
        await writeFile(join(completed, "complete"), "");
        await writeFile(join(root, recovery, "track.mp3"), "original");

        await service.removeCompletedBackups();
        assert.deepEqual(await readdir(root), [recovery]);
    }
    finally {
        repo.db.close();
        await rm(root, { recursive: true, force: true });
    }
});

void test("tag edits repair mislabeled MP3 and FLAC embedded artwork without changing audio or image bytes", async () => {
    const f = await fixture();

    try {
        const coverJpg = join(f.root, "cover.jpg");
        await run("ffmpeg", [
            "-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=32x32",
            "-frames:v", "1", coverJpg,
        ]);
        const jpegBytes = await readFile(coverJpg);
        const pngBytes = await readFile(join(f.root, "cover.png"));

        const mp3Path = join(f.root, "mislabeled.mp3");
        await run("ffmpeg", [
            "-v", "error", "-i", join(f.root, "source.wav"), "-i", coverJpg,
            "-map", "0:a", "-map", "1:v", "-c:a", "libmp3lame", "-c:v", "copy",
            "-id3v2_version", "3",
            "-disposition:v:0", "attached_pic",
            "-metadata:s:v:0", "comment=Cover (front)",
            "-metadata:s:v:0", "title=Cover",
            "-metadata", "title=Life In The Fast Lane",
            "-metadata", "artist=Eagles",
            "-metadata", "album_artist=Eagles",
            "-metadata", "album=Hotel California",
            "-metadata", "comment=Keep this comment",
            mp3Path,
        ]);
        await writeFile(mp3Path, patchId3v23ApicMime(await readFile(mp3Path), 0, "image/jpeg", "image/png"));
        await f.index(mp3Path);

        const flacPath = join(f.root, "mislabeled.flac");
        await run("ffmpeg", [
            "-v", "error", "-i", join(f.root, "source.wav"), "-i", coverJpg,
            "-map", "0:a", "-map", "1:v", "-c:a", "flac", "-c:v", "copy",
            "-disposition:v:0", "attached_pic",
            "-metadata:s:v:0", "comment=Cover (back)",
            "-metadata:s:v:0", "title=Back sleeve",
            "-metadata", "title=Track",
            "-metadata", "artist=Eagles",
            flacPath,
        ]);
        await writeFile(flacPath, patchFlacPictureMime(await readFile(flacPath), "image/jpeg", "image/png", true));
        await f.index(flacPath);

        const multiPath = join(f.root, "multi-mime.mp3");
        await run("ffmpeg", [
            "-v", "error", "-i", join(f.root, "source.wav"), "-i", coverJpg, "-i", join(f.root, "cover.png"),
            "-map", "0:a", "-map", "1:v", "-map", "2:v", "-c:a", "libmp3lame", "-c:v", "copy",
            "-id3v2_version", "3",
            "-disposition:v:0", "attached_pic",
            "-metadata:s:v:0", "comment=Cover (front)",
            "-metadata:s:v:0", "title=Front",
            "-disposition:v:1", "attached_pic",
            "-metadata:s:v:1", "comment=32x32 pixels 'file icon'",
            "-metadata:s:v:1", "title=Icon",
            "-metadata", "artist=Eagles",
            multiPath,
        ]);
        let multiBuffer = await readFile(multiPath);
        multiBuffer = patchId3v23ApicMime(multiBuffer, 0, "image/jpeg", "");
        multiBuffer = patchId3v23ApicMime(multiBuffer, 1, "image/png", "image/x-png");
        await writeFile(multiPath, multiBuffer);
        await f.index(multiPath);

        const tracks = [mp3Path, flacPath, multiPath].map((path) => f.repo.snapshot().tracks.find((track) => track.path === path)!);
        const audioHashes = await Promise.all(tracks.map((track) => f.audioHash(track.path)));

        const preview = await f.service.preview(
            tracks.map((track) => track.id),
            { artist: "The Eagles", albumArtist: "The Eagles" },
        );
        assert.equal((await f.service.save(preview.token)).updated, 3);

        const mp3After = await parseFile(mp3Path);
        assert.equal(mp3After.common.artist, "The Eagles");
        assert.equal(mp3After.common.albumartist, "The Eagles");
        assert.equal(mp3After.common.title, "Life In The Fast Lane");
        assert.equal(mp3After.common.album, "Hotel California");
        assert.equal(readComment(mp3After), "Keep this comment");
        assert.equal(mp3After.common.picture?.length, 1);
        assert.equal(mp3After.common.picture?.[0].format, "image/jpeg");
        assert.equal(mp3After.common.picture?.[0].type, "Cover (front)");
        assert.equal(mp3After.common.picture?.[0].description, "Cover");
        assert.deepEqual(Buffer.from(mp3After.common.picture![0].data), jpegBytes);

        const flacAfter = await parseFile(flacPath);
        assert.equal(flacAfter.common.artist, "The Eagles");
        assert.equal(flacAfter.common.picture?.length, 1);
        assert.equal(flacAfter.common.picture?.[0].format, "image/jpeg");
        assert.equal(flacAfter.common.picture?.[0].type, "Cover (back)");
        assert.equal(flacAfter.common.picture?.[0].description, "Back sleeve");
        assert.deepEqual(Buffer.from(flacAfter.common.picture![0].data), jpegBytes);

        const multiAfter = await parseFile(multiPath);
        assert.equal(multiAfter.common.artist, "The Eagles");
        assert.equal(multiAfter.common.picture?.length, 2);
        assert.equal(multiAfter.common.picture?.[0].format, "image/jpeg");
        assert.equal(multiAfter.common.picture?.[0].type, "Cover (front)");
        assert.equal(multiAfter.common.picture?.[0].description, "Front");
        assert.deepEqual(Buffer.from(multiAfter.common.picture![0].data), jpegBytes);
        assert.equal(multiAfter.common.picture?.[1].format, "image/png");
        assert.equal(multiAfter.common.picture?.[1].type, "32x32 pixels 'file icon' (PNG only)");
        assert.equal(multiAfter.common.picture?.[1].description, "Icon");
        assert.deepEqual(Buffer.from(multiAfter.common.picture![1].data), pngBytes);

        for (const [index, track] of tracks.entries()) {
            assert.equal(await f.audioHash(track.path), audioHashes[index]);
        }

        assert.deepEqual(await readdir(join(f.root, "backups")), []);
    }
    finally {
        await f.close();
    }
});

void test("unrecognized corrupt embedded artwork leaves the original file untouched", async () => {
    const f = await fixture();

    try {
        const track = await f.create("mp3");
        const pngBytes = await readFile(join(f.root, "cover.png"));
        const raw = await readFile(track.path);
        const offset = raw.indexOf(pngBytes);
        assert.ok(offset > 0, "Expected embedded PNG payload");

        const corrupted = Buffer.from(raw);
        corrupted.fill(0x00, offset, offset + 16);
        await writeFile(track.path, corrupted);
        await f.index(track.path);

        const preview = await f.service.preview([track.id], { artist: "Should fail" });
        await assert.rejects(f.service.save(preview.token));
        assert.deepEqual(await readFile(track.path), corrupted);
        assert.deepEqual(await readdir(join(f.root, "backups")), []);
    }
    finally {
        await f.close();
    }
});

void test("batch tag saves reuse parsed metadata for one LibraryService upsert without re-reading files", async () => {
    const f = await fixture();
    let libraryReads = 0;
    const library = new LibraryService(f.repo, join(f.root, "covers"), async (path, options) => {
        libraryReads++;
        return parseFile(path, options);
    });
    const service = new TagService(library, join(f.root, "batch-backups"));

    try {
        const tracks = await Promise.all([f.create("mp3"), f.create("flac"), f.create("m4a")]);
        libraryReads = 0;
        const revisionBefore = f.repo.revision;

        const preview = await service.preview(tracks.map((track) => track.id), { artist: "Batch artist" });
        const result = await service.save(preview.token);
        assert.equal(result.updated, 3);
        assert.equal(libraryReads, 0, "TagService should pass already-parsed metadata to indexParsed without re-parsing");
        assert.equal(f.repo.revision, revisionBefore + 1, "Batch tag save should bump library revision once");

        for (const track of tracks) {
            const saved = f.repo.get(track.id);
            assert.equal(saved?.artist, "Batch artist");
            assert.ok(saved?.cover, "Embedded artwork hash should be stored in the cover cache");
        }
    }
    finally {
        await library.close();
        await rm(f.root, { recursive: true, force: true });
    }
});
