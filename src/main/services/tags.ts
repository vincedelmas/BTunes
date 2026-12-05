import {promisify} from "node:util";
import {randomUUID} from "node:crypto";
import {fileHash} from "./file-hash.ts";
import type {BigIntStats} from "node:fs";
import {parseFile} from "music-metadata";
import {execFile} from "node:child_process";
import type {LibraryService} from "./library";
import {tagFields} from "../../shared/tags.ts";
import {tagArguments} from "./tag-arguments.ts";
import {pictureHashes, readTags} from "./metadata.ts";
import type {EmbeddedArtwork} from "../types/artwork.ts";
import type {PlannedFile, SavePlan} from "../types/tags";
import {basename, dirname, extname, join} from "node:path";
import type {IAudioMetadata, IPicture} from "music-metadata";
import {genreChoices, resolveGenre} from "../../shared/genres.ts";
import {tagPatchFieldsSchema} from "../../shared/schemas/tags.ts";
import type {TagPatch, TagPreview, TagSaveResult} from "../../shared/types/tags.ts";
import {chmod, copyFile, lstat, mkdir, readdir, rename, rm, writeFile} from "node:fs/promises";


const run = promisify(execFile);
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


function imageExtension(data: Uint8Array): string | undefined {
    if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
        return "jpg";
    }

    if (
        data.length >= 8
        && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47
        && data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a
    ) {
        return "png";
    }

    if (
        data.length >= 6
        && data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x38
        && (data[4] === 0x37 || data[4] === 0x39) && data[5] === 0x61
    ) {
        return "gif";
    }

    if (data.length >= 2 && data[0] === 0x42 && data[1] === 0x4d) {
        return "bmp";
    }

    if (
        data.length >= 4
        && (
            (data[0] === 0x49 && data[1] === 0x49 && data[2] === 0x2a && data[3] === 0x00)
            || (data[0] === 0x4d && data[1] === 0x4d && data[2] === 0x00 && data[3] === 0x2a)
        )
    ) {
        return "tif";
    }

    return undefined;
}


function isKilledProcessError(error: unknown) {
    return typeof error === "object" && error !== null && "killed" in error && error.killed === true;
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
    private readonly ffmpeg: () => string;
    private readonly backupRoot: string;
    private plans = new Map<string, SavePlan>();
    private readonly library: Pick<LibraryService, "repo" | "index">;

    constructor(library: Pick<LibraryService, "repo" | "index">, backupRoot: string, ffmpeg: () => string = () => "ffmpeg") {
        this.ffmpeg = ffmpeg;
        this.library = library;
        this.backupRoot = backupRoot;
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
        const files: PlannedFile[] = [];
        const patch = tagPatchFieldsSchema.parse(input);
        if (patch.genre) {
            const genres = genreChoices(this.library.repo.genres());
            patch.genre = resolveGenre(patch.genre, genres);
        }

        const preview: TagPreview = { token: randomUUID(), files: [] };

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

        for (const id of new Set(ids)) {
            const track = this.library.repo.get(id);
            if (!track) throw new Error("Track not found.");

            if (!formats[extname(track.path).toLowerCase()]) {
                throw new Error("Tag writing currently supports MP3, FLAC, and M4A files.");
            }

            const source = await sourceInfo(track.path);
            const currentValues = readTags(await parseFile(track.path));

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

            if (!fingerprint) continue;

            files.push({ track, source, fingerprint, patch, artwork });
            preview.files.push({ id, title: track.title, path: track.path, changes });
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

        const replaced: (typeof prepared)[number][] = [];
        const backupDirectory = join(this.backupRoot, token);
        const prepared: { file: PlannedFile; temporary: string; backup: string }[] = [];

        try {
            try {
                await run(this.ffmpeg(), ["-version"], { timeout: 10000 });
            }
            catch {
                throw new Error("FFmpeg is required to save tags. Install FFmpeg for your Linux distribution or set up managed download tools in BTunes.");
            }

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

            // Prepare and verify output before replacing any source file
            for (const file of plan.files) {
                const { track, patch } = file;
                if (!sameSource(await sourceInfo(track.path), file.source)) {
                    throw new Error("A file changed since the preview. Preview your changes again.");
                }

                const temporary = join(dirname(track.path), "." + basename(track.path) + "." + token + ".tmp");
                const backup = join(backupDirectory, track.id + extname(track.path));

                const item = { file, temporary, backup };
                prepared.push(item);

                await copyFile(track.path, backup);
                if (await fileHash(backup) !== file.fingerprint) {
                    throw new Error("A file changed since the preview. Preview your changes again.");
                }

                const original = await parseFile(backup);
                const format = formats[extname(track.path).toLowerCase()];
                const expectedPictures = file.artwork ? [file.artwork.hash] : pictureHashes(original.common.picture);
                const written = await this.writeTaggedFile({
                    backup,
                    format,
                    original,
                    temporary,
                    backupDirectory,
                    expectedPictures,
                    trackId: track.id,
                    metadataArguments: tagArguments(patch),
                    replacementArtworkPath: file.artwork ? imagePath : undefined,
                });
                const writtenValues = readTags(written);

                for (const field of tagFields) {
                    if (patch[field] !== undefined && writtenValues[field] !== patch[field]) {
                        throw new Error(`Could not verify written ${field} tag. Original file not replaced.`);
                    }
                }

                if (JSON.stringify(expectedPictures) !== JSON.stringify(pictureHashes(written.common.picture))) {
                    throw new Error("Artwork verification failed. Original file not replaced.");
                }

                await chmod(temporary, Number(file.source.mode));
            }

            for (const item of prepared) {
                if (!sameSource(await sourceInfo(item.file.track.path), item.file.source)) {
                    throw new Error("A file changed during the save. Preview your changes again.");
                }

                await rename(item.temporary, item.file.track.path);
                replaced.push(item);
            }

            for (const { file } of prepared) {
                await this.library.index(file.track.path);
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
                    await this.library.index(item.file.track.path);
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
            await Promise.allSettled(prepared.map(({ temporary }) => rm(temporary, { force: true })));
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
        backupDirectory: string;
        original: IAudioMetadata;
        expectedPictures: string[];
        metadataArguments: string[];
        replacementArtworkPath?: string;
    }) {
        const remux = async (imageArguments: string[], streamMetadata: string[] = []) => {
            await run(this.ffmpeg(), [
                "-nostdin", "-v", "error", "-n", "-i", options.backup, ...imageArguments,
                "-map_metadata", "0", "-c", "copy", ...streamMetadata, ...options.metadataArguments,
                "-f", options.format, options.temporary,
            ], { timeout: 120000, maxBuffer: 1024 * 1024 });

            return parseFile(options.temporary);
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

        const pictures = options.original.common.picture;
        const expectedJson = JSON.stringify(options.expectedPictures);
        const droppedPicture = written !== undefined
            && expectedJson !== JSON.stringify(pictureHashes(written.common.picture));

        const shouldRetry = (firstError !== undefined || droppedPicture)
            && !options.replacementArtworkPath
            && !options.original.format.hasVideo
            && Boolean(pictures?.length)
            && !isKilledProcessError(firstError);

        if (!shouldRetry) {
            if (firstError !== undefined || !written) {
                throw firstError;
            }

            return written;
        }

        // Re-attach existing artwork with its detected format when mislabeled or unmapped MIME types break stream copy.
        const extracted = await extractPictures(pictures!, options.format, options.backupDirectory, options.trackId);

        if (!extracted) {
            if (firstError !== undefined || !written) {
                throw firstError;
            }

            return written;
        }

        try {
            await rm(options.temporary, { force: true });
            return await remux(extracted.imageArguments, extracted.streamMetadata);
        }
        finally {
            await Promise.allSettled(extracted.files.map((path) => rm(path, { force: true })));
        }
    }
}
