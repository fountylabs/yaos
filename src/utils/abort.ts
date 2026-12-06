/** Join two request lifetimes, including on WebViews without AbortSignal.any. */
export function joinAbortSignals(first: AbortSignal, second?: AbortSignal | null): {
	signal: AbortSignal;
	release: () => void;
} {
	if (!second || first === second) return { signal: first, release: () => {} };
	if (typeof AbortSignal.any === "function") {
		return { signal: AbortSignal.any([first, second]), release: () => {} };
	}
	const signals = [first, second];
	const controller = new AbortController();
	const release = () => {
		for (const signal of signals) signal.removeEventListener("abort", abort);
	};
	const abort = () => {
		controller.abort(signals.find((signal) => signal.aborted)?.reason);
		release();
	};
	if (signals.some((signal) => signal.aborted)) abort();
	else for (const signal of signals) signal.addEventListener("abort", abort, { once: true });
	return { signal: controller.signal, release };
}
