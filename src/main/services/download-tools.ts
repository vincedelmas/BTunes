import {join} from "node:path";
import {promisify} from "node:util";
import {execFile} from "node:child_process";
import {userAgent} from "./http-user-agent.ts";
import {createHash, randomUUID} from "node:crypto";
import {getErrorMessage} from "../../shared/errors.ts";
import type {ToolStatus} from "../../shared/types/downloads.ts";
import {access, chmod, mkdir, open, readdir, readFile, rename, rm, writeFile} from "node:fs/promises";
import {releaseSchema, toolManifestSchema, toolVersionSchema} from "../../shared/schemas/downloads.ts";

const execute = promisify(execFile);
const specifications = [
    { key: "yt-dlp", repo: "yt-dlp/yt-dlp", binaries: { "yt-dlp_linux": "yt-dlp" } },
    {
        key: "ffmpeg",
        repo: "eugeneware/ffmpeg-static",
        binaries: { "ffmpeg-linux-x64": "ffmpeg", "ffprobe-linux-x64": "ffprobe", "linux-x64.LICENSE": "LICENSE.txt", "linux-x64.README": "SOURCE.txt" }
    },
];

export class DownloadTools {
    private readonly root: string;
    private readonly changed: () => void;
    private pending?: Promise<void>;
    private controller = new AbortController();
    private versions: Record<string, string> = {};
    private status: ToolStatus = { checking: false, ready: false, message: "Tools have not been checked yet.", versions: {} };

    constructor(root: string, changed: () => void) {
        this.root = root;
        this.changed = changed;
    }

    snapshot() {
        return structuredClone(this.status);
    }

    ffmpeg() {
        return this.status.ready ? this.path("ffmpeg") : "ffmpeg";
    }

    async pruneInactive() {
        await this.load();
        if (!this.status.ready) return;

        // Run before accepting work so older binaries can never be removed from a running job.
        for (const { key } of specifications) {
            const parent = join(this.root, key);
            const entries = await readdir(parent, { withFileTypes: true });
            for (const entry of entries) {
                if (!entry.isDirectory() || entry.name === this.versions[key]) continue;
                if (toolVersionSchema.safeParse(entry.name).success) {
                    await rm(join(parent, entry.name), { recursive: true, force: true });
                }
            }
        }
    }

    private async load() {
        try {
            this.versions = toolManifestSchema.parse(JSON.parse(await readFile(join(this.root, "versions.json"), "utf8")));
        }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        const paths = [this.path("yt-dlp"), this.path("ffmpeg"), this.path("ffmpeg", "ffprobe")];
        this.status.ready = specifications.every(({ key }) => Object.hasOwn(this.versions, key)) &&
            (await Promise.all(paths.map((path) => access(path).then(() => true, () => false)))).every(Boolean);
        this.status.versions = { ...this.versions };
    }

    path(key: string, binary = key) {
        return join(this.root, key, this.versions[key] ?? "missing", binary);
    }

    check() {
        if (this.pending) return this.pending;
        this.controller = new AbortController();
        this.status.checking = true;
        this.status.message = "Checking download tools…";
        this.changed();
        this.pending = this.update().catch((error: unknown) => {
            this.status.message = getErrorMessage(error);
        }).finally(() => {
            this.status.checking = false;
            this.pending = undefined;
            this.changed();
        });
        return this.pending;
    }

    private async update() {
        await mkdir(this.root, { recursive: true });
        await this.load();
        this.changed();
        if (process.platform !== "linux" || process.arch !== "x64") throw new Error("Managed downloader tools currently support Linux x64.");
        for (const spec of specifications) {
            const response = await fetch("https://api.github.com/repos/" + spec.repo + "/releases/latest", {
                headers: { "User-Agent": userAgent }, signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(20000)]),
            });
            if (!response.ok) throw new Error("Cannot check " + spec.key + " updates (" + response.status + "). Installed tools are kept.");
            const release = releaseSchema.parse(await response.json());
            if (this.versions[spec.key] === release.tag_name && this.status.ready) continue;
            this.status.message = "Installing " + spec.key + " " + release.tag_name + "…";
            this.changed();
            const parent = join(this.root, spec.key);
            await mkdir(parent, { recursive: true });
            const staging = join(parent, ".pending-" + randomUUID());
            await mkdir(staging);
            try {
                for (const [name, binary] of Object.entries(spec.binaries)) {
                    const asset = release.assets.find((asset) => asset.name === name);
                    if (!asset || asset.size > 250 * 1024 * 1024) throw new Error("Download tool asset is missing or too large: " + name);
                    const url = new URL(asset.browser_download_url);
                    if (url.protocol !== "https:" || url.hostname !== "github.com" || !url.pathname.startsWith("/" + spec.repo + "/releases/download/")) throw new Error("Invalid download tool source.");
                    const result = await fetch(url, { signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(180000)]) });
                    if (!result.ok || !result.body) throw new Error("Could not download " + name);
                    const expectedDigest = asset.digest?.startsWith("sha256:") ? asset.digest.slice(7) : undefined;
                    const hash = expectedDigest ? createHash("sha256") : undefined;
                    const binaryPath = join(staging, binary);
                    const handle = await open(binaryPath, "w");
                    let size = 0;
                    try {
                        for await (const chunk of result.body) {
                            size += chunk.byteLength;
                            if (size > asset.size || size > 250 * 1024 * 1024) {
                                throw new Error("Tool download exceeded its advertised size.");
                            }
                            hash?.update(chunk);
                            let offset = 0;
                            while (offset < chunk.byteLength) {
                                const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
                                offset += bytesWritten;
                            }
                        }
                    }
                    finally {
                        await handle.close();
                    }
                    if (size !== asset.size) throw new Error("Incomplete download: " + name);
                    if (expectedDigest && hash!.digest("hex") !== expectedDigest) {
                        throw new Error("Download tool checksum mismatch.");
                    }
                    if (!binary.endsWith(".txt")) await chmod(binaryPath, 0o755);
                }
                await execute(join(staging, spec.key), [spec.key === "yt-dlp" ? "--version" : "-version"], { timeout: 15000 });
                const target = join(parent, release.tag_name);
                // Versions are immutable: running jobs keep their original binaries during updates.
                await rename(staging, target).catch(async (error: NodeJS.ErrnoException) => {
                    if (error.code !== "EEXIST" && error.code !== "ENOTEMPTY") throw error;
                    await access(join(target, spec.key));
                });
                const versions = { ...this.versions, [spec.key]: release.tag_name };
                const manifest = join(this.root, ".versions-" + randomUUID());
                try {
                    await writeFile(manifest, JSON.stringify(versions), { flag: "wx" });
                    await rename(manifest, join(this.root, "versions.json"));
                    this.versions = versions;
                    this.status.versions = { ...versions };
                }
                finally {
                    await rm(manifest, { force: true });
                }
            }
            finally {
                await rm(staging, { recursive: true, force: true });
            }
        }
        await this.load();
        this.status.message = "Download tools are up to date.";
    }

    async acquire() {
        if (!this.status.ready) await this.check();
        if (!this.status.ready) throw new Error(this.status.message);
        return { ytDlp: this.path("yt-dlp"), ffmpeg: this.path("ffmpeg"), ffprobe: this.path("ffmpeg", "ffprobe") };
    }

    async close() {
        this.controller.abort();
        await this.pending;
    }
}
