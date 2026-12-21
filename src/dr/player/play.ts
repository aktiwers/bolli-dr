// Starts a video element. Newer engines hand back a promise, which fails when another load takes over before
// the picture runs (a zap, a start that Media Source then takes): that is no fault and is not left in the log
// as one. Any other failure (a start the engine does not allow) stays there.

export function play(video: HTMLVideoElement): void {
    var started = video.play() as Promise<void> | undefined;
    if (started && started.then) {
        started.then(null, function (e: { name?: string }) {
            if (!e || e.name !== 'AbortError') {
                throw e;
            }
        });
    }
}
