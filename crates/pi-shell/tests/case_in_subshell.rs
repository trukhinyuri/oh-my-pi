//! `case` commands inside `( … )` and `$( … )` must run as in bash: the `)`
//! after `esac` closes the subshell, and the `)` ending a pattern does not
//! close the substitution.
#![cfg(unix)]

use pi_shell::{
	cancel::CancelToken,
	shell::{ShellExecuteOptions, execute_shell},
};

async fn run(command: &str, cwd: &std::path::Path) -> (Option<i32>, String) {
	let (tx, rx) = flume::unbounded::<String>();
	let result = execute_shell(
		ShellExecuteOptions {
			command: command.to_string(),
			cwd: Some(cwd.to_string_lossy().into_owned()),
			timeout_ms: Some(30_000),
			..Default::default()
		},
		Some(tx),
		CancelToken::new(None),
	)
	.await
	.expect("shell execution");
	let output: String = rx.drain().collect();
	(result.exit_code, output)
}

#[tokio::test]
async fn case_in_subshell_and_command_substitution_runs() {
	let dir = tempfile::tempdir().expect("tempdir");
	for (command, expected) in [
		("(case x in x) echo y;; esac)", "y\n"),
		("v=$(case x in x) echo z;; esac); echo \"$v\"", "z\n"),
		("echo \"$(case x in x) echo q;; esac)\"", "q\n"),
		("echo $( (case x in x) echo n;; esac) )", "n\n"),
	] {
		let (code, output) = run(command, dir.path()).await;
		assert_eq!(code, Some(0), "{command}: {output}");
		assert_eq!(output, expected, "{command}");
	}
}
