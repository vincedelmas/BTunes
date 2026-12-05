import {cn} from "@/lib/utils";
import {Settings} from "lucide-react";
import type {CSSProperties} from "react";
import {Button} from "@/components/ui/button";
import type {SidebarLayout} from "@/types/sidebar";
import type {TrackActions} from "@/types/track-actions";
import {Fragment, lazy, Suspense, useState} from "react";
import {smartMixes} from "../../../../shared/smart-mixes";
import {PlaylistItem} from "@/components/library/playlist-item";
import type {Snapshot, Track} from "../../../../shared/types/library";
import {SidebarNowPlaying} from "@/components/player/sidebar-now-playing";
import {navigationGroups, navigationItems} from "@/lib/sidebar-navigation";


const PlaylistBrowser = lazy(() => import("@/components/library/playlist-browser").then((module) => ({ default: module.PlaylistBrowser })));


interface SidebarProps {
    view: string;
    data: Snapshot;
    current?: Track;
    genres: string[];
    onReveal: () => void;
    layout: SidebarLayout;
    actions: TrackActions;
    onSettings: () => void;
    artworkExpanded: boolean;
    onArtworkToggle: () => void;
    onRefresh: () => Promise<void>;
    onError: (error: unknown) => void;
    onNavigate: (view: string) => void;
}


export function Sidebar({ data, view, layout, genres, current, artworkExpanded, onArtworkToggle, onReveal, onNavigate, onSettings, onRefresh, onError, actions }: SidebarProps) {
    const [playlistsOpen, setPlaylistsOpen] = useState(false);
    const pinnedPlaylists = layout.pinnedIds.length > 0 && (
        <div aria-label="Pinned playlists">
            {layout.pinnedIds.map((id) => {
                const playlist = data.playlists.find((entry) => "playlist:" + entry.id === id);
                const mix = smartMixes.find((entry) => entry.id === id);

                return (
                    <PlaylistItem
                        pinned
                        canPin
                        key={id}
                        active={view === id}
                        onNavigate={() => onNavigate(id)}
                        smart={Boolean(mix || playlist?.rule)}
                        onPin={() => layout.setPinned(id, false)}
                        name={playlist?.name ?? mix?.name ?? "Playlist"}
                    />
                );
            })}
        </div>
    );

    return (
        <aside
            className="sidebar flex min-h-0 flex-col rounded-xl bg-canvas px-3 pb-2 pt-4"
            style={{ "--sidebar-pin-space": layout.pinnedIds.length * 36 + "px" } as CSSProperties}
        >
            <div className="brand mx-2 mb-4 flex shrink-0 items-center gap-2.5">
                <img
                    alt=""
                    src="./icon.svg"
                    className="size-8"
                />
                <span className="text-xl font-semibold tracking-tight">
                    BTunes
                </span>
                <Button
                    size="icon-sm"
                    variant="ghost"
                    title="Settings"
                    className="ml-auto"
                    onClick={onSettings}
                    aria-label="Settings"
                    aria-current={view === "settings" ? "page" : undefined}
                >
                    <Settings className={cn(view === "settings" && "text-primary")}/>
                    <span className="sr-only">
                        Settings
                    </span>
                </Button>
            </div>
            {playlistsOpen ? (
                <Suspense fallback={<div className="min-h-0 flex-1"/>}>
                    <PlaylistBrowser
                        view={view}
                        layout={layout}
                        genres={genres}
                        onError={onError}
                        onRefresh={onRefresh}
                        onNavigate={onNavigate}
                        playlists={data.playlists}
                        onBack={() => setPlaylistsOpen(false)}
                    />
                </Suspense>
            ) : (
                <div className="min-h-0 flex-1 overflow-y-auto">
                    <nav
                        aria-label="Library navigation"
                        className="flex shrink-0 flex-col gap-1"
                    >
                        {navigationGroups.map((group) => (
                            <div
                                key={group.id}
                                data-navigation-group={group.id}
                                className={cn("flex flex-col gap-1", group.id !== "library" && "mt-3")}
                            >
                                {group.id !== "library" && (
                                    <p
                                        className="mb-1 px-3 text-[11px] font-medium uppercase tracking-widest text-muted-foreground"
                                    >
                                        {group.label}
                                    </p>
                                )}
                                {layout.navigationIds.map((id) => navigationItems.find((item) => item.id === id)!)
                                    .filter((item) => item.group === group.id)
                                    .map((item) => {
                                        const active = item.id === "playlists" ? view.startsWith("playlist:") : view === item.id;

                                        return (
                                            <Fragment key={item.id}>
                                                <Button
                                                    size="navigation"
                                                    data-navigation-id={item.id}
                                                    variant={active ? "secondary" : "ghost"}
                                                    aria-current={active ? "page" : undefined}
                                                    aria-label={item.id === "playlists" ? "Open playlists" : undefined}
                                                    onClick={() => item.id === "playlists" ? setPlaylistsOpen(true) : onNavigate(item.id)}
                                                    className="nav-item w-full justify-start [&[data-variant=ghost]]:text-muted-foreground [&[data-variant=ghost]:hover]:text-foreground aria-[current=page]:bg-selection aria-[current=page]:text-selection-foreground aria-[current=page]:shadow-[inset_2px_0_0_var(--primary)]"
                                                >
                                                    <item.icon
                                                        className={item.tone}
                                                        data-icon="inline-start"
                                                    />
                                                    {item.label}
                                                    {item.id === "playlists" && (
                                                        <span className="ml-auto text-xs text-muted-foreground">
                                                            {data.playlists.length}
                                                        </span>
                                                    )}
                                                </Button>
                                                {item.id === "playlists" && pinnedPlaylists}
                                            </Fragment>
                                        );
                                    })}
                            </div>
                        ))}
                    </nav>
                </div>
            )}
            <SidebarNowPlaying
                current={current}
                actions={actions}
                onReveal={onReveal}
                playlists={data.playlists}
                expanded={artworkExpanded}
                onToggle={onArtworkToggle}
            />
        </aside>
    );
}
