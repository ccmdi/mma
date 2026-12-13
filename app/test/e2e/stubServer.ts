import type http from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";

// The Fetch standard's bad ports (https://fetch.spec.whatwg.org/#port-blocking), which fetch refuses.
const BAD_PORTS = new Set([
	1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
	103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
	512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
	995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668,
	6669, 6679, 6697, 10080,
]);

/** Serve a stub on 127.0.0.1 at `port`, or at a port the OS picks for 0, never at one fetch refuses. */
export async function serveStub(
	server: http.Server,
	port: number,
	name: string,
	log: (line: string) => void,
): Promise<{ port: number; close: () => Promise<void> }> {
	if (BAD_PORTS.has(port)) throw new Error(`[${name}] fetch refuses port ${port}`);
	server.listen(port, "127.0.0.1");
	await once(server, "listening");
	const actual = (server.address() as AddressInfo).port;
	if (BAD_PORTS.has(actual)) {
		server.close();
		await once(server, "close");
		return serveStub(server, port, name, log);
	}
	log(`[${name}] listening on http://127.0.0.1:${actual}`);
	return {
		port: actual,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}
