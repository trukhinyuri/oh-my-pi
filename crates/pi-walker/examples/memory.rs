//! Repeated native walk/search memory probe (Linux with glibc).
//!
//! `cargo run -p pi-walker --release --example memory -- MODE ROOT N CSV
//! [WORKERS] [cache]` Modes: `collect`, `glob`, `grep`, and their `cancel-`
//! prefixed variants. Collect visits but keeps no entries; glob selects
//! `**/*.walker-leak`; grep searches only those fixture files for
//! `walker-memory-probe`. No paths or file contents are recorded. Each
//! operation drops its result before a 50ms cleanup interval. CSV records live
//! glibc allocations separately from reserved memory and RSS: allocator
//! high-water retention is not a leak. Cancellation uses a 10ms Tokio deadline;
//! `cancelled=0` exposes starvation. WORKERS=1 uses a current-thread runtime,
//! otherwise a multi-thread runtime.

#[cfg(all(target_os = "linux", target_env = "gnu"))]
mod probe {
	use std::{
		fs::File,
		io::Write,
		path::{Path, PathBuf},
		sync::{
			Arc,
			atomic::{AtomicUsize, Ordering},
		},
		time::{Duration, Instant},
	};

	use pi_walker::{
		Fs,
		glob::{self, GlobOptions},
		grep::{self, Engine, GrepOptions},
		walk,
	};

	#[derive(Clone, Copy)]
	struct Memory {
		rss:      usize,
		live:     usize,
		reserved: usize,
	}

	fn memory() -> Memory {
		let status = std::fs::read_to_string("/proc/self/status").expect("process status");
		let rss = status
			.lines()
			.find_map(|line| {
				line
					.strip_prefix("VmRSS:")
					.and_then(|value| value.split_whitespace().next())
					.and_then(|value| value.parse::<usize>().ok())
			})
			.expect("VmRSS")
			* 1024;
		drop(status);
		// SAFETY: mallinfo2 takes no pointers and snapshots glibc's allocator.
		let heap = unsafe { libc::mallinfo2() };
		Memory { rss, live: heap.uordblks + heap.hblkhd, reserved: heap.arena + heap.hblkhd }
	}

	fn record(
		file: &mut File,
		iteration: usize,
		phase: &str,
		cancelled: bool,
		count: usize,
		elapsed: f64,
	) {
		let m = memory();
		writeln!(
			file,
			"{iteration},{phase},{},{count},{elapsed:.3},{},{},{}",
			usize::from(cancelled),
			m.rss,
			m.live,
			m.reserved
		)
		.expect("write sample");
		file.flush().expect("flush samples");
	}

	async fn operation(
		mode: &str,
		root: &Path,
		opts: &walk::Options,
		visited: Arc<AtomicUsize>,
		file: &mut File,
		iteration: usize,
		started: Instant,
	) {
		match mode {
			"collect" => {
				let entries = walk::collect(&Fs::native(), root, opts, false, move |_, _| {
					visited.fetch_add(1, Ordering::Relaxed);
					walk::Action::Skip
				})
				.await
				.expect("collect");
				record(
					file,
					iteration,
					"held",
					false,
					entries.iter().count(),
					started.elapsed().as_secs_f64() * 1000.0,
				);
			},
			"glob" => {
				let options = GlobOptions {
					pattern: "**/*.walker-leak".into(),
					recursive: true,
					walk: opts.clone(),
					..Default::default()
				};
				let entries = glob::glob(&Fs::native(), root, &options)
					.await
					.expect("glob");
				visited.store(entries.len(), Ordering::Relaxed);
				record(
					file,
					iteration,
					"held",
					false,
					entries.len(),
					started.elapsed().as_secs_f64() * 1000.0,
				);
			},
			"grep" => {
				let options = GrepOptions {
					glob: Some("**/*.walker-leak".into()),
					recursive: true,
					walk: opts.clone(),
					..GrepOptions::new(Arc::new(
						Engine::compile("walker-memory-probe", false, false).expect("pattern"),
					))
				};
				let result = grep::grep(&Fs::native(), root, options)
					.await
					.expect("grep");
				visited.store(result.files_searched as usize, Ordering::Relaxed);
				record(
					file,
					iteration,
					"held",
					false,
					result.matches.len(),
					started.elapsed().as_secs_f64() * 1000.0,
				);
			},
			_ => panic!("unknown mode: {mode}"),
		}
	}

	pub fn main() {
		let mut args = std::env::args().skip(1);
		let mode = args.next().expect("MODE ROOT N CSV [WORKERS] [cache]");
		let root = PathBuf::from(args.next().expect("ROOT"));
		let n: usize = args.next().expect("N").parse().expect("N integer");
		let mut file = File::create(args.next().expect("CSV")).expect("create CSV");
		let workers: usize = args
			.next()
			.map_or(1, |s| s.parse().expect("WORKERS integer"));
		assert!(n > 0 && workers > 0);
		let cache = args.next().is_some_and(|arg| {
			assert_eq!(arg, "cache");
			true
		});
		assert!(args.next().is_none(), "unexpected argument");
		let cancel = mode.starts_with("cancel-");
		let mode = mode.strip_prefix("cancel-").unwrap_or(&mode);
		let opts = walk::Options {
			hidden: true,
			gitignore: false,
			skip_git: true,
			skip_node_modules: false,
			workers: Some(workers),
			cache,
			..Default::default()
		};
		let mut builder = if workers == 1 {
			tokio::runtime::Builder::new_current_thread()
		} else {
			let mut builder = tokio::runtime::Builder::new_multi_thread();
			builder.worker_threads(workers);
			builder
		};
		let runtime = builder.enable_all().build().expect("runtime");
		writeln!(
			file,
			"iteration,phase,cancelled,count,elapsed_ms,rss_bytes,heap_live_bytes,heap_reserved_bytes"
		)
		.expect("header");
		runtime.block_on(async {
			record(&mut file, 0, "baseline", false, 0, 0.0);
			for iteration in 1..=n {
				let visited = Arc::new(AtomicUsize::new(0));
				let started = Instant::now();
				let future =
					operation(mode, &root, &opts, Arc::clone(&visited), &mut file, iteration, started);
				let cancelled = if cancel {
					tokio::time::timeout(Duration::from_millis(10), future)
						.await
						.is_err()
				} else {
					future.await;
					false
				};
				let elapsed = started.elapsed().as_secs_f64() * 1000.0;
				record(
					&mut file,
					iteration,
					"dropped",
					cancelled,
					visited.load(Ordering::Relaxed),
					elapsed,
				);
				tokio::time::sleep(Duration::from_millis(50)).await;
				record(
					&mut file,
					iteration,
					"settled",
					cancelled,
					visited.load(Ordering::Relaxed),
					elapsed,
				);
			}
		});
		drop(runtime);
		record(&mut file, n, "shutdown", false, 0, 0.0);
	}
}

fn main() {
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	probe::main();
	#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
	panic!("memory probe requires Linux with glibc");
}
