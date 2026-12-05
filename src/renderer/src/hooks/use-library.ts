import {rpc} from "@/lib/rpc";
import {getErrorMessage} from "../../../shared/errors";
import {useStateRefresh} from "@/hooks/use-state-refresh";
import {useCallback, useEffect, useRef, useState} from "react";
import type {Snapshot, Track, TrackActivity} from "../../../shared/types/library";


const emptyActivity: ReadonlyMap<number, TrackActivity> = new Map();


export function useLibrary() {
    const [ready, setReady] = useState(false);
    const [error, setError] = useState("");
    const [busy, setBusy] = useState(false);
    const [notice, setNotice] = useState("");
    const [catalogTracks, setCatalogTracks] = useState<Track[]>([]);
    const [activity, setActivity] = useState<ReadonlyMap<number, TrackActivity>>(emptyActivity);
    const [data, setData] = useState<Snapshot>({
        revision: 0,
        tracks: [],
        playlists: [],
        folders: [],
    });

    const revision = useRef<number | undefined>(undefined);
    const refreshing = useRef<Promise<void> | undefined>(undefined);

    // Keep the action callbacks stable for the uncompiled TrackTable.
    const refresh = useCallback(() => {
        if (refreshing.current) return refreshing.current;

        const input = revision.current === undefined ? undefined : { revision: revision.current, trackActivity: true };
        const request = rpc("library.get", input)
            .then((update) => {
                if (!update) return;
                revision.current = update.revision;
                if ("tracks" in update) {
                    setData(update);
                    setCatalogTracks(update.tracks);
                    setActivity(emptyActivity);
                    return;
                }

                const delta = new Map(update.activity.map((track) => [track.id, track]));
                setActivity((previous) => {
                    const next = new Map(previous);
                    for (const [id, entry] of delta) next.set(id, entry);
                    return next;
                });
                setData((previous) => ({
                    ...previous,
                    revision: update.revision,
                    tracks: previous.tracks.map((track) => {
                        const change = delta.get(track.id);
                        return change ? { ...track, ...change } : track;
                    }),
                }));
            })
            .finally(() => {
                refreshing.current = undefined;
                setReady(true);
            });

        refreshing.current = request;
        return request;
    }, []);

    function reconcile() {
        setBusy(true);

        return rpc("library.refresh", undefined)
            .then(async (result) => {
                await refresh();
                setNotice(result.errors.length ? "Some music folders could not be refreshed. Check that they are available." : "Library refreshed.");
            })
            .finally(() => {
                setBusy(false);
            });
    }

    const reportError = useCallback((error: unknown) => setError(getErrorMessage(error)), []);

    useStateRefresh("library", async (isActive) => {
        // A manual refresh may have read the previous revision before this notification.
        await refreshing.current?.catch(() => undefined);
        if (isActive()) await refresh();
    }, reportError);

    useEffect(() => {
        if (!notice) return;

        const timer = setTimeout(() => setNotice(""), 4000);
        return () => clearTimeout(timer);
    }, [notice]);

    function importFolder() {
        setBusy(true);
        setError("");

        return rpc("library.import", undefined)
            .then(async (result) => {
                if (!result) return;

                let message = result.imported + " songs indexed.";
                if (result.errors.length) message += " " + result.errors.length + " files skipped.";

                setNotice(message);
                await refresh();
            })
            .catch((error: unknown) => {
                reportError(error);
            })
            .finally(() => {
                setBusy(false);
            });
    }

    const updatePlaylist = useCallback(async (method: "playlist.add" | "playlist.remove", playlistId: number, trackIds: number[], message: string) => {
        try {
            await rpc(method, { playlistId, trackIds });
            setNotice(message);
            await refresh();
        }
        catch (error) {
            reportError(error);
        }
    }, [refresh, reportError]);

    const addToPlaylist = useCallback((playlistId: number, trackIds: number[]) => (
        updatePlaylist("playlist.add", playlistId, trackIds, "Songs added to playlist.")
    ), [updatePlaylist]);

    const removeFromPlaylist = useCallback((playlistId: number, trackIds: number[]) => (
        updatePlaylist("playlist.remove", playlistId, trackIds, "Songs removed from playlist.")
    ), [updatePlaylist]);

    return {
        ready,
        data,
        busy,
        error,
        notice,
        refresh,
        activity,
        reconcile,
        setError,
        setNotice,
        reportError,
        importFolder,
        catalogTracks,
        addToPlaylist,
        removeFromPlaylist,
    };
}
