import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { MAX_AWARENESS_BYTES } from "./shared/accessExchange";

export const PRESENCE_LEASE_MS = 60_000;

interface Lease {
	owner: string;
	clock: number;
	state: string;
	expiresAt: number;
}

export class AccessPresence {
	private readonly leases = new Map<number, Lease>();
	revision = 0;

	nextExpiry(): number {
		let next = Infinity;
		for (const lease of this.leases.values()) {
			if (lease.state !== "null") next = Math.min(next, lease.expiresAt);
		}
		return next;
	}

	expire(now: number): void {
		for (const [id, lease] of this.leases) {
			if (lease.expiresAt > now) continue;
			if (lease.state === "null") {
				this.leases.delete(id);
			} else {
				this.leases.set(id, { ...lease, state: "null", expiresAt: now + PRESENCE_LEASE_MS });
				this.revision++;
			}
		}
	}

	/** Each device may announce its own Yjs awareness ID and refresh that lease. */
	report(owner: string, update: Uint8Array, now: number): boolean {
		try {
			const decoder = decoding.createDecoder(update);
			const count = decoding.readVarUint(decoder);
			if (count !== 1) return false;
			const id = decoding.readVarUint(decoder);
			const clock = decoding.readVarUint(decoder);
			const state = decoding.readVarString(decoder);
			const parsed: unknown = JSON.parse(state);
			if (!Number.isSafeInteger(id) || !Number.isSafeInteger(clock) ||
				decoding.hasContent(decoder) ||
				(parsed !== null && (typeof parsed !== "object" || Array.isArray(parsed)))) return false;
			const normalizedState = parsed === null ? "null" : state;
			const prior = this.leases.get(id);
			if (prior && prior.owner !== owner) return false;
			if (prior && (prior.clock > clock ||
				(prior.clock === clock && normalizedState !== "null" && normalizedState !== prior.state))) return true;
			const lease = { owner, clock, state: normalizedState, expiresAt: now + PRESENCE_LEASE_MS };
			this.leases.set(id, lease);
			if ((this.encode()?.length ?? 0) > MAX_AWARENESS_BYTES) {
				if (prior) this.leases.set(id, prior);
				else this.leases.delete(id);
				return false;
			}
			if (!prior || prior.clock !== clock || prior.state !== lease.state) this.revision++;
			return true;
		} catch {
			return false;
		}
	}

	encode(excludeOwner?: string): Uint8Array | undefined {
		const entries = Array.from(this.leases).filter(([, lease]) => lease.owner !== excludeOwner);
		if (!entries.length) return undefined;
		const encoder = encoding.createEncoder();
		encoding.writeVarUint(encoder, entries.length);
		for (const [id, lease] of entries) {
			encoding.writeVarUint(encoder, id);
			encoding.writeVarUint(encoder, lease.clock);
			encoding.writeVarString(encoder, lease.state);
		}
		return encoding.toUint8Array(encoder);
	}
}
