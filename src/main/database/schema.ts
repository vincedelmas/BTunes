import {index, integer, primaryKey, real, sqliteTable, text} from "drizzle-orm/sqlite-core";


export const tracks = sqliteTable("tracks", {
    id: integer().primaryKey(),
    path: text().notNull().unique(),
    title: text().notNull(),
    artist: text().notNull(),
    albumArtist: text("album_artist").notNull().default(""),
    album: text().notNull(),
    genre: text().notNull(),
    year: integer().notNull(),
    size: integer().notNull(),
    modifiedAt: real("modified_at").notNull().default(0),
    duration: real().notNull(),
    durationChecked: integer("duration_checked").notNull().default(0),
    plays: integer().notNull().default(0),
    favorite: integer().notNull().default(0),
    lastPlayed: integer().notNull().default(0),
    cover: text(),
}, (table) => [
    index("track_library_order").on(table.artist, table.album, table.title),
]);


export const folders = sqliteTable("folders", {
    path: text().primaryKey(),
    identity: text().notNull().default(""),
});


export const playlists = sqliteTable("playlists", {
    id: integer().primaryKey(),
    rule: text(),
    name: text().notNull(),
});


export const playlistTracks = sqliteTable("playlist_tracks", {
    trackId: integer().notNull().references(() => tracks.id, { onDelete: "cascade" }),
    playlistId: integer().notNull().references(() => playlists.id, { onDelete: "cascade" }),
}, (table) => [
    primaryKey({ columns: [table.playlistId, table.trackId] }),
    index("playlist_track_id").on(table.trackId),
]);

export const appSettings = sqliteTable("app_settings", {
    key: text().primaryKey(),
    value: text().notNull(),
});

export const downloadHistory = sqliteTable("download_history", {
    videoId: text("video_id").primaryKey(),
    path: text().notNull(),
    completedAt: integer("completed_at").notNull(),
});
