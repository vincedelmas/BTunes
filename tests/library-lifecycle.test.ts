import {test} from "node:test";
import {join} from "node:path";
import {tmpdir} from "node:os";
import assert from "node:assert/strict";
import {parseFile} from "music-metadata";
import {execFileSync} from "node:child_process";
import {LibraryService} from "../src/main/services/library.ts";
import {LibraryRepository} from "../src/main/repositories/library.ts";
import {copyFile, mkdir, mkdtemp, readdir, rename, rm, stat, utimes, writeFile} from "node:fs/promises";

function deferred() {
    let release: () => void = () => undefined;
    const promise = new Promise<void>((resolve) => {
        release = resolve;
    });
    return { promise, resolve: () => release() };
}

function audio(path: string, title = "Before") {
    execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "anullsrc=r=8000:cl=mono", "-t", "0.1", "-metadata", "title=" + title, path]);
}

void test("reconciliation finds offline changes, skips unchanged audio, and preserves unavailable folders", async () => {
    const root = await mkdtemp(join(tmpdir(), "btunes-reconcile-"));
    const music = join(root, "music");
    await mkdir(music);
    const file = join(root, "library.sqlite");
    let library = new LibraryService(new LibraryRepository(file), join(root, "covers"));

    try {
        audio(join(music, "a.flac"));
        await copyFile(join(music, "a.flac"), join(music, "b.flac"));
        await library.scan(music);
        const id = library.repo.snapshot().tracks.find((track) => track.path.endsWith("a.flac"))!.id;
        library.repo.played(id);
        await library.close();

        audio(join(music, "a.flac"), "Changed offline");
        await rm(join(music, "b.flac"));
        await copyFile(join(music, "a.flac"), join(music, "c.flac"));
        let reads = 0;
        library = new LibraryService(new LibraryRepository(file), join(root, "covers"), async (path) => {
            reads++;
            return parseFile(path);
        });
        assert.deepEqual((await library.reconcile()).errors, []);
        assert.equal(reads, 2);
        assert.equal(library.repo.get(id)?.title, "Changed offline");
        assert.equal(library.repo.get(id)?.plays, 1);
        assert.equal(library.repo.snapshot().tracks.length, 2);
        await library.reconcile();
        assert.equal(reads, 2, "Unchanged files should not be parsed again");

        await rename(music, join(root, "disconnected"));
        await mkdir(music);
        assert.deepEqual((await library.reconcile()).errors, [music]);
        await library.remove(join(music, "a.flac"));
        assert.equal(library.repo.snapshot().tracks.length, 2, "An empty replacement mount point must not erase songs");
    }
    finally {
        await library.close();
        await rm(root, { recursive: true, force: true });
    }
});

void test("shutdown drains an in-flight import and refuses new work", async () => {
    const root = await mkdtemp(join(tmpdir(), "btunes-shutdown-"));
    const music = join(root, "music");
    await mkdir(music);
    audio(join(music, "a.flac"));
    for (const name of ["b", "c", "d", "e"]) {
        await copyFile(join(music, "a.flac"), join(music, name + ".flac"));
    }
    const entered = deferred();
    const gate = deferred();
    const file = join(root, "library.sqlite");
    let started = 0;
    const library = new LibraryService(new LibraryRepository(file), join(root, "covers"), async (path) => {
        if (++started === 4) entered.resolve();
        await gate.promise;
        return parseFile(path);
    });

    try {
        const importing = library.scan(music);
        await entered.promise;
        const closing = library.close();
        assert.equal(started, 4, "Only four metadata readers should run at a time");
        await assert.rejects(library.scan(music), /shutting down/);
        await assert.rejects(library.index(join(music, "b.flac")), /shutting down/);
        gate.resolve();
        await importing;
        await closing;
        const reopened = new LibraryRepository(file);
        assert.equal(reopened.snapshot().tracks.length, 4);
        reopened.db.close();
    }
    finally {
        gate.resolve();
        await library.close();
        await rm(root, { recursive: true, force: true });
    }
});

void test("deleting a song during indexing cannot resurrect its database entry", async () => {
    const root = await mkdtemp(join(tmpdir(), "btunes-unlink-"));
    const path = join(root, "song.flac");
    audio(path);
    const entered = deferred();
    const gate = deferred();
    let pause = false;
    const library = new LibraryService(new LibraryRepository(":memory:"), join(root, "covers"), async (file) => {
        const metadata = await parseFile(file);
        if (pause) {
            entered.resolve();
            await gate.promise;
        }
        return metadata;
    });

    try {
        await library.index(path);
        pause = true;
        audio(path, "Updated");
        const indexing = library.index(path);
        const failedIndex = assert.rejects(indexing, /ENOENT/);
        await entered.promise;
        await rm(path);
        const removing = library.remove(path);
        gate.resolve();
        await failedIndex;
        await removing;
        assert.equal(library.repo.snapshot().tracks.length, 0);
    }
    finally {
        gate.resolve();
        await library.close();
        await rm(root, { recursive: true, force: true });
    }
});

void test("shared artwork is written once and reconciliation prunes only unreferenced cache files", async () => {
    const root = await mkdtemp(join(tmpdir(), "btunes-covers-"));
    const music = join(root, "music");
    const covers = join(root, "covers");
    await mkdir(music);
    const first = join(music, "a.flac");
    const second = join(music, "b.flac");
    audio(first);
    await copyFile(first, second);

    const library = new LibraryService(new LibraryRepository(":memory:"), covers, async (path) => {
        const metadata = await parseFile(path);
        metadata.common.picture = [{ format: "image/jpeg", data: Buffer.from("shared artwork") }];
        return metadata;
    });

    try {
        assert.equal((await library.scan(music)).imported, 2);
        const [hash] = await readdir(covers);
        assert.match(hash, /^[a-f0-9]{64}$/);
        const cover = join(covers, hash);
        await utimes(cover, 1000, 1000);
        await library.index(first, { force: true });
        assert.equal((await stat(cover)).mtimeMs, 1000000, "Reindexing a shared cover should reuse the cached file");

        const orphan = "f".repeat(64);
        const thumbnail = `${hash}-96.jpg`;
        const orphanThumbnail = `${orphan}-384.jpg`;
        await writeFile(join(covers, thumbnail), "thumb");
        await writeFile(join(covers, orphan), "orphan");
        await writeFile(join(covers, orphanThumbnail), "orphan-thumb");
        await writeFile(join(covers, "other.txt"), "unmanaged");

        await rm(first);
        await library.reconcile();
        assert.deepEqual((await readdir(covers)).sort(), [hash, thumbnail, "other.txt"].sort());

        await rm(second);
        await library.reconcile();
        assert.deepEqual(await readdir(covers), ["other.txt"]);
    }
    finally {
        await library.close();
        await rm(root, { recursive: true, force: true });
    }
});

void test("index skips unchanged files and remove does not bump revision when absent", async () => {
    const root = await mkdtemp(join(tmpdir(), "btunes-dedupe-"));
    const firstFolder = join(root, "first");
    const secondFolder = join(root, "second");
    await mkdir(firstFolder);
    await mkdir(secondFolder);
    const trackPath = join(firstFolder, "song.flac");
    audio(trackPath, "Initial");

    let changes = 0;
    let reads = 0;
    const repo = new LibraryRepository(":memory:", undefined, () => {
        changes++;
    });
    const library = new LibraryService(repo, join(root, "covers"), async (path) => {
        reads++;
        return parseFile(path);
    });

    try {
        await library.index(trackPath);
        assert.equal(reads, 1);
        const revisionAfterIndex = repo.revision;
        const changesAfterIndex = changes;

        await library.index(trackPath);
        assert.equal(reads, 1, "Unchanged files should skip metadata parsing on index");
        assert.equal(repo.revision, revisionAfterIndex);
        assert.equal(changes, changesAfterIndex);

        await library.index(trackPath, { force: true });
        assert.equal(reads, 2, "Forced index should re-read unchanged files");
        assert.equal(repo.revision, revisionAfterIndex + 1);

        const revisionBeforeNoopRemove = repo.revision;
        const changesBeforeNoopRemove = changes;
        repo.remove(join(firstFolder, "missing.txt"));
        await library.remove(join(firstFolder, "missing.txt"));
        assert.equal(repo.revision, revisionBeforeNoopRemove);
        assert.equal(changes, changesBeforeNoopRemove);

        await library.scan(firstFolder);
        const watcherBefore = (library as unknown as { watcher?: unknown }).watcher;
        assert.ok(watcherBefore);
        await library.scan(secondFolder);
        const watcherAfter = (library as unknown as { watcher?: unknown }).watcher;
        assert.equal(watcherAfter, watcherBefore, "Adding a folder should reuse the existing watcher");
    }
    finally {
        await library.close();
        await rm(root, { recursive: true, force: true });
    }
});

void test("checked zero-duration tracks are not rescanned and clean reconciles skip cover pruning", async () => {
    const root = await mkdtemp(join(tmpdir(), "btunes-zero-duration-"));
    const music = join(root, "music");
    const covers = join(root, "covers");
    await mkdir(music);
    await mkdir(covers);
    const dbPath = join(root, "library.sqlite");
    const first = join(music, "zero.flac");
    const second = join(music, "gone-1.flac");
    const third = join(music, "gone-2.flac");
    audio(first, "Zero");
    await copyFile(first, second);
    await copyFile(first, third);

    let reads = 0;
    const fakeZeroMetadata = async (path: string, options?: { duration?: boolean }) => {
        reads++;
        const metadata = await parseFile(path, options);
        return path === first ? { ...metadata, format: { ...metadata.format, duration: 0 } } : metadata;
    };

    let library = new LibraryService(new LibraryRepository(dbPath), covers, fakeZeroMetadata);
    try {
        await library.scan(music);
        assert.equal(reads, 4, "Zero-duration file should trigger one quick read plus one full duration scan");
        await library.close();

        const orphan = join(covers, "a".repeat(64));
        await writeFile(orphan, "orphan");

        let changes = 0;
        const repo = new LibraryRepository(dbPath, undefined, () => {
            changes++;
        });
        library = new LibraryService(repo, covers, fakeZeroMetadata);
        await library.reconcile();
        assert.equal(reads, 4, "Previously checked zero-duration tracks should not be rescanned across restarts");
        assert.ok(await stat(orphan), "Clean reconcile with zero changes should skip pruning covers");

        await rm(second);
        await rm(third);
        const revisionBeforeDelete = repo.revision;
        changes = 0;
        await library.reconcile();
        assert.equal(repo.snapshot().tracks.length, 1);
        assert.equal(repo.revision, revisionBeforeDelete + 1, "Missing files should be deleted in a single batched transaction");
        assert.equal(changes, 1, "Batched missing-file deletes should emit one library change notification");
        await assert.rejects(stat(orphan), { code: "ENOENT" });
    }
    finally {
        await library.close();
        await rm(root, { recursive: true, force: true });
    }
});

void test("multi-batch folder scans throttle library change notifications until completion", async () => {
    const root = await mkdtemp(join(tmpdir(), "btunes-scan-notify-"));
    const music = join(root, "music");
    await mkdir(music);
    const seed = join(music, "track-000.flac");
    audio(seed, "Seed");
    for (let index = 1; index < 130; index++) {
        await copyFile(seed, join(music, `track-${String(index).padStart(3, "0")}.flac`));
    }

    let changes = 0;
    const repo = new LibraryRepository(":memory:", undefined, () => {
        changes++;
    });
    const library = new LibraryService(repo, join(root, "covers"));

    try {
        const result = await library.scan(music);
        assert.equal(result.imported, 130);
        assert.equal(repo.snapshot().tracks.length, 130);
        assert.equal(changes, 1, "Fast multi-batch scan should emit one notification on completion instead of one per 64-file batch");
    }
    finally {
        await library.close();
        await rm(root, { recursive: true, force: true });
    }
});
