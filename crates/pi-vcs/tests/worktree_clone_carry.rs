use std::{
	collections::BTreeMap,
	fs,
	path::{Path, PathBuf},
	process::Command,
};

use pi_vcs::{
	git::GitRepo,
	types::{WorktreeAddOptions, WorktreeClone},
};
use tempfile::TempDir;

fn git(dir: &Path, args: &[&str]) -> String {
	let output = Command::new("git")
		.arg("-C")
		.arg(dir)
		.args(args)
		.output()
		.unwrap();
	assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
	String::from_utf8(output.stdout)
		.unwrap()
		.trim_end()
		.to_owned()
}

fn write(root: &Path, relative: &str, contents: &str) {
	let path = root.join(relative);
	fs::create_dir_all(path.parent().unwrap()).unwrap();
	fs::write(path, contents).unwrap();
}

fn snapshot(root: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
	fn visit(root: &Path, dir: &Path, files: &mut BTreeMap<PathBuf, Vec<u8>>) {
		for entry in fs::read_dir(dir).unwrap() {
			let entry = entry.unwrap();
			if entry.file_name() == ".git" {
				continue;
			}
			let path = entry.path();
			let kind = entry.file_type().unwrap();
			if kind.is_dir() {
				visit(root, &path, files);
			} else {
				let bytes = if kind.is_symlink() {
					fs::read_link(&path)
						.unwrap()
						.as_os_str()
						.as_encoded_bytes()
						.to_vec()
				} else {
					fs::read(&path).unwrap()
				};
				files.insert(path.strip_prefix(root).unwrap().to_path_buf(), bytes);
			}
		}
	}
	let mut files = BTreeMap::new();
	visit(root, root, &mut files);
	files
}

fn fixture() -> (TempDir, PathBuf, GitRepo) {
	let temp = if let Some(target) = option_env!("CARGO_TARGET_TMPDIR") {
		let _ = fs::create_dir_all(target);
		tempfile::tempdir_in(target).unwrap_or_else(|_| tempfile::tempdir().unwrap())
	} else {
		tempfile::tempdir().unwrap()
	};
	let source = temp.path().join("source");
	fs::create_dir(&source).unwrap();
	git(&source, &["init", "-q", "-b", "main"]);
	for (key, value) in [
		("user.name", "Test"),
		("user.email", "test@example.com"),
		("commit.gpgsign", "false"),
		("core.autocrlf", "false"),
		("core.excludesFile", ".git/no-global-excludes"),
		("core.hooksPath", ".git/hooks"),
	] {
		git(&source, &["config", key, value]);
	}
	write(&source, "a.txt", "tracked\n");
	write(&source, ".gitignore", "node_modules/\n");
	git(&source, &["add", "."]);
	git(&source, &["commit", "-qm", "base"]);
	write(&source, "node_modules/pkg/index.js", "relocatable cache\n");
	let repo = GitRepo::require(&source).unwrap();
	(temp, source, repo)
}

fn clone_works_on(root: &Path) -> bool {
	let source = root.join("clone-probe-source");
	let target = root.join("clone-probe-target");
	write(&source, "file", "probe\n");
	let works = pi_iso::clone_candidates(None).into_iter().any(|kind| {
		let _ = fs::remove_dir_all(&target);
		pi_iso::backend(kind)
			.clone_tree(&source, &target, &[])
			.is_ok()
	});
	fs::remove_dir_all(source).unwrap();
	let _ = fs::remove_dir_all(target);
	works
}

#[test]
fn clone_excludes_self_ignored_environments_and_nested_cmake_caches() {
	let (temp, source, repo) = fixture();
	if !clone_works_on(temp.path()) {
		eprintln!("SKIP: no working clone backend on this filesystem");
		return;
	}
	let environments = [".venv", ".venv-wt", "custom-python", "apps/api/environment"];
	let script = format!("#!{}/.venv/bin/python\n", source.display());
	for dir in environments {
		write(&source, &format!("{dir}/.gitignore"), "*\n");
		write(&source, &format!("{dir}/pyvenv.cfg"), "home = /source/python\n");
		write(&source, &format!("{dir}/bin/pytest"), &script);
	}
	for dir in ["build", "apps/native/build"] {
		write(&source, &format!("{dir}/.gitignore"), "*\n");
		write(
			&source,
			&format!("{dir}/CMakeCache.txt"),
			&format!("CMAKE_HOME_DIRECTORY:INTERNAL={}\n", source.display()),
		);
		write(&source, &format!("{dir}/artifact"), "source-only build\n");
	}
	let source_before = snapshot(&source);
	let target = temp.path().join("target");
	let result = repo
		.worktree_add(&target, "HEAD", WorktreeAddOptions {
			detach:       true,
			clone:        WorktreeClone::Auto,
			keep_changes: false,
		})
		.unwrap();
	assert!(result.cloned_with.is_some(), "{:?}", result.clone_error);
	for dir in environments
		.into_iter()
		.chain(["build", "apps/native/build"])
	{
		assert!(!target.join(dir).exists(), "nonrelocatable directory {dir} was carried");
	}
	assert_eq!(fs::read_to_string(source.join(".venv/bin/pytest")).unwrap(), script);
	assert_eq!(
		fs::read_to_string(target.join("node_modules/pkg/index.js")).unwrap(),
		"relocatable cache\n"
	);
	assert_eq!(git(&target, &["status", "--porcelain", "--untracked-files=all"]), "");
	assert_eq!(snapshot(&source), source_before, "source files changed during clone reconciliation");
}

#[test]
fn clone_exclusion_keeps_tracked_data_and_keep_changes_state() {
	for keep_changes in [false, true] {
		let (temp, source, repo) = fixture();
		if !clone_works_on(temp.path()) {
			eprintln!("SKIP: no working clone backend on this filesystem");
			return;
		}
		write(&source, "tooling/pyvenv.cfg", "tracked configuration\n");
		write(&source, "tooling/config.txt", "committed\n");
		git(&source, &["add", "tooling"]);
		git(&source, &["commit", "-qm", "track environment data"]);
		write(&source, "tooling/.gitignore", "*\n");
		write(&source, "tooling/bin/pytest", "#!/source/python\n");
		write(&source, "tooling/config.txt", "staged\n");
		git(&source, &["add", "tooling/config.txt"]);
		write(&source, "tooling/config.txt", "staged then edited\n");
		let source_before = snapshot(&source);
		let target = temp.path().join("target");
		let result = repo
			.worktree_add(&target, "HEAD", WorktreeAddOptions {
				detach: true,
				clone: WorktreeClone::Auto,
				keep_changes,
			})
			.unwrap();
		assert!(result.cloned_with.is_some(), "{:?}", result.clone_error);
		assert!(!target.join("tooling/bin/pytest").exists(), "source-bound script was carried");
		assert_eq!(
			fs::read_to_string(target.join("tooling/pyvenv.cfg")).unwrap(),
			"tracked configuration\n"
		);
		assert_eq!(
			fs::read_to_string(target.join("tooling/config.txt")).unwrap(),
			if keep_changes {
				"staged then edited\n"
			} else {
				"committed\n"
			}
		);
		assert_eq!(
			git(&target, &["show", ":tooling/config.txt"]),
			if keep_changes { "staged" } else { "committed" }
		);
		assert_eq!(
			fs::read_to_string(source.join("tooling/bin/pytest")).unwrap(),
			"#!/source/python\n"
		);
		assert_eq!(
			snapshot(&source),
			source_before,
			"source files changed during clone reconciliation"
		);
	}
}

#[test]
fn clone_disabled_or_unavailable_uses_an_ordinary_checkout() {
	for clone in [WorktreeClone::Off, WorktreeClone::Auto] {
		let (temp, source, repo) = fixture();
		write(&source, ".venv/.gitignore", "*\n");
		write(&source, ".venv/pyvenv.cfg", "home = /source/python\n");
		if clone == WorktreeClone::Auto {
			fs::remove_file(source.join(".git/index")).unwrap();
		}
		let source_before = snapshot(&source);
		let target = temp.path().join("target");
		let result = repo
			.worktree_add(&target, "HEAD", WorktreeAddOptions {
				detach: true,
				clone,
				keep_changes: false,
			})
			.unwrap();
		assert!(result.cloned_with.is_none());
		assert_eq!(fs::read_to_string(target.join("a.txt")).unwrap(), "tracked\n");
		assert!(!target.join(".venv").exists());
		assert!(!target.join("node_modules").exists());
		assert_eq!(git(&target, &["status", "--porcelain"]), "");
		assert_eq!(snapshot(&source), source_before);
	}
}

#[test]
fn clone_reconciles_carried_paths_using_target_ignore_rules() {
	let (temp, source, repo) = fixture();
	if !clone_works_on(temp.path()) {
		eprintln!("SKIP: no working clone backend on this filesystem");
		return;
	}
	write(&source, ".gitignore", "node_modules/\ntarget-only/\n");
	write(&source, "apps/.gitignore", "cache/\ntarget-only/\n");
	write(&source, "prompt-exports/tracked.txt", "target-tracked\n");
	git(&source, &["add", "."]);
	git(&source, &["commit", "-qm", "target ignore rules"]);
	let target_commit = git(&source, &["rev-parse", "HEAD"]);
	write(&source, ".gitignore", "node_modules/\nprompt-exports/\n");
	write(&source, "apps/.gitignore", "cache/\nsource-only/\n");
	git(&source, &["rm", "-q", "prompt-exports/tracked.txt"]);
	git(&source, &["add", "."]);
	git(&source, &["commit", "-qm", "source ignore rules"]);
	write(&source, "prompt-exports/tracked.txt", "source-ignored collision\n");
	write(&source, "prompt-exports/note with spaces.md", "source-only ignored\n");
	write(&source, "target-only/note with spaces.md", "target-only ignored\n");
	write(&source, "apps/source-only/note.txt", "nested source-only ignored\n");
	write(&source, "apps/target-only/note.txt", "nested target-only ignored\n");
	write(&source, "apps/cache/blob", "ignored at both commits\n");
	let source_before = snapshot(&source);
	let target = temp.path().join("target");
	let result = repo
		.worktree_add(&target, &target_commit, WorktreeAddOptions {
			detach:       true,
			clone:        WorktreeClone::Auto,
			keep_changes: false,
		})
		.unwrap();
	assert!(result.cloned_with.is_some(), "{:?}", result.clone_error);
	assert!(!target.join("prompt-exports/note with spaces.md").exists());
	assert!(!target.join("apps/source-only").exists());
	for (relative, contents) in [
		("prompt-exports/tracked.txt", "target-tracked\n"),
		("target-only/note with spaces.md", "target-only ignored\n"),
		("apps/target-only/note.txt", "nested target-only ignored\n"),
		("apps/cache/blob", "ignored at both commits\n"),
		("node_modules/pkg/index.js", "relocatable cache\n"),
	] {
		assert_eq!(fs::read_to_string(target.join(relative)).unwrap(), contents, "{relative}");
	}
	assert_eq!(git(&target, &["status", "--porcelain", "--untracked-files=all"]), "");
	assert_eq!(snapshot(&source), source_before, "target cleanup changed source files");
}

#[test]
fn clone_target_cleanup_does_not_discard_keep_changes() {
	let (temp, source, repo) = fixture();
	if !clone_works_on(temp.path()) {
		eprintln!("SKIP: no working clone backend on this filesystem");
		return;
	}
	write(&source, "a.txt", "staged\n");
	git(&source, &["add", "a.txt"]);
	write(&source, "a.txt", "staged then edited\n");
	write(&source, "notes/live note.txt", "untracked work\n");
	let source_before = snapshot(&source);
	let source_status = git(&source, &["status", "--porcelain", "--untracked-files=all"]);
	let target = temp.path().join("target");
	let result = repo
		.worktree_add(&target, "HEAD", WorktreeAddOptions {
			detach:       true,
			clone:        WorktreeClone::Auto,
			keep_changes: true,
		})
		.unwrap();
	assert!(result.cloned_with.is_some(), "{:?}", result.clone_error);
	assert_eq!(snapshot(&target), source_before);
	assert_eq!(git(&target, &["status", "--porcelain", "--untracked-files=all"]), source_status);
	assert_eq!(snapshot(&source), source_before);
}

#[cfg(unix)]
#[test]
fn clone_target_cleanup_skips_nested_repositories_and_unlinks_only_symlinks() {
	let (temp, source, repo) = fixture();
	if !clone_works_on(temp.path()) {
		eprintln!("SKIP: no working clone backend on this filesystem");
		return;
	}
	let target_commit = git(&source, &["rev-parse", "HEAD"]);
	write(&source, ".gitignore", "node_modules/\nlinks/\nrepositories/\n");
	git(&source, &["add", ".gitignore"]);
	git(&source, &["commit", "-qm", "ignore source-only containers"]);
	let outside = temp.path().join("outside");
	write(&outside, "pyvenv.cfg", "external environment\n");
	write(&outside, "precious.txt", "must not change\n");
	let nested = source.join("repositories/nested");
	fs::create_dir_all(&nested).unwrap();
	git(&nested, &["init", "-q", "-b", "main"]);
	write(&nested, "data.txt", "nested repository data\n");
	git(&nested, &["add", "."]);
	git(&nested, &[
		"-c",
		"user.name=Test",
		"-c",
		"user.email=test@example.com",
		"-c",
		"commit.gpgsign=false",
		"commit",
		"-qm",
		"nested data",
	]);
	fs::create_dir(source.join("links")).unwrap();
	std::os::unix::fs::symlink(&outside, source.join("links/external")).unwrap();
	let source_before = snapshot(&source);
	let outside_before = snapshot(&outside);
	let target = temp.path().join("target");
	let result = repo
		.worktree_add(&target, &target_commit, WorktreeAddOptions {
			detach:       true,
			clone:        WorktreeClone::Auto,
			keep_changes: false,
		})
		.unwrap();
	assert!(result.cloned_with.is_some(), "{:?}", result.clone_error);
	assert!(!target.join("repositories/nested").exists(), "nested repository was carried");
	assert!(!target.join("links").exists(), "source-only symlink was not unlinked");
	assert_eq!(snapshot(&outside), outside_before, "cleanup followed a symlink outside the clone");
	assert_eq!(snapshot(&source), source_before);
}

#[test]
fn clone_inside_source_skips_linked_worktrees_and_keeps_root_artifacts() {
	let (temp, source, repo) = fixture();
	if !clone_works_on(temp.path()) {
		eprintln!("SKIP: no working clone backend on this filesystem");
		return;
	}
	write(&source, ".gitignore", ".worktrees/\nnode_modules/\n");
	git(&source, &["add", ".gitignore"]);
	git(&source, &["commit", "-qm", "ignore worktrees"]);
	git(&source, &["branch", "base"]);
	for name in ["one", "two"] {
		let relative = format!(".worktrees/{name}");
		git(&source, &["worktree", "add", "-q", &relative, "-b", &format!("nested-{name}"), "base"]);
		write(&source, &format!("{relative}/node_modules/pkg/index.js"), "nested artifact\n");
	}
	git(&source, &["branch", "feat", "base"]);

	let target = source.join(".worktrees/new");
	let result = repo
		.worktree_add(&target, "feat", WorktreeAddOptions {
			detach:       false,
			clone:        WorktreeClone::Auto,
			keep_changes: false,
		})
		.unwrap();

	assert!(result.cloned_with.is_some(), "{:?}", result.clone_error);
	assert_eq!(
		fs::read_to_string(target.join("node_modules/pkg/index.js")).unwrap(),
		"relocatable cache\n"
	);
	assert!(!target.join(".worktrees/one").exists());
	assert!(!target.join(".worktrees/two").exists());
	assert!(!target.join(".worktrees/new").exists(), "clone recursively copied its own destination");
	assert!(target.join(".git").is_file());
	let git_dir = PathBuf::from(git(&target, &["rev-parse", "--absolute-git-dir"]));
	assert!(
		git_dir.starts_with(source.join(".git/worktrees")),
		"unexpected git dir {}",
		git_dir.display()
	);
	let listed = git(&source, &["worktree", "list", "--porcelain"]);
	assert!(
		listed
			.lines()
			.any(|line| line == format!("worktree {}", target.display()))
	);
	for name in ["one", "two"] {
		assert!(source.join(format!(".worktrees/{name}/.git")).is_file());
		assert!(
			source
				.join(format!(".worktrees/{name}/node_modules/pkg/index.js"))
				.is_file()
		);
	}
}

#[test]
fn clone_preserves_initialized_submodule_with_clean_status() {
	for keep_changes in [false, true] {
		let (temp, source, repo) = fixture();
		if !clone_works_on(temp.path()) {
			eprintln!("SKIP: no working clone backend on this filesystem");
			return;
		}
		let sub = temp.path().join("sub-repo");
		fs::create_dir_all(&sub).unwrap();
		git(&sub, &["init", "-q", "-b", "main"]);
		git(&sub, &["config", "user.name", "Test"]);
		git(&sub, &["config", "user.email", "test@example.com"]);
		git(&sub, &["config", "commit.gpgsign", "false"]);
		write(&sub, "sub-file.txt", "sub content\n");
		git(&sub, &["add", "."]);
		git(&sub, &["commit", "-qm", "sub base"]);

		git(&source, &[
			"-c",
			"protocol.file.allow=always",
			"submodule",
			"-q",
			"add",
			sub.to_str().unwrap(),
			"my-submodule",
		]);
		git(&source, &["commit", "-qm", "add submodule"]);

		let target = temp.path().join(format!("target-{keep_changes}"));
		let result = repo
			.worktree_add(&target, "HEAD", WorktreeAddOptions {
				detach:       true,
				clone:        WorktreeClone::Auto,
				keep_changes,
			})
			.unwrap();

		assert!(result.cloned_with.is_some(), "{:?}", result.clone_error);
		assert!(target.join("my-submodule").is_dir(), "submodule directory was pruned");
		assert_eq!(
			git(&target, &["status", "--porcelain", "--untracked-files=all"]),
			"",
			"cloned worktree with submodule must have clean git status"
		);
	}
}

fn submodule_clone_fixture(nested: bool) -> Option<(TempDir, PathBuf, PathBuf)> {
	let (temp, source, repo) = fixture();
	if !clone_works_on(temp.path()) {
		eprintln!("SKIP: no working clone backend on this filesystem");
		return None;
	}
	let module = temp.path().join("module");
	fs::create_dir(&module).unwrap();
	git(&module, &["init", "-q", "-b", "main"]);
	git(&module, &["config", "user.name", "Test"]);
	git(&module, &["config", "user.email", "test@example.com"]);
	git(&module, &["config", "commit.gpgsign", "false"]);
	write(&module, "file", "module\n");
	git(&module, &["add", "."]);
	git(&module, &["commit", "-qm", "module"]);
	if nested {
		git(&module, &[
			"-c", "protocol.file.allow=always", "submodule", "add",
			source.to_str().unwrap(), "inner",
		]);
		git(&module, &["commit", "-qam", "nested module"]);
	}
	git(&source, &[
		"-c", "protocol.file.allow=always", "submodule", "add",
		module.to_str().unwrap(), "sub",
	]);
	git(&source, &["commit", "-qam", "submodule"]);
	git(&source, &[
		"-c", "protocol.file.allow=always", "submodule", "update", "--init", "--recursive",
	]);
	let target = temp.path().join("target");
	let result = repo.worktree_add(&target, "HEAD", WorktreeAddOptions {
		detach: true,
		clone: WorktreeClone::Auto,
		keep_changes: false,
	}).unwrap();
	assert!(result.cloned_with.is_some(), "{:?}", result.clone_error);
	Some((temp, source, target))
}

#[test]
fn clone_uninitializes_nested_submodules() {
	let Some((_temp, source, target)) = submodule_clone_fixture(true) else { return };
	assert!(source.join("sub/inner/.git").is_file());
	git(&target, &["submodule", "status", "--recursive"]);
	assert_eq!(git(&target, &["status", "--porcelain"]), "");
	assert_eq!(fs::read_dir(target.join("sub")).unwrap().count(), 0);
}

#[test]
fn clone_submodule_source_dirt_does_not_leak() {
	let Some((_temp, source, target)) = submodule_clone_fixture(false) else { return };
	write(&source, "sub/file", "source-only edit\n");
	assert!(!git(&source, &["status", "--porcelain"]).is_empty());
	assert_eq!(git(&target, &["status", "--porcelain"]), "");
	assert_eq!(fs::read_dir(target.join("sub")).unwrap().count(), 0);
}

#[test]
fn clone_submodule_does_not_share_source_worktree() {
	let Some((_temp, source, target)) = submodule_clone_fixture(false) else { return };
	assert_eq!(
		PathBuf::from(git(&target.join("sub"), &["rev-parse", "--show-toplevel"])),
		fs::canonicalize(&target).unwrap(),
	);
	write(&target, "sub/file", "target-only edit\n");
	assert_eq!(fs::read_to_string(source.join("sub/file")).unwrap(), "module\n");
	assert_eq!(git(&source, &["status", "--porcelain"]), "");
	git(&target, &["submodule", "status", "--recursive"]);
}
