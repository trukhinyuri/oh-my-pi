import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import * as crypto from "node:crypto";
import type { PythonSolverVerificationRequest, PythonSolverVerificationResult } from "./epistemic-kernel";

const MAX_SOLVER_CACHE_ENTRIES = 2048;

const PERSISTENT_SOLVER_DAEMON_SCRIPT = `
import ast, json, math, os, sys
os.environ.setdefault("CUDA_HOME", "/opt/cuda")
os.environ.setdefault("CUDA_PATH", "/opt/cuda")
os.environ.setdefault("NUMBA_CUDA_LOW_OCCUPANCY_WARNINGS", "0")

import sympy as sp
import z3
import numpy as np

SAFE_FUNCS = {
    "sqrt": sp.sqrt,
    "sin": sp.sin,
    "cos": sp.cos,
    "tan": sp.tan,
    "log": sp.log,
    "ln": sp.ln,
    "log2": lambda x: sp.log(x, 2),
    "log10": lambda x: sp.log(x, 10),
    "exp": sp.exp,
    "Abs": sp.Abs,
    "abs": sp.Abs,
    "Rational": sp.Rational,
    "factorial": sp.factorial,
    "binomial": sp.binomial,
    "floor": sp.floor,
    "ceiling": sp.ceiling,
    "ceil": sp.ceiling,
    "Min": sp.Min,
    "Max": sp.Max,
    "min": sp.Min,
    "max": sp.Max,
}
SAFE_CONSTS = {
    "pi": sp.pi,
    "E": sp.E,
    "e": sp.E,
}
FORBIDDEN_NAMES = {
    "__import__", "eval", "exec", "open", "getattr", "setattr", "delattr",
    "globals", "locals", "vars", "compile", "input", "breakpoint", "__builtins__",
    "oo", "nan", "zoo",
}

def safe_sympy_parse(expr_str):
    if not isinstance(expr_str, str) or not expr_str.strip() or len(expr_str) > 4096:
        raise ValueError("Invalid symbolic expression string")
    tree = ast.parse(expr_str.strip(), mode="eval")
    node_count = sum(1 for _ in ast.walk(tree))
    if node_count > 512:
        raise ValueError(f"Expression AST too large ({node_count} nodes > 512)")
    def _eval_node(node, depth=0):
        if depth > 64:
            raise ValueError("Maximum expression nesting depth (64) exceeded")
        if isinstance(node, ast.Expression):
            return _eval_node(node.body, depth + 1)
        if isinstance(node, ast.Constant):
            if isinstance(node.value, bool) or not isinstance(node.value, (int, float)):
                raise ValueError(f"Disallowed constant literal: {node.value!r}")
            if isinstance(node.value, int):
                if abs(node.value) > 10**18:
                    raise ValueError("Integer literal exceeds safe magnitude bound (10^18)")
                return sp.Integer(node.value)
            if not math.isfinite(node.value) or abs(node.value) > 1e18:
                raise ValueError(f"Non-finite or out-of-range float literal: {node.value!r}")
            return sp.Rational(str(node.value))
        if isinstance(node, ast.Name):
            ident = node.id
            if ident.startswith("_") or ident in FORBIDDEN_NAMES:
                raise ValueError(f"Disallowed identifier: {ident}")
            if ident in SAFE_CONSTS:
                return SAFE_CONSTS[ident]
            if ident in SAFE_FUNCS:
                raise ValueError(f"Function identifier '{ident}' must be called")
            return sp.Symbol(ident, real=True)
        if isinstance(node, ast.UnaryOp):
            operand = _eval_node(node.operand, depth + 1)
            if isinstance(node.op, ast.UAdd):
                return +operand
            if isinstance(node.op, ast.USub):
                return -operand
            raise ValueError(f"Disallowed unary operator: {type(node.op).__name__}")
        if isinstance(node, ast.BinOp):
            left = _eval_node(node.left, depth + 1)
            right = _eval_node(node.right, depth + 1)
            if isinstance(node.op, ast.Add):
                return left + right
            if isinstance(node.op, ast.Sub):
                return left - right
            if isinstance(node.op, ast.Mult):
                return left * right
            if isinstance(node.op, ast.Div):
                if right == 0:
                    raise ValueError("Division by zero in symbolic expression")
                return left / right
            if isinstance(node.op, ast.FloorDiv):
                if right == 0:
                    raise ValueError("Floor division by zero in symbolic expression")
                return left // right
            if isinstance(node.op, ast.Mod):
                if right == 0:
                    raise ValueError("Modulo by zero in symbolic expression")
                return left % right
            if isinstance(node.op, ast.Pow):
                if getattr(right, "is_Number", False) and abs(float(right)) > 1024:
                    raise ValueError(f"Exponent {right} exceeds safe bound (1024)")
                if isinstance(node.left, ast.BinOp) and isinstance(node.left.op, ast.Pow):
                    raise ValueError("Nested power tower exceeds safe bound")
                if isinstance(node.right, ast.BinOp) and isinstance(node.right.op, ast.Pow):
                    raise ValueError("Nested power tower exceeds safe bound")
                return left ** right
            raise ValueError(f"Disallowed binary operator: {type(node.op).__name__}")
        if isinstance(node, ast.Call):
            if node.keywords:
                raise ValueError("Keyword arguments are not permitted")
            if not isinstance(node.func, ast.Name) or node.func.id not in SAFE_FUNCS:
                raise ValueError("Disallowed function call in symbolic expression")
            fn_name = node.func.id
            args = [_eval_node(arg, depth + 1) for arg in node.args]
            if fn_name == "factorial":
                if len(args) != 1 or not getattr(args[0], "is_Integer", False) or int(args[0]) < 0 or int(args[0]) > 500:
                    raise ValueError("factorial argument must be an integer in [0, 500]")
            if fn_name == "binomial":
                if len(args) != 2 or any(getattr(a, "is_Number", False) and abs(float(a)) > 1000 for a in args):
                    raise ValueError("binomial arguments exceed safe bound (1000)")
            return SAFE_FUNCS[fn_name](*args)
        raise ValueError(f"Disallowed AST node: {type(node).__name__}")
    return _eval_node(tree)
_CUDA_KERNEL = None
_CUDA_CHECKED = False

def get_cuda_kernel():
    global _CUDA_KERNEL, _CUDA_CHECKED
    if _CUDA_CHECKED:
        return _CUDA_KERNEL
    _CUDA_CHECKED = True
    try:
        from numba import cuda
        if cuda.is_available():
            @cuda.jit
            def _relax_max_plus_kernel(u_arr, v_arr, w_arr, ef_in, ef_out, changed_flag):
                idx = cuda.grid(1)
                if idx < u_arr.shape[0]:
                    u = u_arr[idx]
                    v = v_arr[idx]
                    cand = ef_in[u] + w_arr[v]
                    if cand > ef_out[v] + 1e-12:
                        cuda.atomic.max(ef_out, v, cand)
                        changed_flag[0] = 1
            _CUDA_KERNEL = (cuda, _relax_max_plus_kernel)
    except Exception:
        _CUDA_KERNEL = None
    return _CUDA_KERNEL
def handle_request(req):
    op = req.get("op")
    try:
        if op == "sympy_equiv":
            lhs = safe_sympy_parse(req["lhs"])
            rhs = safe_sympy_parse(req["rhs"])
            diff = sp.simplify(lhs - rhs)
            ok = (diff == 0)
            return {"verified": bool(ok), "op": op, "detail": f"simplify(lhs - rhs) = {diff}"}
        elif op == "z3_prove":
            smt2_text = (req.get("smt2") or req.get("z3Script") or "").strip()
            if not smt2_text.startswith("(") or "__import__" in smt2_text or "exec(" in smt2_text or "eval(" in smt2_text:
                raise ValueError("z3_prove requires pure SMT-LIB2 input starting with '('; arbitrary Python code is forbidden")
            assertions = list(z3.parse_smt2_string(smt2_text))
            if len(assertions) == 0:
                raise ValueError("SMT-LIB2 input produced zero assertions")
            if len(assertions) == 1 and z3.is_false(assertions[0]):
                return {"verified": False, "op": op, "detail": "Vacuous SMT-LIB2 proof: single literal false assertion"}
            if len(assertions) >= 2:
                s_prem = z3.Solver()
                s_prem.set("timeout", 5000)
                s_prem.add(assertions[:-1])
                if s_prem.check() == z3.unsat:
                    return {"verified": False, "op": op, "detail": "Vacuous UNSAT: premises assertions[:-1] are mutually contradictory"}
            s = z3.Solver()
            s.set("timeout", 5000)
            s.add(assertions)
            chk = s.check()
            ok = (chk == z3.unsat)
            return {"verified": bool(ok), "op": op, "detail": f"z3.check() = {chk}"}
        elif op == "mpmath_eval":
            expr = safe_sympy_parse(req["expression"])
            if expr.free_symbols:
                raise ValueError(f"mpmath_eval requires closed numeric expression, found symbols: {expr.free_symbols}")
            val = float(sp.N(expr, 50))
            exp_val = float(req["expectedValue"])
            tol = float(req.get("tolerance", 1e-6))
            if not (math.isfinite(val) and math.isfinite(exp_val) and math.isfinite(tol)) or tol < 0 or tol > 1.0:
                raise ValueError(f"Invalid non-finite value or excessive tolerance ({tol} not in [0, 1.0])")
            delta = abs(val - exp_val)
            ok = (delta <= tol)
            return {"verified": bool(ok), "op": op, "computedValue": val, "detail": f"val={val}, delta={delta}, tol={tol}"}
        elif op == "hpc_critical_path":
            dag = req.get("dag") or {}
            n_nodes = int(dag.get("nNodes", 0))
            edges_u = np.asarray(dag.get("edgesU", []), dtype=np.int32)
            edges_v = np.asarray(dag.get("edgesV", []), dtype=np.int32)
            weights = np.asarray(dag.get("weights", []), dtype=np.float64)
            if n_nodes <= 0 or weights.shape[0] != n_nodes or edges_u.shape[0] != edges_v.shape[0]:
                raise ValueError("Invalid DAG dimensions for hpc_critical_path")
            m_edges = edges_u.shape[0]
            if m_edges > 0 and (np.any(edges_u < 0) or np.any(edges_u >= n_nodes) or np.any(edges_v < 0) or np.any(edges_v >= n_nodes)):
                raise ValueError("DAG edge vertex index out of bounds")
            ef = weights.copy()
            backend = "numpy_vectorized"
            # Measured on GB10 Blackwell vs ARMv9 Cortex-X925 (GpuEffectiveness N=30 benchmark):
            # Cold Numba JIT is 248.67ms; warm CPU numpy_vectorized is 0.112ms (V=16,E=64), 0.270ms (V=64,E=512),
            # and 3.243ms (V=1024,E=8192) vs GPU 1.412ms, 3.530ms, and 9.328ms due to per-iteration D2H sync.
            # Only dispatch CUDA kernel when m_edges >= 100_000.
            if m_edges >= 100000:
                cuda_pair = get_cuda_kernel()
                if cuda_pair is not None:
                    try:
                        cuda_mod, kernel = cuda_pair
                        d_u = cuda_mod.to_device(edges_u)
                        d_v = cuda_mod.to_device(edges_v)
                        d_w = cuda_mod.to_device(weights)
                        d_ef_in = cuda_mod.to_device(ef)
                        d_ef_out = cuda_mod.to_device(ef)
                        threads = 128
                        blocks = (m_edges + threads - 1) // threads
                        for _ in range(n_nodes):
                            d_changed = cuda_mod.to_device(np.zeros(1, dtype=np.int32))
                            kernel[blocks, threads](d_u, d_v, d_w, d_ef_in, d_ef_out, d_changed)
                            if d_changed.copy_to_host()[0] == 0:
                                break
                            d_ef_in.copy_to_device(d_ef_out)
                        ef = d_ef_out.copy_to_host()
                        backend = "numba_cuda_gb10"
                    except Exception:
                        backend = "numpy_vectorized"
            if backend == "numpy_vectorized" and m_edges > 0:
                converged = False
                for _ in range(n_nodes):
                    ef_next = ef.copy()
                    np.maximum.at(ef_next, edges_v, ef[edges_u] + weights[edges_v])
                    if np.allclose(ef_next, ef, atol=1e-12):
                        converged = True
                        break
                    ef = ef_next
                if not converged:
                    raise ValueError("Cycle detected in DAG for hpc_critical_path")
            cp_len = float(np.max(ef)) if n_nodes > 0 else 0.0
            ef_list = [round(float(x), 6) for x in ef.tolist()]
            return {
                "verified": True,
                "op": op,
                "detail": f"Max-Plus critical path = {cp_len:.4f} via {backend}",
                "computedValue": round(cp_len, 6),
                "criticalPathLength": round(cp_len, 6),
                "earliestFinish": ef_list,
                "hpcBackend": backend,
            }
        else:
            return {"verified": False, "op": str(op), "detail": "Unknown op"}
    except Exception as e:
        return {"verified": False, "op": str(op), "detail": f"Solver error: {e}"}
for raw_line in sys.stdin:
    line = raw_line.strip()
    if not line:
        continue
    try:
        msg = json.loads(line)
        req_id = msg.get("id")
        res = handle_request(msg.get("req") or {})
        sys.stdout.write(json.dumps({"id": req_id, "res": res}) + "\\n")
        sys.stdout.flush()
    except Exception as err:
        sys.stdout.write(json.dumps({"id": None, "error": str(err)}) + "\\n")
        sys.stdout.flush()
`;

const solverResultCache = new Map<string, PythonSolverVerificationResult>();
let cacheHitsCount = 0;
let asyncCallsCount = 0;

function canonicalizeForCacheKey(value: unknown): unknown {
	if (typeof value === "number") {
		if (Number.isNaN(value)) return "__NaN__";
		if (value === Number.POSITIVE_INFINITY) return "__PosInf__";
		if (value === Number.NEGATIVE_INFINITY) return "__NegInf__";
		if (Object.is(value, -0)) return 0;
		return value;
	}
	if (Array.isArray(value)) {
		return value.map(canonicalizeForCacheKey);
	}
	if (value !== null && typeof value === "object") {
		const record = value as Record<string, unknown>;
		const sortedKeys = Object.keys(record).sort();
		const out: Record<string, unknown> = {};
		for (const k of sortedKeys) {
			if (record[k] !== undefined) {
				out[k] = canonicalizeForCacheKey(record[k]);
			}
		}
		return out;
	}
	return value;
}

export function computeSolverCacheKey(request: PythonSolverVerificationRequest): string {
	return crypto
		.createHash("sha256")
		.update(JSON.stringify(canonicalizeForCacheKey(request)), "utf8")
		.digest("hex");
}

export function getCachedPythonSolverResult(
	request: PythonSolverVerificationRequest,
): PythonSolverVerificationResult | undefined {
	const key = computeSolverCacheKey(request);
	const cached = solverResultCache.get(key);
	if (cached !== undefined) {
		cacheHitsCount++;
		// Refresh LRU order
		solverResultCache.delete(key);
		solverResultCache.set(key, cached);
	}
	return cached;
}

export function setCachedPythonSolverResult(
	request: PythonSolverVerificationRequest,
	result: PythonSolverVerificationResult,
): void {
	const key = computeSolverCacheKey(request);
	if (solverResultCache.size >= MAX_SOLVER_CACHE_ENTRIES && !solverResultCache.has(key)) {
		const oldest = solverResultCache.keys().next().value;
		if (oldest !== undefined) {
			solverResultCache.delete(oldest);
		}
	}
	solverResultCache.set(key, result);
}

export function clearPythonSolverCache(): void {
	solverResultCache.clear();
	cacheHitsCount = 0;
}

class PersistentHpcSolverBridge {
	#proc: ChildProcessWithoutNullStreams | undefined;
	#nextId = 1;
	#buffer = "";
	#pending = new Map<
		number,
		{
			resolve: (res: PythonSolverVerificationResult) => void;
			op: PythonSolverVerificationRequest["op"];
			timer: NodeJS.Timeout;
		}
	>();

	isAlive(): boolean {
		return this.#proc !== undefined && this.#proc.exitCode === null && !this.#proc.killed;
	}

	/**
	 * Keeps the event loop alive only while requests are pending: an idle worker (process and its
	 * stdio pipes) must not stop the host process from exiting.
	 */
	#holdEventLoop(proc: ChildProcessWithoutNullStreams, hold: boolean): void {
		for (const handle of [proc, proc.stdin, proc.stdout, proc.stderr] as Array<{ ref?(): void; unref?(): void }>) {
			if (hold) handle.ref?.();
			else handle.unref?.();
		}
	}

	#settle(id: number): void {
		this.#pending.delete(id);
		if (this.#pending.size === 0 && this.#proc) this.#holdEventLoop(this.#proc, false);
	}

	#ensureWorker(): ChildProcessWithoutNullStreams {
		if (this.isAlive()) {
			return this.#proc!;
		}
		const proc = spawn("python3", ["-u", "-c", PERSISTENT_SOLVER_DAEMON_SCRIPT], {
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.#holdEventLoop(proc, false);
		proc.stdout.setEncoding("utf8");
		proc.stdout.on("data", (chunk: string) => {
			this.#buffer += chunk;
			let newlineIdx = this.#buffer.indexOf("\n");
			while (newlineIdx !== -1) {
				const line = this.#buffer.slice(0, newlineIdx).trim();
				this.#buffer = this.#buffer.slice(newlineIdx + 1);
				if (line) {
					try {
						const parsed = JSON.parse(line) as {
							id?: number;
							res?: PythonSolverVerificationResult;
							error?: string;
						};
						if (typeof parsed.id === "number") {
							const entry = this.#pending.get(parsed.id);
							if (entry) {
								clearTimeout(entry.timer);
								this.#settle(parsed.id);
								if (parsed.res) {
									entry.resolve({
										verified: Boolean(parsed.res.verified),
										op: parsed.res.op ?? entry.op,
										detail: String(parsed.res.detail ?? ""),
										...(typeof parsed.res.computedValue === "number"
											? { computedValue: parsed.res.computedValue }
											: {}),
										...(typeof parsed.res.criticalPathLength === "number"
											? { criticalPathLength: parsed.res.criticalPathLength }
											: {}),
										...(Array.isArray(parsed.res.earliestFinish)
											? { earliestFinish: parsed.res.earliestFinish }
											: {}),
										...(typeof parsed.res.hpcBackend === "string"
											? { hpcBackend: parsed.res.hpcBackend }
											: {}),
									});
								} else {
									entry.resolve({
										verified: false,
										op: entry.op,
										detail: parsed.error ?? "Empty response from persistent solver daemon",
									});
								}
							}
						}
					} catch {
						// Ignore malformed line
					}
				}
				newlineIdx = this.#buffer.indexOf("\n");
			}
		});
		const onExit = () => {
			for (const [, entry] of this.#pending) {
				clearTimeout(entry.timer);
				entry.resolve({
					verified: false,
					op: entry.op,
					detail: "Persistent Python solver worker exited before responding",
				});
			}
			this.#pending.clear();
			if (this.#proc === proc) {
				this.#proc = undefined;
			}
		};
		proc.once("exit", onExit);
		proc.once("error", onExit);
		this.#proc = proc;
		return proc;
	}

	async verifyAsync(
		request: PythonSolverVerificationRequest,
		timeoutMs = 15_000,
	): Promise<PythonSolverVerificationResult> {
		const cached = getCachedPythonSolverResult(request);
		if (cached !== undefined) {
			return cached;
		}
		asyncCallsCount++;
		const proc = this.#ensureWorker();
		const id = this.#nextId++;
		const { promise, resolve } = Promise.withResolvers<PythonSolverVerificationResult>();
		const timer = setTimeout(() => {
			this.#settle(id);
			resolve({
				verified: false,
				op: request.op,
				detail: `Persistent Python solver timed out after ${timeoutMs}ms`,
			});
		}, timeoutMs);
		timer.unref?.();
		this.#pending.set(id, {
			op: request.op,
			timer,
			resolve: res => {
				setCachedPythonSolverResult(request, res);
				resolve(res);
			},
		});
		this.#holdEventLoop(proc, true);
		try {
			proc.stdin.write(`${JSON.stringify({ id, req: request })}\n`);
		} catch (err) {
			clearTimeout(timer);
			this.#settle(id);
			resolve({
				verified: false,
				op: request.op,
				detail: `Failed to write to persistent solver worker: ${err instanceof Error ? err.message : String(err)}`,
			});
		}
		return promise;
	}

	shutdown(): void {
		if (this.#proc) {
			try {
				this.#proc.kill();
			} catch {
				// Ignore
			}
			this.#proc = undefined;
		}
		for (const [, entry] of this.#pending) {
			clearTimeout(entry.timer);
		}
		this.#pending.clear();
	}
}

let globalBridge: PersistentHpcSolverBridge | undefined;

export function verifyWithPythonSolverAsync(
	request: PythonSolverVerificationRequest,
	timeoutMs = 15_000,
): Promise<PythonSolverVerificationResult> {
	globalBridge ??= new PersistentHpcSolverBridge();
	return globalBridge.verifyAsync(request, timeoutMs);
}

export function getHpcSolverBridgeStats(): {
	cacheSize: number;
	cacheHits: number;
	asyncCalls: number;
	workerAlive: boolean;
} {
	return {
		cacheSize: solverResultCache.size,
		cacheHits: cacheHitsCount,
		asyncCalls: asyncCallsCount,
		workerAlive: globalBridge?.isAlive() ?? false,
	};
}

export function shutdownHpcSolverBridge(): void {
	globalBridge?.shutdown();
	globalBridge = undefined;
}
