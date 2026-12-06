import { requestUrl, type RequestUrlParam, type RequestUrlResponse } from "obsidian";
import { AccessError, accessFetch, assertCurrentAccessResponse } from "../auth/accessHttp";

declare const __YAOS_QA_HARNESS_ENABLED__: boolean;

/** External requests such as release assets. Protected operations use scopedHttp. */
export async function obsidianRequest(
	request: RequestUrlParam,
): Promise<RequestUrlResponse> {
	return await requestUrl({
		...request,
		throw: false,
	});
}

/** Abort the actual authenticated request, including a pending response body. */
export async function scopedHttp<T>(
	host: string,
	path: string,
	token: string,
	init: RequestInit,
	read: (response: Response) => Promise<T> | T,
	timeoutMs = 30_000,
): Promise<T> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const request = {
			...init,
			signal: init.signal ? AbortSignal.any([controller.signal, init.signal]) : controller.signal,
		};
		const requestResource = () => accessFetch(host, path, token, request);
		const response = typeof __YAOS_QA_HARNESS_ENABLED__ !== "undefined" && __YAOS_QA_HARNESS_ENABLED__
			? await requestLocalQa(host, path, token, request, requestResource)
			: await requestResource();
		try {
			const data = await read(response);
			assertCurrentAccessResponse(response);
			return data;
		} catch (error) {
			assertCurrentAccessResponse(response);
			throw error;
		}
	} catch (error) {
		if (controller.signal.aborted) throw new AccessError("network");
		if (error instanceof SyntaxError) throw new AccessError("invalid_response");
		throw error;
	} finally {
		clearTimeout(timer);
	}
}

async function requestLocalQa(host: string, path: string, token: string, init: RequestInit, fallback: () => Promise<Response>): Promise<Response> {
	const origin = new URL(host);
	if ((origin.protocol !== "http:" && origin.protocol !== "https:") ||
		!["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)) return await fallback();
	const url = new URL(path, origin);
	if (origin.username || origin.password || url.origin !== origin.origin) throw new AccessError("invalid_profile");
	const headers = new Headers(init.headers);
	headers.set("Authorization", `Bearer ${token}`);
	return await fetch(url, { ...init, headers, credentials: "omit", redirect: "error", cache: "no-store" });
}
