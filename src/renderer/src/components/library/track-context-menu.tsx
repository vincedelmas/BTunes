import {rpc} from "@/lib/rpc";
import type {ReactElement} from "react";
import {getAlbumArtist} from "@/lib/music";
import type {TrackActions} from "@/types/track-actions";
import {getErrorMessage} from "../../../../shared/errors";
import type {Playlist, Track} from "../../../../shared/types/library";
import type {TrackContextMenuState} from "@/hooks/use-track-context-menu";
import {Clipboard, Disc3, FolderOpen, ListEnd, ListPlus, Pencil, Play, UserRound, X} from "lucide-react";
import {
    ContextMenu,
    ContextMenuContent,
    ContextMenuGroup,
    ContextMenuItem,
    ContextMenuLabel,
    ContextMenuSeparator,
    ContextMenuSub,
    ContextMenuSubContent,
    ContextMenuSubTrigger,
    ContextMenuTrigger,
} from "@/components/ui/context-menu";


interface TrackContextMenuItemsProps {
    tracks: Track[];
    playlists: Playlist[];
    actions: TrackActions;
}


function TrackContextMenuItems({ tracks, playlists, actions }: TrackContextMenuItemsProps) {
    const first = tracks[0];
    const classicPlaylists = playlists.filter((playlist) => !playlist.rule);

    return (
        <>
            <ContextMenuGroup>
                <ContextMenuLabel>
                    {tracks.length === 1 ? first.title : tracks.length + " songs"}
                </ContextMenuLabel>
                <ContextMenuItem onClick={() => actions.onPlay(first, tracks)}>
                    <Play/>
                    Play now
                </ContextMenuItem>
                <ContextMenuItem onClick={() => actions.onEnqueue(tracks, true)}>
                    <ListPlus/>
                    Play next
                </ContextMenuItem>
                <ContextMenuItem onClick={() => actions.onEnqueue(tracks)}>
                    <ListEnd/>
                    Add to queue
                </ContextMenuItem>
            </ContextMenuGroup>
            <ContextMenuSeparator/>
            <ContextMenuGroup>
                <ContextMenuItem onClick={() => actions.onEdit(tracks)}>
                    <Pencil/>
                    Edit tags
                    {tracks.length > 1 ? " (" + tracks.length + ")" : ""}
                </ContextMenuItem>
                {!!classicPlaylists.length && (
                    <ContextMenuSub>
                        <ContextMenuSubTrigger>
                            <ListPlus/>
                            Add to playlist
                        </ContextMenuSubTrigger>
                        <ContextMenuSubContent className="track-menu">
                            <ContextMenuGroup>
                                {classicPlaylists.map((playlist) => (
                                    <ContextMenuItem
                                        key={playlist.id}
                                        onClick={() => actions.onAdd(playlist.id, tracks.map((track) => track.id))}
                                    >
                                        {playlist.name}
                                    </ContextMenuItem>
                                ))}
                            </ContextMenuGroup>
                        </ContextMenuSubContent>
                    </ContextMenuSub>
                )}
                {actions.onRemove && (
                    <ContextMenuItem onClick={() => actions.onRemove?.(tracks.map((track) => track.id))}>
                        <X/>
                        Remove from playlist
                    </ContextMenuItem>
                )}
            </ContextMenuGroup>
            <ContextMenuSeparator/>
            <ContextMenuGroup>
                <ContextMenuItem onClick={() => actions.onArtist(getAlbumArtist(first))}>
                    <UserRound/>
                    Go to artist
                </ContextMenuItem>
                <ContextMenuItem onClick={() => actions.onAlbum(first)}>
                    <Disc3/>
                    Go to album
                </ContextMenuItem>
                <ContextMenuItem
                    onClick={() => void rpc("track.reveal", { id: first.id }).catch((error) => actions.onError(getErrorMessage(error)))}
                >
                    <FolderOpen/>
                    Show in folder
                </ContextMenuItem>
                <ContextMenuItem
                    onClick={() => void navigator.clipboard.writeText(tracks.map((track) => track.path).join("\n")).catch((error) => actions.onError(getErrorMessage(error)))}
                >
                    <Clipboard/>
                    Copy file path
                    {tracks.length > 1 ? "s" : ""}
                </ContextMenuItem>
            </ContextMenuGroup>
        </>
    );
}


interface TrackContextMenuProps {
    tracks: Track[];
    playlists: Playlist[];
    actions: TrackActions;
    children: ReactElement;
}


export function TrackContextMenu({ tracks, playlists, actions, children }: TrackContextMenuProps) {
    return (
        <ContextMenu>
            <ContextMenuTrigger render={children}/>
            <ContextMenuContent className="track-menu">
                <TrackContextMenuItems
                    tracks={tracks}
                    actions={actions}
                    playlists={playlists}
                />
            </ContextMenuContent>
        </ContextMenu>
    );
}


interface SharedTrackContextMenuProps {
    onClose: () => void;
    playlists: Playlist[];
    actions: TrackActions;
    state?: TrackContextMenuState;
}


export function SharedTrackContextMenu({ state, onClose, actions, playlists }: SharedTrackContextMenuProps) {
    return (
        <ContextMenu
            open={Boolean(state)}
            onOpenChange={(open) => {
                if (!open) onClose();
            }}
        >
            <ContextMenuContent
                anchor={state?.anchor}
                className="track-menu"
            >
                {state && state.tracks.length > 0 && (
                    <TrackContextMenuItems
                        actions={actions}
                        tracks={state.tracks}
                        playlists={playlists}
                    />
                )}
            </ContextMenuContent>
        </ContextMenu>
    );
}
