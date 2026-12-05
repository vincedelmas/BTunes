import {promisify} from "node:util";
import {readFile} from "node:fs/promises";
import {createInterface} from "node:readline";
import {execFile, spawn} from "node:child_process";


const selfEchoWindowMs = 250;
const execute = promisify(execFile);
const runPactl = async (args: string[]) => {
    const result = await execute("pactl", args, { timeout: 3000, maxBuffer: 1024 * 1024 });
    return result.stdout;
};


interface AudioStream {
    mute: boolean;
    index: number;
    properties: Record<string, string>;
    volume: Record<string, { value: number }>;
}


type PendingSync = "none" | "write" | "discover";


async function ownsProcess(pid: number) {
    for (let depth = 0; depth < 40 && pid > 1; depth++) {
        if (pid === process.pid) return true;

        try {
            const status = await readFile(`/proc/${pid}/status`, "utf8");
            pid = Number(status.match(/^PPid:\s+(\d+)/m)?.[1]);
        }
        catch {
            return false;
        }
    }

    return false;
}


export class StreamVolumeService {
    private busy = false;
    private dirty = false;
    private closed = false;
    private playing = false;
    private revision = 0;
    private volume: number | undefined;
    private streams = new Set<number>();
    private mutedStreams = new Set<number>();
    private pendingSync: PendingSync = "none";
    private ignoreEchoUntil = new Map<number, number>();
    private subscription?: ReturnType<typeof spawn>;
    private retry?: ReturnType<typeof setTimeout>;
    private eventTimer?: ReturnType<typeof setTimeout>;
    private fallback?: ReturnType<typeof setInterval>;
    private reported: { volume: number; native: boolean } | undefined;

    private readonly now: () => number;
    private readonly run: typeof runPactl;
    private readonly owns: typeof ownsProcess;
    private readonly notify: (volume: number, native: boolean) => void;

    constructor(
        notify: (volume: number, native: boolean) => void,
        run = runPactl,
        owns = ownsProcess,
        now = Date.now,
    ) {
        this.now = now;
        this.run = run;
        this.owns = owns;
        this.notify = notify;
    }

    start() {
        if (this.closed || this.subscription || this.retry) return;

        const subscription = spawn("pactl", ["subscribe"], {
            env: { ...process.env, LC_ALL: "C" },
            stdio: ["ignore", "pipe", "ignore"],
        });
        this.subscription = subscription;
        const lines = createInterface({ input: subscription.stdout });
        lines.on("line", (line) => {
            clearInterval(this.fallback);
            this.fallback = undefined;
            this.handleSubscriptionLine(line);
        });
        subscription.on("spawn", () => {
            void this.refresh();
        });
        subscription.on("error", () => {
            // The close handler handles both missing pactl and a lost audio server.
        });
        subscription.once("close", () => {
            this.subscription = undefined;
            if (this.closed) return;

            this.clearCachedStreams();
            void this.refresh();

            if (!this.fallback) {
                this.fallback = setInterval(() => {
                    if (this.playing) void this.refresh();
                }, 2000);
                this.fallback.unref();
            }

            this.retry = setTimeout(() => {
                this.retry = undefined;
                this.start();
            }, 30000);
            this.retry.unref();
        });
    }

    private handleSubscriptionLine(line: string) {
        const change = /^Event '(new|change|remove)' on sink-input #(\d+)$/.exec(line);
        if (!change || this.eventTimer || this.closed) return;

        const streamId = Number(change[2]);
        if (change[1] !== "new" && !this.streams.has(streamId)) return;
        if (change[1] === "change" && (this.ignoreEchoUntil.get(streamId) ?? 0) > this.now()) return;

        this.eventTimer = setTimeout(() => {
            this.eventTimer = undefined;
            void this.refresh();
        }, 50);
        this.eventTimer.unref();
    }

    private clearCachedStreams() {
        this.streams.clear();
        this.mutedStreams.clear();
        this.ignoreEchoUntil.clear();
    }

    private markSelfEcho(streamId: number) {
        this.ignoreEchoUntil.set(streamId, this.now() + selfEchoWindowMs);
    }

    private async applyVolume(streamId: number, streamVolume: number, volume: number, muted: boolean) {
        this.markSelfEcho(streamId);
        await this.run(["set-sink-input-volume", String(streamId), String(streamVolume)]);
        if (muted && volume > 0) {
            this.markSelfEcho(streamId);
            await this.run(["set-sink-input-mute", String(streamId), "0"]);
            this.mutedStreams.delete(streamId);
        }
        this.markSelfEcho(streamId);
    }

    close() {
        this.closed = true;
        clearTimeout(this.retry);
        clearTimeout(this.eventTimer);
        clearInterval(this.fallback);
        this.subscription?.kill();
    }

    async setVolume(volume: number, playing = this.playing, replayMode = false) {
        if (this.closed) return;

        const playingChanged = this.playing !== playing;
        this.playing = playing;
        if (this.volume === volume) {
            // Replay the known mode when a new renderer subscribes.
            if (replayMode && this.reported) this.notify(this.reported.volume, this.reported.native);
            if (playingChanged) await this.refresh();
            return;
        }

        this.volume = volume;
        this.dirty = true;
        this.revision++;
        await this.sync(false);
    }

    private report(native: boolean) {
        if (this.closed || this.volume === undefined) return;
        if (this.reported?.volume === this.volume && this.reported.native === native) return;

        this.reported = { native, volume: this.volume };
        this.notify(this.volume, native);
    }

    refresh() {
        return this.sync(true);
    }

    private async sync(forceDiscover: boolean) {
        if (this.closed || this.volume === undefined) return;
        if (this.busy) {
            if (forceDiscover || this.pendingSync === "none") {
                this.pendingSync = forceDiscover ? "discover" : "write";
            }
            return;
        }

        this.busy = true;
        const revision = this.revision;

        try {
            if (!forceDiscover && this.dirty && this.streams.size > 0) {
                const volume = this.volume;
                // PulseAudio volume is cubic; the player preference is linear signal gain.
                const streamVolume = Math.round(Math.cbrt(volume) * 65536);

                try {
                    for (const streamId of this.streams) {
                        await this.applyVolume(streamId, streamVolume, volume, this.mutedStreams.has(streamId));
                        if (this.closed || revision !== this.revision || !this.streams.size) return;
                    }

                    this.dirty = false;
                    this.report(true);
                    return;
                }
                catch {
                    // Cached stream indices can disappear before pactl subscribe reports removal.
                    this.clearCachedStreams();
                    if (this.closed || revision !== this.revision) return;
                }
            }

            const inputs: AudioStream[] = JSON.parse(await this.run(["-f", "json", "list", "sink-inputs"]));
            const streams: AudioStream[] = [];

            for (const input of inputs) {
                const pid = Number(input.properties["application.process.id"]);
                if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(input.index)) continue;
                if (await this.owns(pid)) streams.push(input);
            }

            if (this.closed || revision !== this.revision) return;

            if (!streams.length) {
                this.clearCachedStreams();
                this.report(false);
                return;
            }

            this.mutedStreams = new Set(streams.filter((stream) => stream.mute).map((stream) => stream.index));
            const added = streams.some((stream) => !this.streams.has(stream.index));
            if (this.dirty || added) {
                const volume = this.volume;
                // PulseAudio volume is cubic; the player preference is linear signal gain.
                const streamVolume = Math.round(Math.cbrt(volume) * 65536);
                for (const stream of streams) {
                    await this.applyVolume(stream.index, streamVolume, volume, stream.mute);
                }
                if (this.closed || revision !== this.revision) return;

                this.dirty = false;
            }
            else {
                const stream = streams[0];
                const channels = Object.values(stream.volume);
                if (!channels.length) return;

                const streamVolume = Math.max(...channels.map((channel) => channel.value)) / 65536;
                const observed = stream.mute ? 0 : streamVolume ** 3;
                this.volume = Math.max(0, Math.min(1, Math.round(observed * 100) / 100));
            }

            this.streams = new Set(streams.map((stream) => stream.index));
            for (const streamId of this.ignoreEchoUntil.keys()) {
                if (!this.streams.has(streamId)) this.ignoreEchoUntil.delete(streamId);
            }
            this.report(true);
        }
        catch {
            // Keep HTML audio volume working when pactl or an audio server is unavailable.
            this.clearCachedStreams();
            this.report(false);
        }
        finally {
            this.busy = false;
            const next = this.pendingSync;
            this.pendingSync = "none";
            if (next !== "none") {
                await this.sync(next === "discover");
            }
        }
    }
}
