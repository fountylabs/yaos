/** Sum the existing namespace, with bounded pagination and early rejection. */
export async function fitsR2Budget(
	bucket: R2Bucket,
	prefix: string,
	freeObjectsNeeded: number,
	freeBytesNeeded: number,
	budget: { objects: number; bytes: number },
): Promise<boolean> {
	let objects = freeObjectsNeeded;
	let bytes = freeBytesNeeded;
	let cursor: string | undefined;
	do {
		const page = await bucket.list({ prefix, cursor, limit: 1000 });
		objects += page.objects.length;
		for (const object of page.objects) bytes += object.size;
		if (objects > budget.objects || bytes > budget.bytes) return false;
		if (!page.truncated) return true;
		if (!page.cursor || page.cursor === cursor || page.objects.length === 0) return false;
		cursor = page.cursor;
	} while (cursor);
	return false;
}
