export function validRoomId(id: string): boolean {
	return id.length > 0 && id.length <= 180 && id !== "." && id !== ".." && !/[/\\\p{Cc}]/u.test(id);
}
