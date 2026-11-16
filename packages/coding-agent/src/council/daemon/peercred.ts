/**
 * SO_PEERCRED for accepted unix-socket connections: the kernel-attested pid
 * and uid of the peer. Used to refuse foreign uids and to re-check polkit
 * authorization for the connecting GUI process (A12).
 */
import { dlopen, FFIType, ptr } from "bun:ffi";

export interface PeerCredentials {
	pid: number;
	uid: number;
	gid: number;
}

const SOL_SOCKET = 1;
const SO_PEERCRED = 17;

type Libc = {
	symbols: { getsockopt: (fd: number, level: number, name: number, value: unknown, len: unknown) => number };
};

let libc: Libc | null | undefined;

function loadLibc(): Libc | null {
	if (libc !== undefined) return libc;
	if (process.platform !== "linux") {
		libc = null;
		return libc;
	}
	libc = dlopen("libc.so.6", {
		getsockopt: {
			args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr],
			returns: FFIType.i32,
		},
	}) as unknown as Libc;
	return libc;
}

/** Returns null when the platform has no SO_PEERCRED or the call fails (callers treat that as unauthenticated). */
export function getPeerCredentials(fd: number): PeerCredentials | null {
	const lib = loadLibc();
	if (!lib || !Number.isInteger(fd) || fd < 0) return null;
	const cred = new Int32Array(3);
	const len = new Uint32Array([12]);
	const rc = lib.symbols.getsockopt(fd, SOL_SOCKET, SO_PEERCRED, ptr(cred), ptr(len));
	if (rc !== 0) return null;
	return { pid: cred[0], uid: cred[1], gid: cred[2] };
}
