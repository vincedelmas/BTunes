import type {VisualizerStyle} from "@/types/appearance";


export interface VisualizerLayout {
    bars: number;
    width: number;
    height: number;
    spacing: number;
    barWidth: number;
    binEnds: Int32Array;
    binStarts: Int32Array;
    gradient: CanvasGradient;
}


export function createVisualizerLayout(
    context: CanvasRenderingContext2D,
    style: VisualizerStyle,
    frequencyLength: number,
    width: number,
    height: number,
    primary: string,
    accent: string,
): VisualizerLayout {
    const gradient = context.createLinearGradient(0, 0, width, height);
    gradient.addColorStop(0, primary);
    gradient.addColorStop(1, accent);

    if (style !== "spectrum") {
        return {
            width,
            height,
            bars: 0,
            gradient,
            spacing: 0,
            barWidth: 0,
            binEnds: new Int32Array(0),
            binStarts: new Int32Array(0),
        };
    }

    const bars = Math.min(96, Math.max(32, Math.floor(width / 6)));
    const spacing = width / bars;
    const barWidth = Math.max(1, spacing - 2);
    const binStarts = new Int32Array(bars);
    const binEnds = new Int32Array(bars);

    for (let index = 0; index < bars; index++) {
        const start = Math.floor(frequencyLength ** (index / bars)) - 1;
        const end = Math.max(start + 1, Math.floor(frequencyLength ** ((index + 1) / bars)));
        binStarts[index] = start;
        binEnds[index] = Math.min(frequencyLength, end);
    }

    return { width, height, bars, spacing, barWidth, binStarts, binEnds, gradient };
}


export function drawVisualizer(
    context: CanvasRenderingContext2D,
    style: VisualizerStyle,
    samples: Uint8Array,
    layout: VisualizerLayout,
) {
    const { width, height } = layout;
    if (width <= 0 || height <= 0) return;

    context.clearRect(0, 0, width, height);
    context.fillStyle = layout.gradient;
    context.strokeStyle = layout.gradient;
    context.lineWidth = 1.5;
    context.lineCap = "round";

    if (style === "waveform") {
        context.beginPath();

        for (let index = 0; index < samples.length; index += 4) {
            const x = index / (samples.length - 1) * width;
            const y = height / 2 + (samples[index] - 128) / 128 * (height / 2 - 3);
            if (!index) context.moveTo(x, y);
            else context.lineTo(x, y);
        }

        context.stroke();
        return;
    }

    if (style === "orbit") {
        const segments = 64;
        const radius = height * 0.24;
        context.beginPath();

        for (let index = 0; index <= segments; index++) {
            const angle = index / segments * Math.PI * 2;
            const level = samples[Math.floor((index % segments) / segments * samples.length / 2)] / 255;
            const distance = radius + level * height * 0.2;
            const x = width / 2 + Math.cos(angle) * distance * 2.6;
            const y = height / 2 + Math.sin(angle) * distance;
            if (!index) context.moveTo(x, y);
            else context.lineTo(x, y);
        }

        context.closePath();
        context.stroke();
        return;
    }

    const { bars, spacing, barWidth, binStarts, binEnds } = layout;
    context.beginPath();

    for (let index = 0; index < bars; index++) {
        let peak = 0;
        const end = binEnds[index];

        for (let bin = binStarts[index]; bin < end; bin++) {
            if (samples[bin] > peak) peak = samples[bin];
        }

        const barHeight = Math.max(2, peak / 255 * (height - 4));
        context.roundRect(index * spacing, height - barHeight - 2, barWidth, barHeight, 1);
    }

    context.fill();
}
