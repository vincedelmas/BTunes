import {rpc} from "@/lib/rpc";
import {genreChoices} from "../../../shared/genres";
import {usePreference} from "@/hooks/use-preference";
import {sortTracks} from "../../../shared/track-sorting";
import type {CollectionLocation} from "@/types/collection";
import type {TrackSort} from "../../../shared/types/track-sorting";
import {trackSortSchema} from "../../../shared/schemas/preferences";
import {duplicateKey, getAlbumArtist, groupAlbums} from "@/lib/music";
import {selectSmartMix, smartMixes} from "../../../shared/smart-mixes";
import type {Snapshot, Track, TrackActivity} from "../../../shared/types/library";
import {useDeferredValue, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState} from "react";


const searchHaystacks = new WeakMap<Track, string>();

const viewTitles: Record<string, string> = {
    albums: "Albums",
    tracks: "Songs",
    artists: "Artists",
    history: "Recently played",
    duplicates: "Possible duplicates",
    android: "Devices",
    downloads: "Downloads",
};


function searchHaystack(track: Track) {
    let cached = searchHaystacks.get(track);
    if (cached === undefined) {
        cached = [track.title, track.artist, track.albumArtist, track.album].join(" ").toLocaleLowerCase();
        searchHaystacks.set(track, cached);
    }

    return cached;
}


function isPresortedSmartMix(view: string, sort: TrackSort) {
    if (view !== "mix:recently-added" && view !== "mix:most-played") return false;
    const mix = smartMixes.find((item) => item.id === view);
    return Boolean(mix && mix.sort.field === sort.field && mix.sort.descending === sort.descending);
}


function collectTracks(
    tracks: Track[],
    view: string,
    artist: string,
    search: string,
    playlistIds: number[],
    sort: TrackSort,
) {
    if (view === "settings" || view === "android" || view === "downloads") return [];

    const duplicates = new Map<string, number>();
    const duplicateKeys = new Map<number, string>();
    const playlistMembers = new Set(playlistIds);
    const query = search.trim().toLocaleLowerCase();
    const isPlaylist = view.startsWith("playlist:");
    const isDuplicates = view === "duplicates";

    if (isDuplicates) {
        for (const track of tracks) {
            const key = duplicateKey(track);
            duplicateKeys.set(track.id, key);
            duplicates.set(key, (duplicates.get(key) ?? 0) + 1);
        }
    }

    const filtered = selectSmartMix(view, tracks, { sort: false }).filter((track) => {
        if (query && !searchHaystack(track).includes(query)) return false;
        if (artist && getAlbumArtist(track) !== artist) return false;
        if (isPlaylist && !playlistMembers.has(track.id)) return false;

        return !isDuplicates || (duplicates.get(duplicateKeys.get(track.id)!) ?? 0) >= 2;
    });

    if (isPresortedSmartMix(view, sort)) return filtered;

    return sortTracks(filtered, sort);
}


export function useCollection(
    data: Snapshot,
    onError: (error: unknown) => void,
    catalogTracks: Track[],
    activity: ReadonlyMap<number, TrackActivity>,
) {
    const history = useRef<CollectionLocation[]>([]);
    const future = useRef<CollectionLocation[]>([]);
    const [view, setView] = useState("tracks");
    const [search, updateSearch] = useState("");
    const deferredSearch = useDeferredValue(search);
    const [artist, updateArtistState] = useState("");
    const location = useRef<CollectionLocation>({ view, search, artist });
    const [savedSort, setSavedSort] = usePreference<TrackSort>("btunes.song-sort.v1", trackSortSchema, { field: "title", descending: false });
    const [mixSorts, setMixSorts] = useState<Record<string, TrackSort>>({});
    const smartMix = smartMixes.find((mix) => mix.id === view);
    const sort = smartMix ? (mixSorts[view] ?? smartMix.sort) : savedSort;

    function setSort(next: TrackSort) {
        if (smartMix) setMixSorts((previous) => ({ ...previous, [view]: next }));
        else setSavedSort(next);
    }

    const [playlistIds, setPlaylistIds] = useState<number[]>([]);
    const [selected, setSelected] = useState<number[]>([]);

    const genres = useMemo(
        () => genreChoices(catalogTracks.map((track) => track.genre)),
        [catalogTracks],
    );
    const activePlaylist = data.playlists.find((playlist) => "playlist:" + playlist.id === view);
    const playlistId = activePlaylist?.id;
    const reportPlaylistError = useEffectEvent(onError);

    useEffect(() => {
        let active = true;
        if (!playlistId) return;

        void rpc("playlist.tracks", { id: playlistId })
            .then((ids) => {
                if (active) setPlaylistIds(ids);
            })
            .catch((error) => {
                if (active) reportPlaylistError(error);
            });

        return () => {
            active = false;
        };
    }, [playlistId, data.playlists]);

    const allTracks = data.tracks;
    const activityAffectsOrder =
        view === "mix:most-played"
        || view === "mix:never-played"
        || view === "history"
        || sort.field === "plays"
        || sort.field === "lastPlayed";

    const baseTracks = useMemo(
        () => (activityAffectsOrder
            ? []
            : collectTracks(catalogTracks, view, artist, deferredSearch, playlistIds, sort)),
        [activityAffectsOrder, catalogTracks, view, artist, deferredSearch, playlistIds, sort],
    );

    // Skip full re-sorting on activity-only updates unless the view or sort depends on plays/lastPlayed.
    // TrackTable compares the array by identity at its uncompiled virtualization boundary.
    const tracks = useMemo(() => {
        if (activityAffectsOrder) {
            return collectTracks(allTracks, view, artist, deferredSearch, playlistIds, sort);
        }

        if (!activity.size || !baseTracks.some((track) => activity.has(track.id))) {
            return baseTracks;
        }

        return baseTracks.map((track) => {
            const change = activity.get(track.id);
            return change ? { ...track, ...change } : track;
        });
    }, [activityAffectsOrder, allTracks, activity, baseTracks, view, artist, deferredSearch, playlistIds, sort]);
    const albums = view === "albums" ? groupAlbums(tracks) : [];
    const title = smartMix?.name ?? viewTitles[view] ?? activePlaylist?.name ?? "Playlist";

    useLayoutEffect(() => {
        location.current = { view, search, artist };
    }, [view, search, artist]);

    function applyLocation(patch: Partial<CollectionLocation>) {
        const next = { ...location.current, ...patch };
        location.current = next;
        if (patch.view !== undefined) setView(patch.view);
        if (patch.search !== undefined) updateSearch(patch.search);
        if (patch.artist !== undefined) updateArtistState(patch.artist);
    }

    function setArtist(next: string) {
        applyLocation({ artist: next });
    }

    function clearFilters() {
        applyLocation({ search: "", artist: "" });
    }

    function currentLocation(): CollectionLocation {
        return { ...location.current };
    }

    function rememberView() {
        history.current.push(currentLocation());
        if (history.current.length > 100) history.current.shift();
        future.current = [];
    }

    function restore(target: CollectionLocation) {
        const currentView = location.current.view;
        const missingPlaylist = target.view.startsWith("playlist:") && !data.playlists.some((playlist) => "playlist:" + playlist.id === target.view);
        const restoredView = missingPlaylist ? "tracks" : target.view;
        applyLocation({ view: restoredView, search: target.search, artist: target.artist });
        setSelected([]);
        if (restoredView !== currentView) setPlaylistIds([]);
    }

    function takeDifferentLocation(stack: CollectionLocation[]) {
        const current = currentLocation();
        while (stack.length) {
            const next = stack.pop()!;
            if (next.view !== current.view || next.search !== current.search || next.artist !== current.artist) return next;
        }
        return undefined;
    }

    function goBack() {
        const previous = takeDifferentLocation(history.current);
        if (!previous) return;

        future.current.push(currentLocation());
        restore(previous);
    }

    function goForward() {
        const next = takeDifferentLocation(future.current);
        if (!next) return;

        history.current.push(currentLocation());
        restore(next);
    }

    function setSearch(value: string) {
        // One history entry per search, rather than one per keystroke.
        if (!location.current.search && value) rememberView();
        else future.current = [];
        applyLocation({ search: value });
    }

    function clearSearch() {
        if (!location.current.search) return;

        // Leaving a search via X keeps it ahead, ready for Mouse 5 to reopen.
        future.current.push(currentLocation());
        applyLocation({ search: "" });
        setSelected([]);
    }

    function navigate(nextView: string) {
        if (nextView === location.current.view) return;

        rememberView();
        applyLocation({ view: nextView, search: "", artist: "" });
        setSelected([]);
        setPlaylistIds([]);
    }

    function showArtist(name: string) {
        if (location.current.view === "tracks") rememberView();
        navigate("tracks");
        clearFilters();
        setSelected([]);
        setArtist(name);
    }

    return {
        view, search, deferredSearch, artist, sort, selected, tracks, albums,
        genres, activePlaylist, title, smartMix, setSearch,
        setArtist, setSort, setSelected, navigate, goBack,
        goForward, clearSearch, showArtist, clearFilters,
    };
}
