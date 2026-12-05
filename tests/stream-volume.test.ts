import {test} from "node:test";
import assert from "node:assert/strict";
import {StreamVolumeService} from "../src/main/services/stream-volume.ts";


function fixture() {
    const writes: string[][] = [];
    const notifications: { volume: number; native: boolean }[] = [];
    let reads = 0;
    let inputs = [stream(1, 10), stream(2, 20)];
    const service = new StreamVolumeService(
        (volume, native) => notifications.push({ volume, native }),
        async (args) => {
            if (args[0] === "-f") {
                reads++;
                return JSON.stringify(inputs);
            }
            writes.push(args);
            const input = inputs.find((item) => item.index === Number(args[1]));
            if (input && args[0] === "set-sink-input-volume") {
                input.volume.mono.value = Number(args[2]);
            }
            return "";
        },
        async (pid) => pid === 10,
    );
    return { service, writes, notifications, reads: () => reads, replace: (value: typeof inputs) => { inputs = value; } };
}


function stream(index: number, pid: number, volume = 1, mute = false) {
    return {
        mute,
        index,
        volume: { mono: { value: volume * 65536 } },
        properties: { "application.process.id": String(pid) },
    };
}


void test("app volume controls only its own stream and desktop changes return to the app", async () => {
    const state = fixture();
    await state.service.setVolume(0.4);
    assert.deepEqual(state.writes, [["set-sink-input-volume", "1", "48287"]]);
    assert.deepEqual(state.notifications, [{ volume: 0.4, native: true }]);
    state.replace([stream(1, 10, 0.5), stream(2, 20)]);
    await state.service.refresh();
    assert.deepEqual(state.notifications.at(-1), { volume: 0.13, native: true });
    assert.equal(state.writes.length, 1, "Reading a desktop change must not apply volume a second time");
    await state.service.setVolume(0.8);
    assert.deepEqual(state.writes.at(-1), ["set-sink-input-volume", "1", "60838"]);
    state.service.close();
});


void test("volume survives stream recreation and falls back when no stream is present", async () => {
    const state = fixture();
    await state.service.setVolume(0.3);
    state.replace([]);
    await state.service.refresh();
    assert.deepEqual(state.notifications.at(-1), { volume: 0.3, native: false });
    state.replace([stream(9, 10)]);
    await state.service.refresh();
    assert.deepEqual(state.writes.at(-1), ["set-sink-input-volume", "9", "43872"]);
    assert.deepEqual(state.notifications.at(-1), { volume: 0.3, native: true });
    state.service.close();
});


void test("desktop mute reaches the app and raising volume unmutes its stream", async () => {
    const state = fixture();
    await state.service.setVolume(0.3);
    state.replace([stream(1, 10, 0.3, true)]);
    await state.service.refresh();
    assert.deepEqual(state.notifications.at(-1), { volume: 0, native: true });
    await state.service.setVolume(0.2);
    assert.deepEqual(state.writes.slice(-2), [
        ["set-sink-input-volume", "1", "38326"],
        ["set-sink-input-mute", "1", "0"],
    ]);
    state.service.close();
});


void test("missing pactl preserves internal volume and closed services stop notifying", async () => {
    const notifications: boolean[] = [];
    const service = new StreamVolumeService(
        (_volume, native) => notifications.push(native),
        async () => { throw new Error("pactl unavailable"); },
    );
    await service.setVolume(0.5);
    assert.deepEqual(notifications, [false]);
    service.close();
    await service.setVolume(0.2);
    assert.deepEqual(notifications, [false]);
});


void test("a reopened renderer receives the active stream mode even when volume is unchanged", async () => {
    const state = fixture();
    await state.service.setVolume(0.4);
    state.notifications.length = 0;
    await state.service.setVolume(0.4);
    assert.deepEqual(state.notifications, []);
    await state.service.setVolume(0.4, false, true);
    assert.deepEqual(state.notifications, [{ volume: 0.4, native: true }]);
    assert.equal(state.reads(), 1, "Unchanged media state and renderer reloads should reuse the known stream mode");
    state.service.close();
});


void test("low app volume preserves linear gain and mute and full volume remain exact", async () => {
    const state = fixture();
    // Reference values from libpulse's pa_sw_volume_from_linear, rather than percentages.
    for (const [gain, raw] of [[0.1, 30419], [0, 0], [1, 65536]]) {
        await state.service.setVolume(gain);
        assert.deepEqual(state.writes.at(-1), ["set-sink-input-volume", "1", String(raw)]);
        await state.service.refresh();
        assert.deepEqual(state.notifications.at(-1), { volume: gain, native: true });
    }
    state.service.close();
});


void test("cached stream writes skip sink-input discovery, recover when a stream disappears, and suppress self-echoes", async () => {
    const writes: string[][] = [];
    let reads = 0;
    let clock = 1000;
    let inputs = [stream(1, 10)];
    const service = new StreamVolumeService(
        () => undefined,
        async (args) => {
            if (args[0] === "-f") {
                reads++;
                return JSON.stringify(inputs);
            }

            const target = Number(args[1]);
            const input = inputs.find((item) => item.index === target);
            if (!input) throw new Error("No such entity");
            writes.push(args);
            if (args[0] === "set-sink-input-volume") {
                input.volume.mono.value = Number(args[2]);
            }
            return "";
        },
        async (pid) => pid === 10,
        () => clock,
    );

    await service.setVolume(0.4);
    assert.equal(reads, 1);

    await service.setVolume(0.5);
    await service.setVolume(0.6);
    assert.equal(reads, 1, "Direct writes should reuse cached stream IDs without re-listing sink-inputs");
    assert.equal(writes.length, 3);

    const handleLine = (service as unknown as { handleSubscriptionLine: (line: string) => void }).handleSubscriptionLine.bind(service);
    handleLine("Event 'change' on sink-input #1");
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(reads, 1, "Self-echoed change events within the cooldown window should be ignored");

    clock += 300;
    handleLine("Event 'change' on sink-input #1");
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(reads, 2, "Change events after the cooldown window should trigger discovery");

    inputs = [stream(7, 10)];
    await service.setVolume(0.8);
    assert.equal(reads, 3, "A failed direct write should fall back to sink-input discovery");
    assert.deepEqual(writes.at(-1), ["set-sink-input-volume", "7", "60838"]);
    service.close();
});
