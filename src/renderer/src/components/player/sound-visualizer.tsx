import type {RefObject} from "react";
import {useEffect, useRef} from "react";
import type {VisualizerLayout} from "@/lib/visualizer";
import type {VisualizerStyle} from "@/types/appearance";
import {createVisualizerLayout, drawVisualizer} from "@/lib/visualizer";
import {hasOpenDialogOverlay, subscribeDialogOverlay} from "@/lib/modal-overlay";


interface SoundVisualizerProps {
    playing: boolean;
    style: VisualizerStyle;
    analyser: RefObject<AnalyserNode | null>;
}


export function SoundVisualizer({ analyser, style, playing }: SoundVisualizerProps) {
    const canvas = useRef<HTMLCanvasElement>(null);

    useEffect(() => {
        const element = canvas.current;
        const context = element?.getContext("2d");
        if (!element || !context || style === "off") return;

        const isWaveform = style === "waveform";
        const samples = new Uint8Array(isWaveform ? 1024 : 512);
        const colors = getComputedStyle(element);
        const primary = colors.getPropertyValue("--primary").trim();
        const accent = colors.getPropertyValue("--info").trim();
        const motion = matchMedia("(prefers-reduced-motion: reduce)");
        let frame = 0;
        let lastDraw = -Infinity;
        let layout: VisualizerLayout | undefined;

        function shouldAnimate() {
            return playing && !document.hidden && !motion.matches && !hasOpenDialogOverlay();
        }

        function draw(time: number) {
            if (layout && time - lastDraw >= 1000 / 30) {
                samples.fill(isWaveform ? 128 : 0);

                if (playing && !motion.matches && !hasOpenDialogOverlay()) {
                    if (isWaveform) analyser.current?.getByteTimeDomainData(samples);
                    else analyser.current?.getByteFrequencyData(samples);
                }

                drawVisualizer(context!, style, samples, layout);
                lastDraw = time;
            }

            if (shouldAnimate()) frame = requestAnimationFrame(draw);
        }

        function restart() {
            cancelAnimationFrame(frame);
            frame = 0;
            lastDraw = -Infinity;
            if (!document.hidden && !hasOpenDialogOverlay()) draw(performance.now());
        }

        const observer = new ResizeObserver(() => {
            const bounds = element.getBoundingClientRect();
            const scale = Math.min(devicePixelRatio || 1, 2);
            const width = bounds.width;
            const height = bounds.height;
            element.width = Math.round(width * scale);
            element.height = Math.round(height * scale);
            context.setTransform(scale, 0, 0, scale, 0, 0);
            layout = createVisualizerLayout(context, style, samples.length, width, height, primary, accent);
            restart();
        });

        observer.observe(element);
        document.addEventListener("visibilitychange", restart);
        motion.addEventListener("change", restart);
        const unsubscribeModal = subscribeDialogOverlay(restart);

        return () => {
            cancelAnimationFrame(frame);
            observer.disconnect();
            document.removeEventListener("visibilitychange", restart);
            motion.removeEventListener("change", restart);
            unsubscribeModal();
        };
    }, [analyser, style, playing]);

    if (style === "off") return null;

    return (
        <canvas
            role="img"
            ref={canvas}
            data-style={style}
            className="sound-visualizer h-28 w-full"
            aria-label={"Sound visualizer: " + style}
        />
    );
}
