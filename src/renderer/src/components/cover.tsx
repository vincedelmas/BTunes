import {cn} from "@/lib/utils";
import {Disc3} from "lucide-react";
import type {Track} from "../../../shared/types/library";


interface CoverProps {
    track?: Track;
    large?: boolean;
    source?: string;
    size?: 96 | 384;
}


export function Cover({ track, large = false, source, size }: CoverProps) {
    const width = size ?? (large ? 384 : 96);
    const imageSource = source ?? (track?.cover ? `btunes://cover/${track.cover}?w=${width}` : undefined);

    return (
        <div
            className={cn("cover size-[42px] rounded-md bg-secondary flex items-center justify-center shrink-0 overflow-hidden text-muted-foreground", large && "cover-large w-full h-auto aspect-square bg-linear-to-br from-secondary to-card")}
        >
            {imageSource ? (
                <img
                    loading="lazy"
                    decoding="async"
                    src={imageSource}
                    className="size-full object-cover"
                    alt={(track?.album ?? "Selected") + " album artwork"}
                />
            ) : (
                <Disc3
                    aria-hidden="true"
                    className={cn(large && "size-[44%] stroke-[0.8]")}
                />
            )}
        </div>
    );
}
