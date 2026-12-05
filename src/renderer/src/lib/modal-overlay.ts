const listeners = new Set<() => void>();
let openOverlays = 0;


function notify() {
    for (const listener of listeners) listener();
}


export function hasOpenDialogOverlay() {
    return openOverlays > 0;
}


export function subscribeDialogOverlay(listener: () => void) {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}


export function registerDialogOverlay() {
    openOverlays++;
    if (openOverlays === 1) notify();

    return () => {
        openOverlays = Math.max(0, openOverlays - 1);
        if (openOverlays === 0) notify();
    };
}
