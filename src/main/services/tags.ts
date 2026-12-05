import {promisify} from "node:util";
import {randomUUID} from "node:crypto";
import {fileHash} from "./file-hash.ts";
import type {BigIntStats} from "node:fs";
import {imageExtension} from "./covers.ts";
import {execFile} from "node:child_process";
import type {LibraryService} from "./library";
import {tagFields} from "../../shared/tags.ts";
import {tagArguments} from "./tag-arguments.ts";
import {runWithConcurrency} from "./concurrency.ts";
import type {EmbeddedArtwork} from "../types/artwork.ts";
import type {PlannedFile, SavePlan} from "../types/tags";
import {basename, dirname, extname, join} from "node:path";
import type {IAudioMetadata, IPicture} from "music-metadata";
import {genreChoices, resolveGenre} from "../../shared/genres.ts";
import {tagPatchFieldsSchema} from "../../shared/schemas/tags.ts";
import {hashPictures, parseAudioFile, pictureHashes, readTags} from "./metadata.ts";
import type {TagPatch, TagPreview, TagSaveResult} from "../../shared/types/tags.ts";
import {chmod, copyFile, lstat, mkdir, readdir, rename, rm, writeFile} from "node:fs/promises";


const run = promisify(execFile);
const tagWorkers = 4;
const previewLifetime = 10 * 60 * 1000;
const completedBackup = "complete";


const formats: Record<string, string> = {
    ".mp3": "mp3",
    ".flac": "flac",
    ".m4a": "ipod",
};

const pictureExtensions: Record<string, ReadonlySet<string>> = {
    mp3: new Set(["jpg", "png", "gif", "bmp", "tif"]),
    flac: new Set(["jpg", "png", "bmp", "tif"]),
    ipod: new Set(["jpg", "png"]),
};

const pictureTypeAliases: Record<string, string> = {
    "32x32 pixels 'file icon' (PNG only)": "32x32 pixels 'file icon'",
};


type TagLibrary = Pick<LibraryService, "repo" | "index"> & Partial<Pick<LibraryService, "indexParsed">>;

interface PreparedTagFile {
    backup: string;
    temporary: string;
    file: PlannedFile;
    coverHash: string | null;
    metadata: IAudioMetadata;
}


function isKilledProcessError(error: unknown) {
    return typeof error === "object" && error !== null && "killed" in error && error.killed === true;
}


function sameHashes(first: readonly string[], second: readonly string[]) {
    return first.length === second.length && first.every((value, index) => value === second[index]);
}


async function extractPictures(pictures: IPicture[], format: string, backupDirectory: string, trackId: number) {
    const supported = pictureExtensions[format];
    const extensions = pictures.map((picture) => imageExtension(picture.data));

    if (!supported || extensions.some((extension) => !extension || !supported.has(extension))) {
        return undefined;
    }

    const files: string[] = [];
    const inputs: string[] = [];
    const maps = ["-map", "0", "-map", "-0:v?"];
    const streamMetadata: string[] = [];

    for (const [index, picture] of pictures.entries()) {
        const picturePath = join(backupDirectory, `${trackId}-picture-${index}.${extensions[index]}`);
        await writeFile(picturePath, picture.data);

        files.push(picturePath);
        inputs.push("-i", picturePath);
        maps.push("-map", `${index + 1}:v`);
        streamMetadata.push(`-disposition:v:${index}`, "attached_pic");

        if (format !== "ipod") {
            if (picture.type) {
                const comment = pictureTypeAliases[picture.type] ?? picture.type;
                streamMetadata.push(`-metadata:s:v:${index}`, "comment=" + comment);
            }

            if (picture.description) {
                streamMetadata.push(`-metadata:s:v:${index}`, "title=" + picture.description);
            }
        }
    }

    return { files, imageArguments: [...inputs, ...maps], streamMetadata };
}


async function sourceInfo(path: string) {
    const info = await lstat(path, { bigint: true });

    if (!info.isFile() || info.nlink !== 1n) {
        throw new Error("Tag editing requires a regular file without hard links.");
    }

    return info;
}


function sameSource(first: BigIntStats, second: BigIntStats) {
    return first.dev === second.dev && first.ino === second.ino && first.size === second.size
        && first.mtimeNs === second.mtimeNs && first.ctimeNs === second.ctimeNs;
}


export class TagService {
    private saving = false;
    private readonly backupRoot: string;
    private readonly ffmpeg: () => string;
    private readonly library: TagLibrary;
    private plans = new Map<string, SavePlan>();
    private verifiedFfmpeg = new Set<string>();

    constructor(library: TagLibrary, backupRoot: string, ffmpeg: () => string = () => "ffmpeg") {
        this.ffmpeg = ffmpeg;
        this.library = library;
        this.backupRoot = backupRoot;
    }

    private async ensureFfmpeg(binary: string) {
        if (this.verifiedFfmpeg.has(binary)) return;

        try {
            await run(binary, ["-version"], { timeout: 10000 });
            this.verifiedFfmpeg.add(binary);
        }
        catch {
            throw new Error("FFmpeg is required to save tags. Install FFmpeg for your Linux distribution or set up managed download tools in BTunes.");
        }
    }

    async removeCompletedBackups() {
        const entries = await readdir(this.backupRoot, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return [];
            throw error;
        });

        for (const entry of entries) {
            if (!entry.isDirectory() || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(entry.name)) continue;

            const path = join(this.backupRoot, entry.name);
            // An unmarked backup may be the only recoverable original.
            const marker = await lstat(join(path, completedBackup)).catch(() => undefined);
            if (marker?.isFile()) await rm(path, { recursive: true, force: true }).catch(console.warn);
        }
    }

    async preview(ids: number[], input: TagPatch, artwork?: EmbeddedArtwork): Promise<TagPreview> {
        const patch = tagPatchFieldsSchema.parse(input);
        if (patch.genre) {
            const genres = genreChoices(this.library.repo.genres());
            patch.genre = resolveGenre(patch.genre, genres);
        }

        if (!Object.keys(patch).length && !artwork) {
            throw new Error("Choose a tag or cover to change.");
        }

        for (const [token, plan] of this.plans) {
            if (plan.expiresAt < Date.now()) this.plans.delete(token);
        }

        // Bound retained preview state, even when renderer repeatedly abandons dialogs
        if (this.plans.size >= 50) {
            this.plans.delete(this.plans.keys().next().value!);
        }

        const tracks = [...new Set(ids)].map((id) => {
            const track = this.library.repo.get(id);
            if (!track) throw new Error("Track not found.");

            if (!formats[extname(track.path).toLowerCase()]) {
                throw new Error("Tag writing currently supports MP3, FLAC, and M4A files.");
            }

            return track;
        });

        const planned: ({ file: PlannedFile; entry: TagPreview["files"][number] } | undefined)[] = Array.from({ length: tracks.length });

        await runWithConcurrency(tracks, tagWorkers, async (track, index) => {
            const source = await sourceInfo(track.path);
            const currentValues = readTags(await parseAudioFile(track.path, { skipCovers: true }));

            const changes = tagFields
                .filter((field) => patch[field] !== undefined && patch[field] !== currentValues[field])
                .map((field) => ({
                    field,
                    after: patch[field]!,
                    before: currentValues[field],
                }));

            const changed = changes.length > 0 || Boolean(artwork);
            const fingerprint = changed ? await fileHash(track.path) : undefined;
            if (!sameSource(await sourceInfo(track.path), source)) {
                throw new Error("A file changed while preparing the preview. Try again.");
            }

            if (!fingerprint) return;

            planned[index] = {
                file: { track, source, fingerprint, patch, artwork },
                entry: { id: track.id, title: track.title, path: track.path, changes },
            };
        });

        const files: PlannedFile[] = [];
        const preview: TagPreview = { token: randomUUID(), files: [] };

        for (const item of planned) {
            if (!item) continue;
            files.push(item.file);
            preview.files.push(item.entry);
        }

        this.plans.set(preview.token, { files, expiresAt: Date.now() + previewLifetime });

        return preview;
    }

    async save(token: string): Promise<TagSaveResult> {
        if (this.saving) {
            throw new Error("Another tag save is in progress.");
        }

        const plan = this.plans.get(token);
        if (!plan || plan.expiresAt < Date.now()) {
            throw new Error("This preview has expired. Preview your changes again.");
        }

        this.plans.delete(token);
        if (!plan.files.length) return { updated: 0 };

        this.saving = true;
        let backupCreated = false;
        let needsRecovery = false;

        const temporaries: string[] = [];
        const replaced: PreparedTagFile[] = [];
        const backupDirectory = join(this.backupRoot, token);
        const prepared: PreparedTagFile[] = Array.from({ length: plan.files.length });

        try {
            const ffmpegBinary = this.ffmpeg();
            await this.ensureFfmpeg(ffmpegBinary);

            await mkdir(backupDirectory, { recursive: true });
            backupCreated = true;
            await writeFile(
                join(backupDirectory, "manifest.json"),
                JSON.stringify(plan.files
                    .map(({ track }) => ({ id: track.id, path: track.path })), null, 2),
            );

            const imagePath = join(backupDirectory, "selected-cover.jpg");
            const artwork = plan.files[0].artwork;

            if (artwork) {
                await writeFile(imagePath, artwork.data);
            }

            // Prepare and verify output before replacing any source file.
            await runWithConcurrency(plan.files, tagWorkers, async (file, index) => {
                const { track, patch } = file;
                if (!sameSource(await sourceInfo(track.path), file.source)) {
                    throw new Error("A file changed since the preview. Preview your changes again.");
                }

                const temporary = join(dirname(track.path), "." + basename(track.path) + "." + token + ".tmp");
                const backup = join(backupDirectory, track.id + extname(track.path));
                temporaries.push(temporary);

                await copyFile(track.path, backup);
                if (await fileHash(backup) !== file.fingerprint) {
                    throw new Error("A file changed since the preview. Preview your changes again.");
                }

                const original = file.artwork ? undefined : await parseAudioFile(backup);
                const format = formats[extname(track.path).toLowerCase()];
                const expectedPictures = file.artwork ? [file.artwork.hash] : pictureHashes(original!.common.picture);
                const written = await this.writeTaggedFile({
                    backup,
                    format,
                    original,
                    temporary,
                    ffmpegBinary,
                    backupDirectory,
                    expectedPictures,
                    trackId: track.id,
                    metadataArguments: tagArguments(patch),
                    replacementArtworkPath: file.artwork ? imagePath : undefined,
                });
                const writtenValues = readTags(written.metadata);

                for (const field of tagFields) {
                    if (patch[field] !== undefined && writtenValues[field] !== patch[field]) {
                        throw new Error(`Could not verify written ${field} tag. Original file not replaced.`);
                    }
                }

                if (!sameHashes(expectedPictures, written.pictures)) {
                    throw new Error("Artwork verification failed. Original file not replaced.");
                }

                await chmod(temporary, Number(file.source.mode));
                prepared[index] = {
                    file,
                    backup,
                    temporary,
                    metadata: written.metadata,
                    coverHash: file.artwork ? file.artwork.hash : written.coverHash,
                };
            });

            for (const item of prepared) {
                if (!sameSource(await sourceInfo(item.file.track.path), item.file.source)) {
                    throw new Error("A file changed during the save. Preview your changes again.");
                }

                await rename(item.temporary, item.file.track.path);
                replaced.push(item);
            }

            if (this.library.indexParsed) {
                await this.library.indexParsed(prepared.map((item) => ({
                    path: item.file.track.path,
                    metadata: item.metadata,
                    coverHash: item.coverHash,
                })));
            }
            else {
                for (const { file } of prepared) {
                    await this.library.index(file.track.path, { force: true });
                }
            }

            return { updated: prepared.length };
        }
        catch (error) {
            // Restore using sibling temp file so restoration is atomic too
            const failures: string[] = [];

            for (const item of [...replaced].reverse()) {
                try {
                    await copyFile(item.backup, item.temporary);
                    await rename(item.temporary, item.file.track.path);
                    await this.library.index(item.file.track.path, { force: true });
                }
                catch {
                    failures.push(item.file.track.path);
                }
            }

            if (failures.length) {
                needsRecovery = true;
                throw new Error("Could not restore: " + failures.join(", ") + ". Original backups: " + backupDirectory, { cause: error });
            }

            throw error;
        }
        finally {
            await Promise.allSettled(temporaries.map((temporary) => rm(temporary, { force: true })));
            if (backupCreated && !needsRecovery) {
                // Leave a cleanup marker if deleting the backup needs to be retried at startup.
                await writeFile(join(backupDirectory, completedBackup), "", { flag: "wx" }).catch(() => undefined);
                await rm(backupDirectory, { recursive: true, force: true }).catch(console.warn);
            }
            this.saving = false;
        }
    }

    private async writeTaggedFile(options: {
        backup: string;
        format: string;
        trackId: number;
        temporary: string;
        ffmpegBinary: string;
        backupDirectory: string;
        original?: IAudioMetadata;
        expectedPictures: string[];
        metadataArguments: string[];
        replacementArtworkPath?: string;
    }) {
        const remux = async (imageArguments: string[], streamMetadata: string[] = []) => {
            await run(options.ffmpegBinary, [
                "-nostdin", "-v", "error", "-n", "-i", options.backup, ...imageArguments,
                "-map_metadata", "0", "-c", "copy", ...streamMetadata, ...options.metadataArguments,
                "-f", options.format, options.temporary,
            ], { timeout: 120000, maxBuffer: 1024 * 1024 });

            return parseAudioFile(options.temporary);
        };

        const defaultImageArguments = options.replacementArtworkPath
            ? ["-i", options.replacementArtworkPath, "-map", "0:a", "-map", "1:v", "-disposition:v:0", "attached_pic"]
            : ["-map", "0"];

        let written: IAudioMetadata | undefined;
        let firstError: unknown;

        try {
            written = await remux(defaultImageArguments);
        }
        catch (error) {
            firstError = error;
        }

        const hashed = written ? hashPictures(written.common.picture) : undefined;
        const pictures = options.original?.common.picture;
        const droppedPicture = hashed !== undefined && !sameHashes(options.expectedPictures, hashed.sorted);

        const shouldRetry = (firstError !== undefined || droppedPicture)
            && !options.replacementArtworkPath
            && !options.original?.format.hasVideo
            && Boolean(pictures?.length)
            && !isKilledProcessError(firstError);

        if (!shouldRetry) {
            if (firstError !== undefined || !written || !hashed) {
                throw firstError;
            }

            return {
                metadata: written,
                pictures: hashed.sorted,
                coverHash: hashed.primary,
            };
        }

        // Re-attach existing artwork with its detected format when mislabeled or unmapped MIME types break stream copy.
        const extracted = await extractPictures(pictures!, options.format, options.backupDirectory, options.trackId);

        if (!extracted) {
            if (firstError !== undefined || !written || !hashed) {
                throw firstError;
            }

            return {
                metadata: written,
                pictures: hashed.sorted,
                coverHash: hashed.primary,
            };
        }

        try {
            await rm(options.temporary, { force: true });
            const retried = await remux(extracted.imageArguments, extracted.streamMetadata);
            const retriedHashed = hashPictures(retried.common.picture);

            return {
                metadata: retried,
                pictures: retriedHashed.sorted,
                coverHash: retriedHashed.primary,
            };
        }
        finally {
            await Promise.allSettled(extracted.files.map((path) => rm(path, { force: true })));
        }
    }
}
