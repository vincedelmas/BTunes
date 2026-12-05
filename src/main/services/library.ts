import {watch} from "chokidar";
import type {Stats} from "node:fs";
import type {FSWatcher} from "chokidar";
import type {IAudioMetadata} from "music-metadata";
import {createHash, randomUUID} from "node:crypto";
import {runWithConcurrency} from "./concurrency.ts";
import {parseAudioFile, readTags} from "./metadata.ts";
import {isAudioFile} from "../../shared/audio-files.ts";
import {basename, extname, join, resolve, sep} from "node:path";
import type {LibraryRepository} from "../repositories/library.ts";
import type {IndexedFile, IndexedTrack} from "../../shared/types/library";
import {access, link, mkdir, readdir, rm, stat, writeFile} from "node:fs/promises";

const scanWorkers = 4;
const scanBatchSize = 64;
const scanNotifyIntervalMs = 1500;
const folderIdentity = (info: Stats) => info.dev + ":" + info.ino;

type ParsedTrack = { file: Stats; track: Required<IndexedTrack> };

export interface PreparsedTrack {
    path: string;
    metadata: IAudioMetadata;
    coverHash?: string | null;
}

export class LibraryService {
    private closing = false;
    private closed?: Promise<void>;
    private coversDirty = false;
    private coversDirReady = false;
    private reconciliation?: Promise<{ errors: string[] }>;
    readonly covers: string;
    private watcher?: FSWatcher;
    private watched = new Set<string>();
    private knownCovers = new Set<string>();
    private watching = Promise.resolve();
    private coverSweep = Promise.resolve();
    private coverWrites = new Map<string, Promise<void>>();
    private readonly readMetadata: typeof parseAudioFile;
    readonly repo: LibraryRepository;
    private operations = new Set<Promise<unknown>>();
    private jobs = new Map<string, Promise<unknown>>();

    constructor(repo: LibraryRepository, covers: string, readMetadata: typeof parseAudioFile = parseAudioFile) {
        this.repo = repo;
        this.covers = covers;
        this.readMetadata = readMetadata;
    }

    private track<T>(operation: Promise<T>) {
        this.operations.add(operation);
        void operation.finally(() => this.operations.delete(operation)).catch(() => undefined);
        return operation;
    }

    private async enqueue<T>(paths: string[], action: () => Promise<T>) {
        if (this.closing) throw new Error("The library is shutting down.");

        const previous = new Set<Promise<unknown>>([this.coverSweep]);
        for (const path of paths) {
            const pending = this.jobs.get(path);
            if (pending) previous.add(pending);
        }

        const job = Promise.allSettled(previous).then(action);
        for (const path of paths) this.jobs.set(path, job);

        try {
            return await job;
        }
        finally {
            for (const path of paths) {
                if (this.jobs.get(path) === job) this.jobs.delete(path);
            }
        }
    }

    async index(path: string, options?: { force?: boolean }) {
        if (!isAudioFile(path)) return;

        await this.enqueue([path], async () => {
            const previous = options?.force ? undefined : this.repo.indexedFile(path);
            const indexed = await this.readTrack(path, previous);
            if (!indexed) return;

            await this.verifyTrack(path, indexed.file);
            this.repo.upsert(indexed.track);
            if (options?.force || previous) this.coversDirty = true;
        });
    }

    async indexParsed(entries: readonly PreparsedTrack[]) {
        const audioEntries = entries.filter((entry) => isAudioFile(entry.path));
        if (!audioEntries.length) return;

        await this.enqueue(audioEntries.map((entry) => entry.path), async () => {
            const prepared: ParsedTrack[] = Array.from({ length: audioEntries.length });

            await runWithConcurrency(audioEntries, scanWorkers, async (entry, index) => {
                const file = await stat(entry.path);
                const track = await this.buildTrack(entry.path, file, entry.metadata, entry.coverHash ?? undefined);
                prepared[index] = { file, track };
            });

            await runWithConcurrency(prepared, scanWorkers, async ({ file, track }) => {
                await this.verifyTrack(track.path, file);
            });

            this.repo.upsertScan(prepared.map(({ track }) => track));
            this.coversDirty = true;
        });
    }

    private async buildTrack(
        path: string,
        file: Stats,
        initialMetadata: IAudioMetadata,
        knownCoverHash?: string,
    ): Promise<Required<IndexedTrack>> {
        let metadata = initialMetadata;
        if (!Number.isFinite(metadata.format.duration) || !metadata.format.duration || metadata.format.duration < 0) {
            // Some MP3 headers report zero; scan audio frames only when the quick read has no usable duration.
            metadata = await this.readMetadata(path, { duration: true });
        }

        const tags = readTags(metadata);
        let cover: string | null = null;

        if (metadata.common.picture?.[0]) {
            const picture = metadata.common.picture[0];
            cover = knownCoverHash ?? createHash("sha256").update(picture.data).digest("hex");
            await this.storeCover(cover, picture.data);
        }

        return {
            path,
            cover,
            durationChecked: 1,
            size: file.size,
            modifiedAt: file.mtimeMs,
            year: tags.year || 0,
            genre: tags.genre || "Uncategorized",
            album: tags.album || "Unknown album",
            artist: tags.artist || "Unknown artist",
            duration: metadata.format.duration || 0,
            title: tags.title || basename(path, extname(path)),
            albumArtist: tags.albumArtist || tags.artist || "Unknown artist",
        };
    }

    private async readTrack(path: string, previous?: IndexedFile): Promise<ParsedTrack | undefined> {
        const file = await stat(path);
        const hasCheckedDuration = previous ? (previous.duration > 0 || previous.durationChecked > 0) : false;
        if (previous?.albumArtist && hasCheckedDuration && previous.modifiedAt === file.mtimeMs && previous.size === file.size) {
            return;
        }

        const metadata = await this.readMetadata(path);
        const track = await this.buildTrack(path, file, metadata);

        return { file, track };
    }

    private async verifyTrack(path: string, file: Stats) {
        const current = await stat(path);
        if (current.dev !== file.dev || current.ino !== file.ino ||
            current.size !== file.size || current.mtimeMs !== file.mtimeMs || current.ctimeMs !== file.ctimeMs) {
            throw new Error("File changed while indexing: " + path);
        }
    }

    private async indexScanBatch(
        paths: string[],
        known: ReadonlyMap<string, IndexedFile>,
        recordError: (path: string, error: unknown) => void,
    ) {
        return this.enqueue(paths, async () => {
            const prepared: ParsedTrack[] = [];

            await runWithConcurrency(paths, scanWorkers, async (path) => {
                if (this.closing) return;

                try {
                    const indexed = await this.readTrack(path, known.get(path));
                    if (indexed) prepared.push(indexed);
                }
                catch (error) {
                    recordError(path, error);
                }
            });

            const verified: Required<IndexedTrack>[] = [];
            await runWithConcurrency(prepared, scanWorkers, async ({ file, track }) => {
                try {
                    await this.verifyTrack(track.path, file);
                    verified.push(track);
                }
                catch (error) {
                    recordError(track.path, error);
                }
            });

            this.repo.upsertScan(verified, { notify: false });
            if (verified.some((track) => known.has(track.path))) {
                this.coversDirty = true;
            }
            return verified.length;
        });
    }

    private async removeMissingBatch(
        folder: string,
        expectedIdentity: string,
        paths: string[],
        recordError: (path: string, error: unknown) => void,
    ) {
        return this.enqueue(paths, async () => {
            const root = await stat(folder).catch(() => undefined);
            if (!root || folderIdentity(root) !== expectedIdentity) return 0;

            const confirmed: string[] = [];
            await runWithConcurrency(paths, scanWorkers, async (path) => {
                if (this.closing) return;

                try {
                    await stat(path);
                }
                catch (error) {
                    if ((error as NodeJS.ErrnoException).code === "ENOENT") confirmed.push(path);
                    else recordError(path, error);
                }
            });

            const removed = this.repo.removeMany(confirmed, { notify: false });
            if (removed > 0) this.coversDirty = true;
            return removed;
        });
    }

    private async ensureCoversDirectory() {
        if (this.coversDirReady) return;
        await mkdir(this.covers, { recursive: true });
        this.coversDirReady = true;
    }

    private storeCover(hash: string, data: Uint8Array) {
        if (this.knownCovers.has(hash)) return Promise.resolve();

        const pending = this.coverWrites.get(hash);
        if (pending) return pending;

        const write = (async () => {
            const target = join(this.covers, hash);
            if (await access(target).then(() => true, () => false)) {
                this.knownCovers.add(hash);
                return;
            }

            await this.ensureCoversDirectory();
            const temporary = join(this.covers, ".cover-" + randomUUID() + ".tmp");
            try {
                try {
                    await writeFile(temporary, data, { flag: "wx" });
                }
                catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
                    this.coversDirReady = false;
                    await this.ensureCoversDirectory();
                    await writeFile(temporary, data, { flag: "wx" });
                }
                await link(temporary, target).catch((error: NodeJS.ErrnoException) => {
                    if (error.code !== "EEXIST") throw error;
                });
                this.knownCovers.add(hash);
            }
            finally {
                await rm(temporary, { force: true });
            }
        })().finally(() => this.coverWrites.delete(hash));

        this.coverWrites.set(hash, write);
        return write;
    }

    private pruneCovers() {
        // Finish queued writes before reading references. New jobs wait for this sweep.
        this.coverSweep = Promise.allSettled([this.coverSweep, ...new Set(this.jobs.values())]).then(async () => {
            const entries = await readdir(this.covers, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
                if (error.code === "ENOENT") {
                    this.knownCovers.clear();
                    this.coversDirReady = false;
                    return [];
                }
                throw error;
            });
            if (!entries.length) return;

            const referenced = new Set(this.repo.coverHashes());
            if (!this.repo.checkpoint()) {
                this.coversDirty = true;
                return;
            }
            const staleThumbBefore = Date.now() - 60_000;
            for (const entry of entries) {
                if (!entry.isFile()) continue;

                const coverMatch = /^([a-f0-9]{64})(?:-\d+\.jpg)?$/.exec(entry.name);
                if (coverMatch) {
                    if (!referenced.has(coverMatch[1])) {
                        await rm(join(this.covers, entry.name), { force: true });
                        this.knownCovers.delete(coverMatch[1]);
                    }
                    continue;
                }

                if (/^\.cover-[a-f0-9-]{36}\.tmp$/.test(entry.name)) {
                    await rm(join(this.covers, entry.name), { force: true });
                    continue;
                }

                if (/^\.thumb-[a-f0-9-]{36}\.tmp$/.test(entry.name)) {
                    const info = await stat(join(this.covers, entry.name)).catch(() => undefined);
                    if (info && info.mtimeMs < staleThumbBefore) {
                        await rm(join(this.covers, entry.name), { force: true });
                    }
                }
            }
        }).catch((error: unknown) => console.warn("Could not prune library covers:", error));

        return this.coverSweep;
    }

    remove(path: string) {
        return this.enqueue([path], async () => {
            const folder = this.repo.watchedFolders()
                .filter((folder) => path.startsWith(folder.path.endsWith(sep) ? folder.path : folder.path + sep))
                .sort((first, second) => second.path.length - first.path.length)[0];
            if (folder) {
                const root = await stat(folder.path).catch(() => undefined);
                if (!root || (folder.identity && folderIdentity(root) !== folder.identity)) return;
            }

            try {
                await stat(path);
            }
            catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                    if (this.repo.remove(path) > 0) this.coversDirty = true;
                }
                else {
                    throw error;
                }
            }
        });
    }

    scan(folder: string) {
        if (this.closing) return Promise.reject(new Error("The library is shutting down."));
        return this.track(this.scanFolder(resolve(folder), true).then(({ imported, errors }) => ({ imported, errors })));
    }

    reconcile() {
        if (this.closing) return Promise.reject(new Error("The library is shutting down."));
        this.reconciliation ??= this.track(this.reconcileFolders().finally(() => {
            this.reconciliation = undefined;
        }));
        return this.reconciliation;
    }

    private async reconcileFolders() {
        const errors: string[] = [];
        let changed = 0;

        for (const folder of this.repo.watchedFolders()) {
            if (this.closing) break;
            try {
                const result = await this.scanFolder(folder.path, false, folder.identity);
                changed += result.imported + result.removed;
                errors.push(...result.errors);
            }
            catch (error) {
                console.warn("Could not refresh music folder", folder.path, error);
                errors.push(folder.path);
            }
        }

        if (!this.closing && (changed > 0 || this.coversDirty)) {
            this.coversDirty = false;
            await this.pruneCovers();
        }

        return { errors };
    }

    private async scanFolder(folder: string, importing: boolean, expectedIdentity = "") {
        const root = await stat(folder);
        if (!root.isDirectory()) throw new Error("Music folder is unavailable.");
        const identity = folderIdentity(root);
        if (!importing && expectedIdentity && identity !== expectedIdentity) {
            console.warn("Music folder has a different filesystem identity:", folder);
            return { imported: 0, removed: 0, errors: [folder] };
        }

        let imported = 0;
        let removed = 0;
        let found = 0;
        let pendingNotify = false;
        let lastNotified = Date.now();
        const seen = new Set<string>();
        const errors: string[] = [];
        const recordError = (path: string, error: unknown) => {
            console.warn("Could not index library path", path, error);
            errors.push(path);
        };
        const maybeNotify = () => {
            if (!pendingNotify || Date.now() - lastNotified < scanNotifyIntervalMs) return;
            pendingNotify = false;
            lastNotified = Date.now();
            this.repo.notifyChanged();
        };
        const prefix = folder.endsWith(sep) ? folder : folder + sep;
        const indexed = this.repo.indexedFiles().filter((track) => track.path.startsWith(prefix));
        const known = new Map(indexed.map((track) => [track.path, track]));

        const visit = async function* (directory: string): AsyncGenerator<string> {
            for (const entry of await readdir(directory, { withFileTypes: true })) {
                const path = join(directory, entry.name);
                if (entry.isDirectory()) {
                    try {
                        yield* visit(path);
                    }
                    catch (error) {
                        recordError(path, error);
                    }
                }
                else if (entry.isFile() && isAudioFile(path)) {
                    found++;
                    seen.add(path);
                    yield path;
                }
            }
        };

        try {
            let batch: string[] = [];
            for await (const path of visit(folder)) {
                if (this.closing) break;

                batch.push(path);
                if (batch.length < scanBatchSize) continue;

                const added = await this.indexScanBatch(batch, known, recordError);
                imported += added;
                if (added > 0) {
                    pendingNotify = true;
                    maybeNotify();
                }
                batch = [];
            }

            if (!this.closing && batch.length) {
                const added = await this.indexScanBatch(batch, known, recordError);
                imported += added;
                if (added > 0) pendingNotify = true;
            }

            if (this.closing) return { imported, removed, errors };
            if (folderIdentity(await stat(folder)) !== identity) {
                recordError(folder, new Error("Music folder changed during the scan."));
                return { imported, removed, errors };
            }

            // An empty mount-point stub must never erase a previously indexed drive.
            const canIdentify = importing || Boolean(expectedIdentity) || found > 0;
            if (canIdentify && !errors.length && (importing || Boolean(expectedIdentity))) {
                const missing = indexed.filter((track) => !seen.has(track.path)).map((track) => track.path);
                if (missing.length) {
                    const deleted = await this.removeMissingBatch(folder, identity, missing, recordError);
                    removed += deleted;
                    if (deleted > 0) pendingNotify = true;
                }
            }

            if (!this.closing && canIdentify && expectedIdentity !== identity) {
                this.repo.folder(folder, identity);
                pendingNotify = false;
            }

            if (!this.closing && importing) await this.startWatching();
            return { imported, removed, errors };
        }
        finally {
            if (pendingNotify) this.repo.notifyChanged();
        }
    }

    startWatching() {
        if (this.closing) return Promise.resolve();
        this.watching = this.watching.catch(() => undefined).then(() => this.watchFolders());
        return this.watching;
    }

    private watchFolders() {
        if (this.closing) return;

        const folders = this.repo.watchedFolders().map((folder) => folder.path);
        if (this.watcher) {
            const next = new Set(folders);
            const removed = [...this.watched].filter((folder) => !next.has(folder));
            const added = folders.filter((folder) => !this.watched.has(folder));

            if (removed.length) this.watcher.unwatch(removed);
            if (added.length) this.watcher.add(added);
            this.watched = next;
            return;
        }

        this.watched = new Set(folders);
        this.watcher = watch(folders, {
            ignoreInitial: true,
            awaitWriteFinish: { stabilityThreshold: 1500, pollInterval: 200 },
            ignored: (path, stats) => /^\..+\.[a-f0-9-]{36}\.tmp$/.test(basename(path))
                || Boolean(stats?.isFile() && !isAudioFile(path)),
        });
        const indexChangedFile = (path: string) => {
            if (!this.closing) void this.index(path).catch(console.error);
        };
        this.watcher.on("add", indexChangedFile).on("change", indexChangedFile)
            .on("unlink", (path) => {
                if (!this.closing && isAudioFile(path)) void this.remove(path).catch(console.error);
            }).on("error", console.error);
    }

    close() {
        if (!this.closed) {
            this.closing = true;
            this.closed = (async () => {
                await this.watching.catch(() => undefined);
                await this.watcher?.close().catch(console.error);
                this.watcher = undefined;
                this.watched.clear();
                await Promise.allSettled(this.operations);
                await Promise.allSettled(this.jobs.values());
                this.repo.db.close();
            })();
        }
        return this.closed;
    }
}
