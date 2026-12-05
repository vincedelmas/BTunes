import {createHash} from "node:crypto";
import type {IAudioMetadata, IOptions} from "music-metadata";


let metadataModule: Promise<typeof import("music-metadata")> | undefined;


export async function parseAudioFile(path: string, options?: IOptions): Promise<IAudioMetadata> {
    metadataModule ??= import("music-metadata").catch((error: unknown) => {
        metadataModule = undefined;
        throw error;
    });
    const { parseFile } = await metadataModule;
    return parseFile(path, options);
}


export function readTags(metadata: IAudioMetadata) {
    let artist = metadata.common.artist ?? "";
    const legacy = metadata.native["ID3v2.3"] ?? metadata.native["ID3v2.2"];

    const credits = legacy?.filter((tag) => tag.id === "TPE1" || tag.id === "TP1")
        .map((tag) => tag.value).filter((value): value is string => typeof value === "string");

    // Older ID3 text uses '/' as separator, even inside literal names such as AC/DC
    if (credits && credits.length > 1 && artist === credits[0]) {
        artist = credits.join("/");
    }

    return {
        artist,
        year: metadata.common.year ?? 0,
        title: metadata.common.title ?? "",
        album: metadata.common.album ?? "",
        genre: metadata.common.genre?.[0] ?? "",
        albumArtist: metadata.common.albumartist ?? "",
    };
}

export function hashPictures(pictures: IAudioMetadata["common"]["picture"]) {
    const raw = (pictures ?? []).map((picture) => createHash("sha256").update(picture.data).digest("hex"));
    return {
        primary: raw[0] ?? null,
        sorted: [...raw].sort(),
    };
}

export function pictureHashes(pictures: IAudioMetadata["common"]["picture"]) {
    return hashPictures(pictures).sorted;
}
