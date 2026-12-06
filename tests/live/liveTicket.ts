export async function fetchLiveTicket(host: string, token: string, roomId: string): Promise<string> {
	const response = await fetch(new URL(`/vault/${encodeURIComponent(roomId)}/auth/ticket`, host), {
		method: "POST",
		headers: { Authorization: `Bearer ${token}` },
	});
	if (!response.ok) throw new Error(`Could not mint a local integration ticket (${response.status})`);
	const body = await response.json() as { ticket?: unknown };
	if (typeof body.ticket !== "string") throw new Error("Local integration ticket missing");
	return body.ticket;
}
