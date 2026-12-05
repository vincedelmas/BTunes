import {rpc} from "@/lib/rpc";
import type {PlayerState} from "@/types/player";
import {useEffect, useEffectEvent, useRef} from "react";
import type {Track} from "../../../shared/types/library";
import type {MediaCommand, MediaState} from "../../../shared/types/media";


const volumeUpdateIntervalMs = 50;


export function useMediaSession(player: PlayerState, track?: Track) {
    const { id, title = "", album = "", artist = "" } = track ?? {};
    const active = id !== undefined;
    const canWrap = player.repeat !== "off" && player.queue.length > 0;
    const canGoNext = active && (player.queueIndex < player.queue.length - 1 || canWrap);
    const canGoPrevious = active && (player.queueIndex > 0 || canWrap);
    const lastStateKey = useRef<string | undefined>(undefined);
    const lastSentAt = useRef(-Infinity);
    const pendingState = useRef<MediaState | undefined>(undefined);
    const volumeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

    const handleNativeCommand = useEffectEvent((command: MediaCommand) => {
        switch (command.action) {
            case "play":
                player.play();
                break;
            case "pause":
                player.audio.current?.pause();
                break;
            case "stop":
                player.stop();
                break;
            case "next":
                player.next();
                break;
            case "previous":
                player.next(-1);
                break;
            case "toggle":
                player.toggle();
                break;
            case "stream-volume":
                player.setVolume(command.volume);
                player.setNativeVolume(command.native);
                break;
            case "volume":
                player.setVolume(command.volume);
                break;
        }
    });

    useEffect(() => {
        if (!window.btunes.nativeMedia) return;

        return window.btunes.onMediaCommand((command) => handleNativeCommand(command));
    }, []);

    useEffect(() => {
        if (!window.btunes.nativeMedia) return;

        const payload: MediaState = {
            active,
            canGoNext,
            canGoPrevious,
            volume: player.volume,
            playing: player.playing,
            track: id !== undefined ? { id, title, album, artist } : undefined,
        };
        const stateKey = JSON.stringify([active, canGoNext, canGoPrevious, player.playing, id, title, album, artist]);
        const send = (next: MediaState) => {
            lastSentAt.current = performance.now();
            pendingState.current = undefined;
            void rpc("media.update", next).catch(console.error);
        };

        const elapsed = performance.now() - lastSentAt.current;
        if (lastStateKey.current !== stateKey || elapsed >= volumeUpdateIntervalMs) {
            lastStateKey.current = stateKey;
            clearTimeout(volumeTimer.current);
            volumeTimer.current = undefined;
            send(payload);
            return;
        }

        // Coalesce rapid volume-only slider ticks into a single trailing IPC update.
        pendingState.current = payload;
        if (volumeTimer.current !== undefined) return;

        volumeTimer.current = setTimeout(() => {
            volumeTimer.current = undefined;
            if (pendingState.current) send(pendingState.current);
        }, volumeUpdateIntervalMs - elapsed);
    }, [active, canGoNext, canGoPrevious, player.volume, player.playing, id, title, album, artist]);

    useEffect(() => () => {
        clearTimeout(volumeTimer.current);
        volumeTimer.current = undefined;
    }, []);

    const handleAction = useEffectEvent((action: MediaSessionAction) => {
        switch (action) {
            case "play":
                player.play();
                break;
            case "pause":
                player.audio.current?.pause();
                break;
            case "stop":
                player.stop();
                break;
            case "nexttrack":
                player.next();
                break;
            case "previoustrack":
                player.next(-1);
                break;
        }
    });

    useEffect(() => {
        if (!navigator.mediaSession) return;

        const session = navigator.mediaSession;
        const actions: [MediaSessionAction, boolean][] = [
            ["play", active],
            ["pause", active],
            ["stop", active],
            ["nexttrack", canGoNext],
            ["previoustrack", canGoPrevious],
        ];

        for (const [action, enabled] of actions) {
            session.setActionHandler(action, enabled ? () => handleAction(action) : null);
        }

        return () => {
            for (const [action] of actions) session.setActionHandler(action, null);
        };
    }, [active, canGoNext, canGoPrevious]);

    useEffect(() => {
        if (!navigator.mediaSession) return;

        navigator.mediaSession.metadata = active ? new MediaMetadata({ title, album, artist }) : null;
    }, [active, title, album, artist]);

    useEffect(() => {
        if (!navigator.mediaSession) return;
        if (!active) {
            navigator.mediaSession.playbackState = "none";
            return;
        }

        navigator.mediaSession.playbackState = player.playing ? "playing" : "paused";
    }, [active, player.playing]);
}
