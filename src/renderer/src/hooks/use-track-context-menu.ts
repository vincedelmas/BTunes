import type {MouseEvent} from "react";
import {useCallback, useState} from "react";
import type {Track} from "../../../shared/types/library";


export interface TrackContextMenuState {
    tracks: Track[];
    anchor: { getBoundingClientRect: () => DOMRect };
}


export function useTrackContextMenu() {
    const [state, setState] = useState<TrackContextMenuState>();

    const open = useCallback((ev: MouseEvent<HTMLElement>, tracks: Track[]) => {
        if (!tracks.length) return;

        ev.preventDefault();
        ev.stopPropagation();

        const hasPointer = ev.clientX !== 0 || ev.clientY !== 0;
        const bounds = hasPointer ? undefined : ev.currentTarget.getBoundingClientRect();
        const x = hasPointer ? ev.clientX : bounds!.left + 16;
        const y = hasPointer ? ev.clientY : bounds!.top + 16;

        setState({
            tracks,
            anchor: {
                getBoundingClientRect: () => DOMRect.fromRect({ x, y, width: 0, height: 0 }),
            },
        });
    }, []);

    const close = useCallback(() => {
        setState(undefined);
    }, []);

    return { state, open, close };
}
