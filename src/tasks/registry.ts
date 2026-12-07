/** Something the registry can stop; injected so the registry stays testable. */
export interface RunHandle {
	kill(): void;
}

export interface BackgroundRun {
	id: string;
	prompt: string;
	model?: string | undefined;
	conversationId?: string | undefined;
	startedMs: number;
	settled: boolean;
	handle: RunHandle;
}

export type BeginResult =
	| { ok: true; run: BackgroundRun }
	| { ok: false; reason: "concurrency" | "disposed" };

export const MAX_CONCURRENT = 4;

function mintId(sequence: number): string {
	const random = Math.floor(Math.random() * 0xffff_ffff)
		.toString(16)
		.padStart(8, "0");
	return `bg_${random}${sequence.toString(16).padStart(2, "0")}`;
}

/**
 * Tracks background delegations for one extension instance.
 *
 * A run settles exactly once: a stop or a shutdown that wins the race makes the
 * later completion a no-op, so a killed run can never wake the agent twice.
 */
export class BackgroundRegistry {
	private readonly runs = new Map<string, BackgroundRun>();
	private sequence = 0;
	private disposed = false;

	begin(input: {
		prompt: string;
		model?: string | undefined;
		conversationId?: string | undefined;
		handle: RunHandle;
	}): BeginResult {
		if (this.disposed) return { ok: false, reason: "disposed" };
		if (this.activeCount() >= MAX_CONCURRENT) return { ok: false, reason: "concurrency" };
		this.sequence += 1;
		const run: BackgroundRun = {
			id: mintId(this.sequence),
			prompt: input.prompt,
			model: input.model,
			conversationId: input.conversationId,
			startedMs: Date.now(),
			settled: false,
			handle: input.handle,
		};
		this.runs.set(run.id, run);
		return { ok: true, run };
	}

	/** Marks a run settled. Returns false when it was already settled or disposed. */
	settle(id: string): boolean {
		const run = this.runs.get(id);
		if (!run || run.settled) return false;
		run.settled = true;
		return true;
	}

	get(id: string): BackgroundRun | undefined {
		return this.runs.get(id);
	}

	list(): BackgroundRun[] {
		return [...this.runs.values()].sort((left, right) => right.startedMs - left.startedMs);
	}

	activeCount(): number {
		let count = 0;
		for (const run of this.runs.values()) if (!run.settled) count += 1;
		return count;
	}

	/** Stops a run and settles it. Returns false when it was not running. */
	stop(id: string): boolean {
		const run = this.runs.get(id);
		if (!run || run.settled) return false;
		run.settled = true;
		try {
			run.handle.kill();
		} catch {
			// A process that already exited is not an error here.
		}
		return true;
	}

	/** Stops everything and blocks later settles. Returns how many were running. */
	disposeAll(): number {
		let stopped = 0;
		for (const run of this.runs.values()) {
			if (run.settled) continue;
			run.settled = true;
			try {
				run.handle.kill();
			} catch {
				// ignore
			}
			stopped += 1;
		}
		this.disposed = true;
		this.runs.clear();
		return stopped;
	}

	/** Clears disposed state after a reload so a fresh instance can accept runs. */
	reset(): void {
		this.disposed = false;
		this.runs.clear();
		this.sequence = 0;
	}

	get isDisposed(): boolean {
		return this.disposed;
	}
}

/** One registry per loaded extension instance. */
export const backgroundRuns = new BackgroundRegistry();
