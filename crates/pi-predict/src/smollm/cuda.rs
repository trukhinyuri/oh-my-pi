//! Dynamic `dlopen`-based CUDA + cuBLAS decoder for Linux (`aarch64` /
//! `x86_64`).
//!
//! Uploads dequantized FP32 projection matrices (`embed`, `qkv`, `out`, `gate`,
//! `up`, `down`) to GPU device memory and accelerates dense multi-token
//! prefill (`cublasSgemm_v2`) and the 49,152-row tied vocabulary projection
//! (`cublasSgemv_v2` / `cublasSgemm_v2`), while sharing the KV cache layout and
//! low-latency single-token P-core layer execution of [`CpuLlama`].
//!
//! # cuBLAS Math Mode and TF32 Precision Bounds
//! By default (`OMP_CUDA_MATH_MODE` unset), [`CudaLlama`] requests
//! `CUBLAS_TF32_TENSOR_OP_MATH` (`3`) via `cublasSetMathMode`, checks the
//! returned `cublasStatus_t`, and verifies the active mode via
//! `cublasGetMathMode` when available; if TF32 cannot be enabled, it falls back
//! to `CUBLAS_DEFAULT_MATH` (`0`) and records the diagnostic in
//! [`CudaLlama::math_mode_fallback`]. Setting `OMP_CUDA_MATH_MODE=default`
//! preserves IEEE 754 `f32` (`CUBLAS_DEFAULT_MATH`), while
//! `OMP_CUDA_MATH_MODE=tf32` requires `CUBLAS_TF32_TENSOR_OP_MATH` and fails
//! initialization if `cublasSetMathMode` fails or is unavailable. Per NVIDIA
//! cuBLAS documentation (<https://docs.nvidia.com/cuda/cublas>), TF32 rounds
//! `f32` GEMM inputs (`cublasSgemm_v2`, `n > 1`) to a 10-bit explicit mantissa
//! (unit roundoff $u_{\text{TF32}} = 2^{-11}$, 1 ULP $= 2^{-10}$) using
//! round-to-nearest-even before `f32` accumulation; neither dequantized `Q8_0`
//! weights (`f16` scale $\times$ `i8` quant, up to 18 significand bits) nor
//! `f32` activations are universally exact in TF32, and near-tie logits within
//! $2\epsilon_{\text{TF32}}$ can reorder.

use std::{
	ffi::{OsStr, c_char, c_int, c_void},
	io::{Read, Seek},
	ptr,
	sync::LazyLock,
};

use anyhow::{bail, ensure};
use rayon::prelude::*;

use super::{
	config::{Decoder, KvRow, LlamaWeights},
	cpu::{CpuLlama, Q8, dot_f32, rms_norm, rope},
};

const RTLD_NOW: c_int = 2;
const CUDA_MEMCPY_HOST_TO_DEVICE: c_int = 1;
const CUDA_MEMCPY_DEVICE_TO_HOST: c_int = 2;
const CUBLAS_OP_N: c_int = 0;
const CUBLAS_OP_T: c_int = 1;
const CUBLAS_STATUS_SUCCESS: c_int = 0;
const CUBLAS_DEFAULT_MATH: c_int = 0;
const CUBLAS_TF32_TENSOR_OP_MATH: c_int = 3;

unsafe extern "C" {
	fn dlopen(filename: *const c_char, flag: c_int) -> *mut c_void;
	fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
}

type CudaSetDeviceFn = unsafe extern "C" fn(c_int) -> c_int;
type CudaMallocFn = unsafe extern "C" fn(*mut *mut c_void, usize) -> c_int;
type CudaFreeFn = unsafe extern "C" fn(*mut c_void) -> c_int;
type CudaMemcpyFn = unsafe extern "C" fn(*mut c_void, *const c_void, usize, c_int) -> c_int;
type CublasCreateFn = unsafe extern "C" fn(*mut *mut c_void) -> c_int;
type CublasDestroyFn = unsafe extern "C" fn(*mut c_void) -> c_int;
type CublasSetMathModeFn = unsafe extern "C" fn(*mut c_void, c_int) -> c_int;
type CublasGetMathModeFn = unsafe extern "C" fn(*mut c_void, *mut c_int) -> c_int;
type CublasSgemmFn = unsafe extern "C" fn(
	*mut c_void,
	c_int,
	c_int,
	c_int,
	c_int,
	c_int,
	*const f32,
	*const f32,
	c_int,
	*const f32,
	c_int,
	*const f32,
	*mut f32,
	c_int,
) -> c_int;
type CublasSgemvFn = unsafe extern "C" fn(
	*mut c_void,
	c_int,
	c_int,
	c_int,
	*const f32,
	*const f32,
	c_int,
	*const f32,
	c_int,
	*const f32,
	*mut f32,
	c_int,
) -> c_int;

#[derive(Clone, Copy)]
struct CudaApi {
	cuda_set_device:      CudaSetDeviceFn,
	cuda_malloc:          CudaMallocFn,
	cuda_free:            CudaFreeFn,
	cuda_memcpy:          CudaMemcpyFn,
	cublas_create:        CublasCreateFn,
	cublas_destroy:       CublasDestroyFn,
	cublas_set_math_mode: Option<CublasSetMathModeFn>,
	cublas_get_math_mode: Option<CublasGetMathModeFn>,
	cublas_sgemm:         CublasSgemmFn,
	cublas_sgemv:         CublasSgemvFn,
}

fn open_any(candidates: &[&[u8]]) -> Option<*mut c_void> {
	for &name in candidates {
		// SAFETY: `name` is a NUL-terminated static byte slice.
		let handle = unsafe { dlopen(name.as_ptr().cast(), RTLD_NOW) };
		if !handle.is_null() {
			return Some(handle);
		}
	}
	None
}

unsafe fn load_sym<T: Copy>(handle: *mut c_void, symbol: &[u8]) -> Option<T> {
	// SAFETY: `handle` is a valid `dlopen` handle and `symbol` is
	// NUL-terminated.
	let raw = unsafe { dlsym(handle, symbol.as_ptr().cast()) };
	if raw.is_null() {
		return None;
	}
	// SAFETY: `T` is a `fn` pointer with the same pointer size as `*mut c_void`.
	Some(unsafe { core::mem::transmute_copy(&raw) })
}

static CUDA_API: LazyLock<Option<CudaApi>> = LazyLock::new(|| {
	let cudart = open_any(&[
		b"/opt/cuda/lib64/libcudart.so.13\0",
		b"libcudart.so.13\0",
		b"/opt/cuda/lib64/libcudart.so\0",
		b"libcudart.so\0",
	])?;
	let cublas = open_any(&[
		b"/opt/cuda/lib64/libcublas.so.13\0",
		b"libcublas.so.13\0",
		b"/opt/cuda/lib64/libcublas.so\0",
		b"libcublas.so\0",
	])?;
	// SAFETY: symbols match the C ABI signatures in `cuda_runtime_api.h` and
	// `cublas_api.h`.
	unsafe {
		Some(CudaApi {
			cuda_set_device:      load_sym(cudart, b"cudaSetDevice\0")?,
			cuda_malloc:          load_sym(cudart, b"cudaMalloc\0")?,
			cuda_free:            load_sym(cudart, b"cudaFree\0")?,
			cuda_memcpy:          load_sym(cudart, b"cudaMemcpy\0")?,
			cublas_create:        load_sym(cublas, b"cublasCreate_v2\0")?,
			cublas_destroy:       load_sym(cublas, b"cublasDestroy_v2\0")?,
			cublas_set_math_mode: load_sym(cublas, b"cublasSetMathMode\0"),
			cublas_get_math_mode: load_sym(cublas, b"cublasGetMathMode\0"),
			cublas_sgemm:         load_sym(cublas, b"cublasSgemm_v2\0")?,
			cublas_sgemv:         load_sym(cublas, b"cublasSgemv_v2\0")?,
		})
	}
});

fn cuda_api() -> Option<&'static CudaApi> {
	CUDA_API.as_ref()
}

struct DeviceBuffer {
	api: &'static CudaApi,
	ptr: *mut f32,
	len: usize,
}

// SAFETY: `DeviceBuffer` exclusively owns its CUDA device memory allocation.
unsafe impl Send for DeviceBuffer {}

impl DeviceBuffer {
	fn alloc(api: &'static CudaApi, len: usize) -> anyhow::Result<Self> {
		let bytes = len.checked_mul(core::mem::size_of::<f32>()).unwrap_or(0);
		if bytes == 0 {
			return Ok(Self { api, ptr: ptr::null_mut(), len: 0 });
		}
		let mut raw: *mut c_void = ptr::null_mut();
		// SAFETY: `raw` receives the allocated device pointer from `cudaMalloc`.
		let rc = unsafe { (api.cuda_malloc)(&raw mut raw, bytes) };
		ensure!(rc == 0, "cudaMalloc({bytes} B) failed with error {rc}");
		Ok(Self { api, ptr: raw.cast(), len })
	}

	fn ensure_len(&mut self, min_len: usize) -> anyhow::Result<()> {
		if self.len >= min_len {
			return Ok(());
		}
		*self = Self::alloc(self.api, min_len)?;
		Ok(())
	}

	fn copy_from_host(&mut self, src: &[f32]) -> anyhow::Result<()> {
		self.ensure_len(src.len())?;
		let bytes = core::mem::size_of_val(src);
		if bytes == 0 {
			return Ok(());
		}
		// SAFETY: `self.ptr` has at least `bytes` allocated on device and `src`
		// is valid host memory.
		let rc = unsafe {
			(self.api.cuda_memcpy)(
				self.ptr.cast(),
				src.as_ptr().cast(),
				bytes,
				CUDA_MEMCPY_HOST_TO_DEVICE,
			)
		};
		ensure!(rc == 0, "cudaMemcpy HtoD ({bytes} B) failed with error {rc}");
		Ok(())
	}

	fn copy_to_host(&self, dst: &mut [f32]) -> anyhow::Result<()> {
		ensure!(dst.len() <= self.len, "device buffer smaller than destination slice");
		let bytes = core::mem::size_of_val(dst);
		if bytes == 0 {
			return Ok(());
		}
		// SAFETY: `self.ptr` has at least `bytes` allocated on device and `dst`
		// is valid host memory.
		let rc = unsafe {
			(self.api.cuda_memcpy)(
				dst.as_mut_ptr().cast(),
				self.ptr.cast(),
				bytes,
				CUDA_MEMCPY_DEVICE_TO_HOST,
			)
		};
		ensure!(rc == 0, "cudaMemcpy DtoH ({bytes} B) failed with error {rc}");
		Ok(())
	}
}

impl Drop for DeviceBuffer {
	fn drop(&mut self) {
		if !self.ptr.is_null() {
			// SAFETY: `self.ptr` was allocated by `cudaMalloc` and is freed once
			// here.
			unsafe {
				let _ = (self.api.cuda_free)(self.ptr.cast());
			}
		}
	}
}

struct GpuMatrix {
	buf:  DeviceBuffer,
	rows: usize,
	cols: usize,
}

impl GpuMatrix {
	fn upload(api: &'static CudaApi, q8: &Q8) -> anyhow::Result<Self> {
		let (rows, cols) = (q8.rows, q8.cols);
		let mut host = vec![0f32; rows * cols];
		if rows >= 256 {
			host
				.par_chunks_mut(cols)
				.enumerate()
				.for_each(|(j, row)| q8.dequantize_row(j, row));
		} else {
			for (j, row) in host.chunks_mut(cols).enumerate() {
				q8.dequantize_row(j, row);
			}
		}
		let mut buf = DeviceBuffer::alloc(api, rows * cols)?;
		buf.copy_from_host(&host)?;
		Ok(Self { buf, rows, cols })
	}
}

struct GpuLayer {
	qkv:  GpuMatrix,
	out:  GpuMatrix,
	gate: GpuMatrix,
	up:   GpuMatrix,
	down: GpuMatrix,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum RequestedMathMode {
	AutoTf32,
	Default,
	Tf32,
}

fn parse_math_mode(raw: Option<&OsStr>) -> anyhow::Result<RequestedMathMode> {
	let Some(raw) = raw.filter(|v| !v.is_empty()) else {
		return Ok(RequestedMathMode::AutoTf32);
	};
	if raw.eq_ignore_ascii_case("default") || raw.eq_ignore_ascii_case("fp32") {
		return Ok(RequestedMathMode::Default);
	}
	if raw.eq_ignore_ascii_case("tf32") {
		return Ok(RequestedMathMode::Tf32);
	}
	bail!("unsupported OMP_CUDA_MATH_MODE={raw:?} (expected \"default\" or \"tf32\")");
}

fn query_handle_math_mode(
	handle: *mut c_void,
	get_math_mode: Option<CublasGetMathModeFn>,
) -> anyhow::Result<Option<c_int>> {
	let Some(get_math_mode) = get_math_mode else {
		return Ok(None);
	};
	let mut mode: c_int = -1;
	// SAFETY: `handle` is a valid cuBLAS context and `mode` is a valid
	// out-pointer.
	let rc = unsafe { get_math_mode(handle, &raw mut mode) };
	ensure!(rc == CUBLAS_STATUS_SUCCESS, "cublasGetMathMode failed with status {rc}");
	Ok(Some(mode))
}

fn configure_math_mode(
	handle: *mut c_void,
	requested: RequestedMathMode,
	set_math_mode: Option<CublasSetMathModeFn>,
	get_math_mode: Option<CublasGetMathModeFn>,
) -> anyhow::Result<(c_int, Option<String>)> {
	match requested {
		RequestedMathMode::Default => {
			if let Some(set_math_mode) = set_math_mode {
				// SAFETY: `handle` is a valid cuBLAS context; explicitly selects
				// `CUBLAS_DEFAULT_MATH` (`0`).
				let rc = unsafe { set_math_mode(handle, CUBLAS_DEFAULT_MATH) };
				ensure!(
					rc == CUBLAS_STATUS_SUCCESS,
					"cublasSetMathMode(CUBLAS_DEFAULT_MATH) failed with status {rc}"
				);
			}
			let actual = query_handle_math_mode(handle, get_math_mode)?.unwrap_or(CUBLAS_DEFAULT_MATH);
			ensure!(
				actual == CUBLAS_DEFAULT_MATH,
				"cublasGetMathMode reported {actual}, expected CUBLAS_DEFAULT_MATH \
				 ({CUBLAS_DEFAULT_MATH})"
			);
			Ok((actual, None))
		},
		RequestedMathMode::Tf32 => {
			let Some(set_math_mode) = set_math_mode else {
				bail!("OMP_CUDA_MATH_MODE=tf32 requires cublasSetMathMode, which is unavailable");
			};
			// SAFETY: `handle` is a valid cuBLAS context; strictly enables
			// `CUBLAS_TF32_TENSOR_OP_MATH` (`3`).
			let rc = unsafe { set_math_mode(handle, CUBLAS_TF32_TENSOR_OP_MATH) };
			ensure!(
				rc == CUBLAS_STATUS_SUCCESS,
				"cublasSetMathMode(CUBLAS_TF32_TENSOR_OP_MATH) failed with status {rc}"
			);
			let actual =
				query_handle_math_mode(handle, get_math_mode)?.unwrap_or(CUBLAS_TF32_TENSOR_OP_MATH);
			ensure!(
				actual == CUBLAS_TF32_TENSOR_OP_MATH,
				"cublasGetMathMode reported {actual}, expected CUBLAS_TF32_TENSOR_OP_MATH \
				 ({CUBLAS_TF32_TENSOR_OP_MATH})"
			);
			Ok((actual, None))
		},
		RequestedMathMode::AutoTf32 => {
			let Some(set_math_mode) = set_math_mode else {
				let actual =
					query_handle_math_mode(handle, get_math_mode)?.unwrap_or(CUBLAS_DEFAULT_MATH);
				return Ok((
					actual,
					Some(format!(
						"cublasSetMathMode symbol unavailable; fell back to math mode {actual}"
					)),
				));
			};
			// SAFETY: `handle` is a valid cuBLAS context; requests
			// `CUBLAS_TF32_TENSOR_OP_MATH` (`3`) and checks return status.
			let rc = unsafe { set_math_mode(handle, CUBLAS_TF32_TENSOR_OP_MATH) };
			if rc == CUBLAS_STATUS_SUCCESS {
				let actual =
					query_handle_math_mode(handle, get_math_mode)?.unwrap_or(CUBLAS_TF32_TENSOR_OP_MATH);
				let fallback = (actual != CUBLAS_TF32_TENSOR_OP_MATH).then(|| {
					format!(
						"cublasSetMathMode(CUBLAS_TF32_TENSOR_OP_MATH) returned 0, but \
						 cublasGetMathMode reported {actual}"
					)
				});
				Ok((actual, fallback))
			} else {
				// SAFETY: `handle` is a valid cuBLAS context; restores
				// `CUBLAS_DEFAULT_MATH` (`0`) when TF32 is unsupported.
				let def_rc = unsafe { set_math_mode(handle, CUBLAS_DEFAULT_MATH) };
				ensure!(
					def_rc == CUBLAS_STATUS_SUCCESS,
					"cublasSetMathMode(CUBLAS_TF32_TENSOR_OP_MATH) failed with status {rc} and \
					 fallback cublasSetMathMode(CUBLAS_DEFAULT_MATH) failed with status {def_rc}"
				);
				let actual =
					query_handle_math_mode(handle, get_math_mode)?.unwrap_or(CUBLAS_DEFAULT_MATH);
				ensure!(
					actual == CUBLAS_DEFAULT_MATH,
					"cublasGetMathMode reported {actual} after fallback to CUBLAS_DEFAULT_MATH \
					 ({CUBLAS_DEFAULT_MATH})"
				);
				Ok((
					actual,
					Some(format!(
						"cublasSetMathMode(CUBLAS_TF32_TENSOR_OP_MATH) failed with status {rc}; fell \
						 back to math mode {actual}"
					)),
				))
			}
		},
	}
}

struct CublasHandle {
	api:                &'static CudaApi,
	handle:             *mut c_void,
	math_mode:          c_int,
	math_mode_fallback: Option<String>,
}

// SAFETY: `CublasHandle` is accessed exclusively through `&mut CudaLlama` after
// binding device 0.
unsafe impl Send for CublasHandle {}

impl CublasHandle {
	fn new(api: &'static CudaApi) -> anyhow::Result<Self> {
		let requested = parse_math_mode(std::env::var_os("OMP_CUDA_MATH_MODE").as_deref())?;
		Self::with_math_mode(api, requested)
	}

	fn with_math_mode(api: &'static CudaApi, requested: RequestedMathMode) -> anyhow::Result<Self> {
		let mut handle: *mut c_void = ptr::null_mut();
		// SAFETY: `handle` receives a newly created cuBLAS context.
		let rc = unsafe { (api.cublas_create)(&raw mut handle) };
		ensure!(
			rc == CUBLAS_STATUS_SUCCESS && !handle.is_null(),
			"cublasCreate_v2 failed with status {rc}"
		);
		let mut this = Self { api, handle, math_mode: CUBLAS_DEFAULT_MATH, math_mode_fallback: None };
		let (math_mode, fallback) = configure_math_mode(
			this.handle,
			requested,
			api.cublas_set_math_mode,
			api.cublas_get_math_mode,
		)?;
		this.math_mode = math_mode;
		this.math_mode_fallback = fallback;
		Ok(this)
	}

	fn query_math_mode(&self) -> anyhow::Result<c_int> {
		Ok(query_handle_math_mode(self.handle, self.api.cublas_get_math_mode)?
			.unwrap_or(self.math_mode))
	}
}

impl Drop for CublasHandle {
	fn drop(&mut self) {
		if !self.handle.is_null() {
			// SAFETY: `self.handle` was created by `cublasCreate_v2` and is
			// destroyed once here.
			unsafe {
				let _ = (self.api.cublas_destroy)(self.handle);
			}
		}
	}
}

/// `SmolLM2` accelerated with CUDA + cuBLAS on Linux.
pub struct CudaLlama {
	api:    &'static CudaApi,
	cublas: CublasHandle,
	cpu:    CpuLlama,
	embed:  GpuMatrix,
	layers: Vec<GpuLayer>,
	d_in:   DeviceBuffer,
	d_out:  DeviceBuffer,
}

impl CudaLlama {
	/// Upload `weights` to the GPU and initialize cuBLAS.
	///
	/// # Errors
	/// Fails when CUDA/cuBLAS is unavailable, device memory allocation fails,
	/// or the weights are invalid.
	#[allow(dead_code, reason = "used by unit tests and direct callers")]
	pub fn load(weights: LlamaWeights<impl Read + Seek>) -> anyhow::Result<Self> {
		let cpu = CpuLlama::load(weights)?;
		Self::from_cpu(cpu).map_err(|(_, err)| err)
	}

	#[cfg(test)]
	fn load_with_math_mode(
		weights: LlamaWeights<impl Read + Seek>,
		requested: RequestedMathMode,
	) -> anyhow::Result<Self> {
		let cpu = CpuLlama::load(weights)?;
		Self::from_cpu_with_math_mode(cpu, Some(requested)).map_err(|(_, err)| err)
	}

	/// Upgrade an already-loaded [`CpuLlama`] onto CUDA, returning the original
	/// [`CpuLlama`] on error so callers can fall back without re-reading the
	/// GGUF.
	pub fn from_cpu(cpu: CpuLlama) -> Result<Self, (Box<CpuLlama>, anyhow::Error)> {
		Self::from_cpu_with_math_mode(cpu, None)
	}

	fn from_cpu_with_math_mode(
		cpu: CpuLlama,
		requested_override: Option<RequestedMathMode>,
	) -> Result<Self, (Box<CpuLlama>, anyhow::Error)> {
		let Some(api) = cuda_api() else {
			return Err((Box::new(cpu), anyhow::anyhow!("CUDA / cuBLAS shared libraries not found")));
		};
		// SAFETY: selects CUDA device 0 on the calling thread.
		let dev_rc = unsafe { (api.cuda_set_device)(0) };
		if dev_rc != 0 {
			return Err((
				Box::new(cpu),
				anyhow::anyhow!("cudaSetDevice(0) failed with error {dev_rc}"),
			));
		}
		let init = (|| -> anyhow::Result<(CublasHandle, GpuMatrix, Vec<GpuLayer>, DeviceBuffer, DeviceBuffer)> {
			let cublas = match requested_override {
				Some(requested) => CublasHandle::with_math_mode(api, requested)?,
				None => CublasHandle::new(api)?,
			};
			let embed = GpuMatrix::upload(api, &cpu.weights.embed)?;
			let mut layers = Vec::with_capacity(cpu.weights.layers.len());
			for layer in &cpu.weights.layers {
				layers.push(GpuLayer {
					qkv:  GpuMatrix::upload(api, &layer.qkv)?,
					out:  GpuMatrix::upload(api, &layer.out)?,
					gate: GpuMatrix::upload(api, &layer.gate)?,
					up:   GpuMatrix::upload(api, &layer.up)?,
					down: GpuMatrix::upload(api, &layer.down)?,
				});
			}
			let c = &cpu.weights.config;
			let max_cols = c.hidden_size.max(c.intermediate_size);
			let max_rows = c
				.vocab_size
				.max(c.intermediate_size)
				.max(c.hidden_size * 3);
			let d_in = DeviceBuffer::alloc(api, 64 * max_cols)?;
			let d_out = DeviceBuffer::alloc(api, 64 * max_rows)?;
			Ok((cublas, embed, layers, d_in, d_out))
		})();
		match init {
			Ok((cublas, embed, layers, d_in, d_out)) => {
				Ok(Self { api, cublas, cpu, embed, layers, d_in, d_out })
			},
			Err(err) => Err((Box::new(cpu), err)),
		}
	}

	/// Active cuBLAS math mode (`CUBLAS_DEFAULT_MATH = 0` or
	/// `CUBLAS_TF32_TENSOR_OP_MATH = 3`), queried via `cublasGetMathMode` when
	/// exported by `libcublas`.
	#[allow(dead_code, reason = "used by unit tests and diagnostics")]
	pub fn math_mode(&self) -> anyhow::Result<c_int> {
		self.cublas.query_math_mode()
	}

	/// Diagnostic reason when automatic `CUBLAS_TF32_TENSOR_OP_MATH` fell back
	/// to `CUBLAS_DEFAULT_MATH`.
	#[allow(dead_code, reason = "used by unit tests and diagnostics")]
	pub fn math_mode_fallback(&self) -> Option<&str> {
		self.cublas.math_mode_fallback.as_deref()
	}

	fn gemm_on_d_in(&mut self, w: &GpuMatrix, n: usize, out: &mut [f32]) -> anyhow::Result<()> {
		ensure!(out.len() == n * w.rows, "unexpected output slice length");
		self.d_out.ensure_len(out.len())?;
		let alpha = 1.0f32;
		let beta = 0.0f32;
		let status = if n == 1 {
			// SAFETY: `w.buf.ptr` is `[w.rows, w.cols]` row-major (`[w.cols,
			// w.rows]` col-major), `d_in` has `w.cols` floats, and
			// `d_out` has `w.rows` floats.
			unsafe {
				(self.api.cublas_sgemv)(
					self.cublas.handle,
					CUBLAS_OP_T,
					w.cols as c_int,
					w.rows as c_int,
					&raw const alpha,
					w.buf.ptr,
					w.cols as c_int,
					self.d_in.ptr,
					1,
					&raw const beta,
					self.d_out.ptr,
					1,
				)
			}
		} else {
			// SAFETY: `w.buf.ptr` is `[w.cols, w.rows]` col-major transposed to
			// `[w.rows, w.cols]`, `d_in` is `[w.cols, n]` col-major, and
			// `d_out` is `[w.rows, n]` col-major.
			unsafe {
				(self.api.cublas_sgemm)(
					self.cublas.handle,
					CUBLAS_OP_T,
					CUBLAS_OP_N,
					w.rows as c_int,
					n as c_int,
					w.cols as c_int,
					&raw const alpha,
					w.buf.ptr,
					w.cols as c_int,
					self.d_in.ptr,
					w.cols as c_int,
					&raw const beta,
					self.d_out.ptr,
					w.rows as c_int,
				)
			}
		};
		if status != 0 {
			bail!(
				"cuBLAS projection ({}x{} for {n} tokens) failed with status {status}",
				w.rows,
				w.cols
			);
		}
		self.d_out.copy_to_host(out)
	}

	fn project(
		&mut self,
		w: &GpuMatrix,
		input: &[f32],
		n: usize,
		out: &mut [f32],
	) -> anyhow::Result<()> {
		ensure!(input.len() == n * w.cols, "unexpected input slice length");
		self.d_in.copy_from_host(input)?;
		self.gemm_on_d_in(w, n, out)
	}

	#[allow(clippy::many_single_char_names, reason = "q/k/v/n/c follow the transformer notation")]
	fn forward_inner(&mut self, tokens: &[u32], keep_from: usize) -> anyhow::Result<Vec<f32>> {
		// SAFETY: binds the calling thread to CUDA device 0 before cuBLAS /
		// memcpy calls.
		let dev_rc = unsafe { (self.api.cuda_set_device)(0) };
		ensure!(dev_rc == 0, "cudaSetDevice(0) failed with error {dev_rc}");

		let (hidden, inter, vocab, heads, kv_heads, head_dim, max_pos, eps) = {
			let c = &self.cpu.weights.config;
			(
				c.hidden_size,
				c.intermediate_size,
				c.vocab_size,
				c.num_attention_heads,
				c.num_key_value_heads,
				c.head_dim(),
				c.max_position_embeddings,
				c.rms_norm_eps as f32,
			)
		};
		let (pos, n) = (self.cpu.len, tokens.len());
		ensure!(pos + n <= max_pos, "sequence exceeds {max_pos} positions");
		let kept = n - keep_from;

		// Single-token decode on full-size SmolLM2-135M (`vocab >= 4096`): run
		// the 30 small Q8_0 layers in L2 cache on the pinned Cortex-X925
		// P-core pool (avoiding 120 small-vector PCIe roundtrips) and
		// offload the 49,152-row vocabulary projection (>55% of total
		// FLOPs) to cuBLAS. Multi-token prefill (`n > 1`) and compact test
		// models execute all layer projections on the GPU via cuBLAS.
		let h_kept = if n == 1 && vocab >= 4096 {
			self.cpu.forward_hidden(tokens, keep_from)?
		} else {
			let (kv_width, group, half) = (kv_heads * head_dim, heads / kv_heads, head_dim / 2);
			let qkv_width = hidden + 2 * kv_width;
			let scale = 1.0 / (head_dim as f32).sqrt();

			let mut x = vec![0f32; n * hidden];
			for (row, &token) in x.chunks_mut(hidden).zip(tokens) {
				ensure!((token as usize) < vocab, "token {token} out of range");
				self.cpu.weights.embed.dequantize_row(token as usize, row);
			}
			for cache in self.cpu.keys.iter_mut().chain(self.cpu.values.iter_mut()) {
				cache.resize((pos + n) * kv_width, 0.0);
			}

			let mut h = vec![0f32; n * hidden];
			let mut qkv = vec![0f32; n * qkv_width];
			let mut attended = vec![0f32; n * hidden];
			let mut proj = vec![0f32; n * hidden];
			let mut gate = vec![0f32; n * inter];
			let mut up = vec![0f32; n * inter];
			let mut act = vec![0f32; n * inter];
			let mut scores = Vec::new();
			let num_layers = self.layers.len();

			for index in 0..num_layers {
				{
					let attn_norm = &self.cpu.weights.layers[index].attn_norm;
					for (x_row, h_row) in x.chunks_exact(hidden).zip(h.chunks_exact_mut(hidden)) {
						rms_norm(x_row, attn_norm, eps, h_row);
					}
				}
				self.d_in.copy_from_host(&h)?;
				let qkv_mat = &raw const self.layers[index].qkv;
				// SAFETY: `self.layers` is not mutated while `gemm_on_d_in` borrows
				// `self.d_out`.
				self.gemm_on_d_in(unsafe { &*qkv_mat }, n, &mut qkv)?;

				{
					let cos = &self.cpu.weights.cos;
					let sin = &self.cpu.weights.sin;
					let keys_cache = &mut self.cpu.keys[index];
					let values_cache = &mut self.cpu.values[index];
					for (l, q_row) in qkv.chunks_exact_mut(qkv_width).enumerate() {
						let at = (pos + l) * half;
						let (q, kv) = q_row.split_at_mut(hidden);
						let (k, v) = kv.split_at_mut(kv_width);
						rope(q, head_dim, &cos[at..at + half], &sin[at..at + half]);
						rope(k, head_dim, &cos[at..at + half], &sin[at..at + half]);
						let kv_range = (pos + l) * kv_width..(pos + l + 1) * kv_width;
						keys_cache[kv_range.clone()].copy_from_slice(k);
						values_cache[kv_range].copy_from_slice(v);
					}

					for slot in 0..n * heads {
						let (l, head) = (slot / heads, slot % heads);
						let visible = pos + l + 1;
						let offset = (head / group) * head_dim;
						let q =
							&qkv[l * qkv_width + head * head_dim..l * qkv_width + (head + 1) * head_dim];
						let keys = &keys_cache[..visible * kv_width];
						let values = &values_cache[..visible * kv_width];
						let out = &mut attended[slot * head_dim..(slot + 1) * head_dim];
						scores.clear();
						scores.extend(
							keys
								.chunks_exact(kv_width)
								.map(|k| dot_f32(q, &k[offset..offset + head_dim]) * scale),
						);
						let max = scores.iter().copied().fold(f32::NEG_INFINITY, f32::max);
						let mut sum = 0f32;
						for s in &mut scores {
							*s = (*s - max).exp();
							sum += *s;
						}
						out.fill(0.0);
						#[allow(
							clippy::suboptimal_flops,
							reason = "matches CPU attention accumulation order"
						)]
						for (&p, v) in scores.iter().zip(values.chunks_exact(kv_width)) {
							let w = p / sum;
							for (o, &vv) in out.iter_mut().zip(&v[offset..offset + head_dim]) {
								*o += w * vv;
							}
						}
					}
				}

				self.d_in.copy_from_host(&attended)?;
				let out_mat = &raw const self.layers[index].out;
				// SAFETY: `self.layers` is not mutated while `gemm_on_d_in` runs.
				self.gemm_on_d_in(unsafe { &*out_mat }, n, &mut proj)?;

				{
					let mlp_norm = &self.cpu.weights.layers[index].mlp_norm;
					for ((x_row, p_row), h_row) in x
						.chunks_exact_mut(hidden)
						.zip(proj.chunks_exact(hidden))
						.zip(h.chunks_exact_mut(hidden))
					{
						for (a, &p) in x_row.iter_mut().zip(p_row) {
							*a += p;
						}
						rms_norm(x_row, mlp_norm, eps, h_row);
					}
				}

				self.d_in.copy_from_host(&h)?;
				let gate_mat = &raw const self.layers[index].gate;
				let up_mat = &raw const self.layers[index].up;
				// SAFETY: `self.layers` is not mutated while `gemm_on_d_in` runs.
				self.gemm_on_d_in(unsafe { &*gate_mat }, n, &mut gate)?;
				// SAFETY: `self.layers` is not mutated while `gemm_on_d_in` runs.
				self.gemm_on_d_in(unsafe { &*up_mat }, n, &mut up)?;

				for ((dst, &g), &u) in act.iter_mut().zip(&gate).zip(&up) {
					*dst = (g / (1.0 + (-g).exp())) * u;
				}

				self.d_in.copy_from_host(&act)?;
				let down_mat = &raw const self.layers[index].down;
				// SAFETY: `self.layers` is not mutated while `gemm_on_d_in` runs.
				self.gemm_on_d_in(unsafe { &*down_mat }, n, &mut proj)?;

				for (a, &p) in x.iter_mut().zip(&proj) {
					*a += p;
				}
			}

			self.cpu.len = pos + n;
			let mut h_kept = vec![0f32; kept * hidden];
			let norm = &self.cpu.weights.norm;
			for (src, dst) in x[keep_from * hidden..]
				.chunks_exact(hidden)
				.zip(h_kept.chunks_exact_mut(hidden))
			{
				rms_norm(src, norm, eps, dst);
			}
			h_kept
		};

		let mut logits = vec![0f32; kept * vocab];
		let embed_mat = &raw const self.embed;
		// SAFETY: `self.embed` is not mutated while `project` borrows `self.d_in`
		// / `self.d_out`.
		self.project(unsafe { &*embed_mat }, &h_kept, kept, &mut logits)?;
		for row in logits.chunks_exact_mut(vocab) {
			let max = row.iter().copied().fold(f32::NEG_INFINITY, f32::max);
			let sum: f64 = row.iter().map(|&v| f64::from(v - max).exp()).sum();
			let log_z = max + sum.ln() as f32;
			for v in row {
				*v -= log_z;
			}
		}
		Ok(logits)
	}
}

impl Decoder for CudaLlama {
	fn vocab_size(&self) -> usize {
		self.cpu.vocab_size()
	}

	fn truncate(&mut self, len: usize) {
		self.cpu.truncate(len);
	}

	fn last_kv(&self) -> anyhow::Result<KvRow> {
		self.cpu.last_kv()
	}

	fn restore(&mut self, at: usize, row: &KvRow) -> anyhow::Result<()> {
		self.cpu.restore(at, row)
	}

	fn forward(&mut self, tokens: &[u32], keep_from: usize) -> anyhow::Result<Vec<f32>> {
		ensure!(keep_from < tokens.len(), "nothing to score");
		let result = self.forward_inner(tokens, keep_from);
		if result.is_err() {
			self.cpu.len = 0;
		}
		result
	}
}

#[cfg(test)]
mod tests {
	use std::io::Cursor;

	use super::{
		super::config::tests::{random_weights, tiny_config},
		*,
	};

	fn close(a: &[f32], b: &[f32], tol: f32) -> bool {
		a.len() == b.len() && a.iter().zip(b).all(|(x, y)| (x - y).abs() < tol)
	}

	fn gpu_required_from_env(
		smollm_device: Option<&OsStr>,
		cuda_test_strict: Option<&OsStr>,
	) -> bool {
		let device_requires_gpu = smollm_device
			.is_some_and(|v| v.eq_ignore_ascii_case("cuda") || v.eq_ignore_ascii_case("gpu"));
		let strict_flag = cuda_test_strict
			.is_some_and(|v| !v.is_empty() && v != "0" && !v.eq_ignore_ascii_case("false"));
		device_requires_gpu || strict_flag
	}

	fn gpu_required_by_env() -> bool {
		gpu_required_from_env(
			std::env::var_os("PI_SMOLLM_DEVICE").as_deref(),
			std::env::var_os("OMP_CUDA_TEST_STRICT").as_deref(),
		)
	}

	fn handle_load_result<T>(result: anyhow::Result<T>, strict: bool, context: &str) -> Option<T> {
		match result {
			Ok(value) => Some(value),
			Err(err) => {
				assert!(
					!strict,
					"strict GPU test mode enabled (PI_SMOLLM_DEVICE=cuda / OMP_CUDA_TEST_STRICT=1), \
					 but {context} failed: {err:#}"
				);
				eprintln!(
					"UNAVAILABLE: skipping smollm::cuda test ({context}: {err:#}); set \
					 PI_SMOLLM_DEVICE=cuda or OMP_CUDA_TEST_STRICT=1 to require GPU"
				);
				None
			},
		}
	}

	fn load_cuda_or_skip(
		weights: LlamaWeights<Cursor<Vec<u8>>>,
		requested: Option<RequestedMathMode>,
	) -> Option<CudaLlama> {
		let strict = gpu_required_by_env();
		let result = match requested {
			Some(mode) => CudaLlama::load_with_math_mode(weights, mode),
			None => CudaLlama::load(weights),
		};
		handle_load_result(result, strict, "CudaLlama::load")
	}

	unsafe extern "C" fn stub_set_ok(_handle: *mut c_void, _mode: c_int) -> c_int {
		CUBLAS_STATUS_SUCCESS
	}

	unsafe extern "C" fn stub_set_fail_not_supported(_handle: *mut c_void, _mode: c_int) -> c_int {
		15
	}

	unsafe extern "C" fn stub_set_tf32_fails_default_ok(_handle: *mut c_void, mode: c_int) -> c_int {
		if mode == CUBLAS_DEFAULT_MATH {
			CUBLAS_STATUS_SUCCESS
		} else {
			15
		}
	}

	unsafe extern "C" fn stub_get_default(_handle: *mut c_void, out: *mut c_int) -> c_int {
		// SAFETY: `out` is a valid non-null pointer supplied by
		// `query_handle_math_mode`.
		unsafe {
			*out = CUBLAS_DEFAULT_MATH;
		}
		CUBLAS_STATUS_SUCCESS
	}

	unsafe extern "C" fn stub_get_tf32(_handle: *mut c_void, out: *mut c_int) -> c_int {
		// SAFETY: `out` is a valid non-null pointer supplied by
		// `query_handle_math_mode`.
		unsafe {
			*out = CUBLAS_TF32_TENSOR_OP_MATH;
		}
		CUBLAS_STATUS_SUCCESS
	}

	#[test]
	fn math_mode_status_and_strict_env_contracts_are_checked() {
		assert_eq!(parse_math_mode(None).unwrap(), RequestedMathMode::AutoTf32);
		assert_eq!(parse_math_mode(Some(OsStr::new(""))).unwrap(), RequestedMathMode::AutoTf32);
		assert_eq!(parse_math_mode(Some(OsStr::new("default"))).unwrap(), RequestedMathMode::Default);
		assert_eq!(parse_math_mode(Some(OsStr::new("DEFAULT"))).unwrap(), RequestedMathMode::Default);
		assert_eq!(parse_math_mode(Some(OsStr::new("tf32"))).unwrap(), RequestedMathMode::Tf32);
		assert!(parse_math_mode(Some(OsStr::new("bogus"))).is_err());

		let dummy = std::ptr::dangling_mut::<c_void>();
		assert_eq!(
			configure_math_mode(
				dummy,
				RequestedMathMode::Default,
				Some(stub_set_ok),
				Some(stub_get_default),
			)
			.unwrap(),
			(CUBLAS_DEFAULT_MATH, None)
		);
		assert_eq!(
			configure_math_mode(
				dummy,
				RequestedMathMode::Tf32,
				Some(stub_set_ok),
				Some(stub_get_tf32),
			)
			.unwrap(),
			(CUBLAS_TF32_TENSOR_OP_MATH, None)
		);

		let err_tf32 = configure_math_mode(
			dummy,
			RequestedMathMode::Tf32,
			Some(stub_set_fail_not_supported),
			Some(stub_get_default),
		)
		.unwrap_err();
		assert!(format!("{err_tf32:#}").contains("status 15"), "{err_tf32:#}");

		let err_mismatch = configure_math_mode(
			dummy,
			RequestedMathMode::Tf32,
			Some(stub_set_ok),
			Some(stub_get_default),
		)
		.unwrap_err();
		assert!(format!("{err_mismatch:#}").contains("reported 0"), "{err_mismatch:#}");

		let (mode, fallback) = configure_math_mode(
			dummy,
			RequestedMathMode::AutoTf32,
			Some(stub_set_tf32_fails_default_ok),
			Some(stub_get_default),
		)
		.unwrap();
		assert_eq!(mode, CUBLAS_DEFAULT_MATH);
		assert!(
			fallback
				.as_deref()
				.is_some_and(|msg| msg.contains("status 15") && msg.contains("math mode 0")),
			"unexpected fallback: {fallback:?}"
		);

		let (mode_no_sym, fallback_no_sym) =
			configure_math_mode(dummy, RequestedMathMode::AutoTf32, None, Some(stub_get_default))
				.unwrap();
		assert_eq!(mode_no_sym, CUBLAS_DEFAULT_MATH);
		assert!(
			fallback_no_sym
				.as_deref()
				.is_some_and(|msg| msg.contains("unavailable")),
			"unexpected fallback: {fallback_no_sym:?}"
		);

		assert!(gpu_required_from_env(Some(OsStr::new("cuda")), None));
		assert!(gpu_required_from_env(Some(OsStr::new("GPU")), None));
		assert!(!gpu_required_from_env(Some(OsStr::new("cpu")), None));
		assert!(gpu_required_from_env(None, Some(OsStr::new("1"))));
		assert!(!gpu_required_from_env(None, Some(OsStr::new("0"))));
		assert!(!gpu_required_from_env(None, None));
		assert!(
			handle_load_result::<()>(Err(anyhow::anyhow!("no device")), false, "probe").is_none()
		);
		let strict_panic = std::panic::catch_unwind(|| {
			handle_load_result::<()>(Err(anyhow::anyhow!("no device")), true, "probe")
		});
		assert!(strict_panic.is_err(), "strict mode must fail when GPU load fails");
	}

	#[test]
	fn cuda_matches_cpu_within_tolerance() {
		let vocab = 40;
		let cfg = tiny_config(vocab);
		let Some(mut cuda) = load_cuda_or_skip(random_weights(&cfg, 7), None) else {
			return;
		};
		let expected_env_mode =
			parse_math_mode(std::env::var_os("OMP_CUDA_MATH_MODE").as_deref()).expect("math mode");
		let reported_mode = cuda.math_mode().expect("cublasGetMathMode");
		match expected_env_mode {
			RequestedMathMode::Default => {
				assert_eq!(reported_mode, CUBLAS_DEFAULT_MATH);
				assert!(cuda.math_mode_fallback().is_none());
			},
			RequestedMathMode::Tf32 => {
				assert_eq!(reported_mode, CUBLAS_TF32_TENSOR_OP_MATH);
				assert!(cuda.math_mode_fallback().is_none());
			},
			RequestedMathMode::AutoTf32 => {
				if cuda.math_mode_fallback().is_none() {
					assert_eq!(reported_mode, CUBLAS_TF32_TENSOR_OP_MATH);
				} else {
					assert_eq!(reported_mode, CUBLAS_DEFAULT_MATH);
				}
			},
		}
		let mut cpu = CpuLlama::load(random_weights(&cfg, 7)).expect("cpu llama");

		let tokens = [1u32, 7, 3, 9, 4, 4, 2];
		let cuda_full = cuda.forward(&tokens, 0).expect("cuda full");
		let cpu_full = cpu.forward(&tokens, 0).expect("cpu full");
		assert!(close(&cuda_full, &cpu_full, 1e-3), "multi-token forward matches within 1e-3");

		let cuda_step = cuda.forward(&[5], 0).expect("cuda step");
		let cpu_step = cpu.forward(&[5], 0).expect("cpu step");
		assert!(close(&cuda_step, &cpu_step, 1e-3), "single-token forward matches within 1e-3");

		cuda.truncate(3);
		cpu.truncate(3);
		let kv = cuda.last_kv().expect("last kv");
		let _ = cuda.forward(&[11, 10], 0).expect("branch");
		cuda.restore(2, &kv).expect("restore");
		let cuda_rest = cuda.forward(&tokens[3..], 1).expect("cuda rest");
		let cpu_rest = cpu.forward(&tokens[3..], 1).expect("cpu rest");
		assert!(close(&cuda_rest, &cpu_rest, 1e-3), "restored branch matches within 1e-3");

		let mut cuda_default =
			CudaLlama::load_with_math_mode(random_weights(&cfg, 7), RequestedMathMode::Default)
				.expect("cuda default math mode");
		assert_eq!(cuda_default.math_mode().expect("getter"), CUBLAS_DEFAULT_MATH);
		assert!(cuda_default.math_mode_fallback().is_none());
		let cuda_def_full = cuda_default.forward(&tokens, 0).expect("cuda default full");
		assert!(
			close(&cuda_def_full, &cpu_full, 1e-4),
			"CUBLAS_DEFAULT_MATH multi-token forward matches FP32 CPU within 1e-4"
		);
	}

	#[test]
	#[allow(clippy::suboptimal_flops, reason = "explicit IEEE 754 / TF32 test expressions")]
	fn cuda_tf32_getter_and_mixed_near_tie_bounds() {
		const U_TF32_F32: f32 = 1.0 / 2048.0;
		const ULP_TF32_F32: f32 = 1.0 / 1024.0;
		const U_TF32_F64: f64 = 1.0 / 2048.0;
		const U_FP32_F64: f64 = 1.0 / 16_777_216.0;

		let vocab = 64;
		let cfg = tiny_config(vocab);
		let Some(mut cuda_default) =
			load_cuda_or_skip(random_weights(&cfg, 11), Some(RequestedMathMode::Default))
		else {
			return;
		};
		assert_eq!(cuda_default.math_mode().expect("default getter"), CUBLAS_DEFAULT_MATH);
		assert!(cuda_default.math_mode_fallback().is_none());

		let mut cuda_tf32 =
			match CudaLlama::load_with_math_mode(random_weights(&cfg, 11), RequestedMathMode::Tf32) {
				Ok(model) => model,
				Err(err) => {
					assert!(
						!gpu_required_by_env(),
						"CUBLAS_TF32_TENSOR_OP_MATH failed on required GPU: {err:#}"
					);
					eprintln!("UNAVAILABLE: CUBLAS_TF32_TENSOR_OP_MATH unsupported ({err:#})");
					return;
				},
			};
		assert_eq!(cuda_tf32.math_mode().expect("tf32 getter"), CUBLAS_TF32_TENSOR_OP_MATH);
		assert!(cuda_tf32.math_mode_fallback().is_none());
		if let Some(get_math_mode) = cuda_tf32.api.cublas_get_math_mode {
			let mut raw_def: c_int = -1;
			let mut raw_tf32: c_int = -1;
			// SAFETY: handles are valid cuBLAS contexts.
			let rc_def = unsafe { get_math_mode(cuda_default.cublas.handle, &raw mut raw_def) };
			// SAFETY: handles are valid cuBLAS contexts.
			let rc_tf32 = unsafe { get_math_mode(cuda_tf32.cublas.handle, &raw mut raw_tf32) };
			assert_eq!(rc_def, CUBLAS_STATUS_SUCCESS);
			assert_eq!(rc_tf32, CUBLAS_STATUS_SUCCESS);
			assert_eq!(raw_def, CUBLAS_DEFAULT_MATH);
			assert_eq!(raw_tf32, CUBLAS_TF32_TENSOR_OP_MATH);
		}

		// Mixed-sign Q8_0-like weights (including 1 + 2^-10 scaled by odd i8
		// values, which carry >10 significand bits and are therefore
		// rounded under TF32) and near-tie vs separated-margin rows over
		// M=64, N=16, K=128.
		let (m, n, k) = (64usize, 16usize, 128usize);
		let mut host_w = vec![1.0f32; m * k];
		// Row 0: 1 + 2^-11 (exact midpoint in [1, 2) with even 10-bit significand
		// 1.0; round-to-nearest-even rounds down to 1.0 in TF32).
		host_w[0..k].fill(1.0 + U_TF32_F32);
		// Row 1: 63 entries of 1 + 2^-10 and 65 entries of 1.0 (both exact on the
		// 10-bit TF32 grid). In FP32 Row 0 > Row 1 by a near-tie margin 2^-10 <
		// 2*K*2^-11.
		for col in 0..k {
			host_w[k + col] = if col < 63 { 1.0 + ULP_TF32_F32 } else { 1.0 };
		}
		// Row 2: 1 + 2^-10 + 2^-11 (exact midpoint in [1, 2) with odd 10-bit
		// significand 1 + 2^-10; round-to-nearest-even rounds up to 1 + 2^-9 in
		// TF32).
		host_w[2 * k..3 * k].fill(1.0 + ULP_TF32_F32 + U_TF32_F32);
		// Row 3: 1 + 2^-7 (separated from Rows 0..2 by > 2*K*2^-11 = 0.125, so
		// strict ordering Row 3 > Row 2 > {Row 0, Row 1} holds in both FP32
		// and TF32).
		host_w[3 * k..4 * k].fill(1.0 + (1.0 / 128.0));
		// Rows 4..m: mixed-sign values including (1 + 2^-10) * 3 = 3.0029297
		// (non-zero bit in mantissa bit 11, proving Q8_0 f16*i8 products
		// are not TF32-exact).
		for row in 4..m {
			for col in 0..k {
				let sign = if (row + col) % 2 == 0 {
					1.0f32
				} else {
					-1.0f32
				};
				let scale = 1.0f32 + ULP_TF32_F32;
				let quant = ((row * 13 + col * 7) % 127 + 1) as f32;
				host_w[row * k + col] = sign * (scale * quant) / 64.0;
			}
		}

		let mut host_x = vec![1.0f32; n * k];
		for tok in 1..n {
			for col in 0..k {
				let sign = if (tok + col) % 3 == 0 {
					-0.75f32
				} else {
					1.125f32
				};
				host_x[tok * k + col] = sign * (1.0 + ((col % 17) as f32) * U_TF32_F32);
			}
		}

		let mut w_def = DeviceBuffer::alloc(cuda_default.api, m * k).expect("alloc w_def");
		w_def.copy_from_host(&host_w).expect("upload w_def");
		let mat_def = GpuMatrix { buf: w_def, rows: m, cols: k };

		let mut w_tf32 = DeviceBuffer::alloc(cuda_tf32.api, m * k).expect("alloc w_tf32");
		w_tf32.copy_from_host(&host_w).expect("upload w_tf32");
		let mat_tf32 = GpuMatrix { buf: w_tf32, rows: m, cols: k };

		let mut out_def = vec![0.0f32; n * m];
		let mut out_tf32 = vec![0.0f32; n * m];
		cuda_default
			.project(&mat_def, &host_x, n, &mut out_def)
			.expect("project default");
		cuda_tf32
			.project(&mat_tf32, &host_x, n, &mut out_tf32)
			.expect("project tf32");

		// Analytical worst-case input-rounding + FP32 accumulation bound per dot
		// product: |tf32(w)*tf32(x) - w*x| <= (2*u_tf32 + u_tf32^2) * |w|*|x|
		// with u_tf32 = 2^-11.
		let rel_factor = (2.0 * U_TF32_F64 + U_TF32_F64 * U_TF32_F64)
			+ (k as f64) * U_FP32_F64 * (1.0 + U_TF32_F64) * (1.0 + U_TF32_F64);
		let mut any_rounded_diff = false;
		for tok in 0..n {
			for row in 0..m {
				let l1_abs: f64 = (0..k)
					.map(|col| {
						f64::from(host_x[tok * k + col].abs()) * f64::from(host_w[row * k + col].abs())
					})
					.sum();
				let bound = rel_factor * l1_abs;
				let diff =
					(f64::from(out_tf32[tok * m + row]) - f64::from(out_def[tok * m + row])).abs();
				if diff > 0.0 {
					any_rounded_diff = true;
				}
				assert!(
					diff <= bound + 1e-5,
					"entry ({tok}, {row}) diff {diff} exceeded analytical TF32 bound {bound}"
				);
			}
		}

		// Token 0 has all-ones input: verify separated margin vs near-tie bound.
		let (d0, d1, d2, d3) = (out_def[0], out_def[1], out_def[2], out_def[3]);
		let (t0, t1, t2, t3) = (out_tf32[0], out_tf32[1], out_tf32[2], out_tf32[3]);
		assert!(d0 > d1 && (d0 - d1) < 2.0 * (k as f32) * U_TF32_F32, "near-tie in FP32");
		assert!(d3 > d2 && d2 > d0 && d2 > d1, "separated margin in FP32");
		assert!(t3 > t2 && t2 > t0 && t2 > t1, "separated margin preserved in TF32");
		if any_rounded_diff {
			assert!(
				(t0 - 128.0).abs() < 1e-4 && (t2 - 128.25).abs() < 1e-4 && t0 < t1,
				"TF32 round-to-nearest-even expected (t0=128.0, t1={t1}, t2=128.25), got ({t0}, {t1}, \
				 {t2})"
			);
		}
	}
}
