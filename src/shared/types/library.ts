export type Playlist = { id: number; name: string; rule: string | null };
export type IndexedTrack = Omit<Track, "id" | "favorite" | "plays" | "lastPlayed" | "albumArtist"> & {
    albumArtist?: string;
    durationChecked?: number;
};

export type ScanTrack = Required<Omit<IndexedTrack, "durationChecked">> & { durationChecked?: number };

export type IndexedFile = Pick<Required<IndexedTrack>, "path" | "size" | "duration" | "modifiedAt" | "albumArtist" | "durationChecked">;


export type Track = {
    id: number;
    path: string;
    year: number;
    size: number;
    title: string;
    album: string;
    genre: string;
    plays: number;
    artist: string;
    duration: number;
    favorite: number;
    lastPlayed: number;
    modifiedAt?: number;
    albumArtist: string;
    cover: string | null;
};


export type Snapshot = {
    tracks: Track[];
    revision: number;
    folders: string[];
    playlists: Playlist[];
};


export type TrackActivity = Pick<Track, "id" | "plays" | "favorite" | "lastPlayed">;


export type TrackActivityUpdate = {
    revision: number;
    activity: TrackActivity[];
};
