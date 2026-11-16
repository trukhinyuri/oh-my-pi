/** Encrypted council archive export (passphrase ≥ 12, confirmation, strength hint; shows path + SHA-256) and import
 * (council archive with passphrase, or ChatGPT/Claude exports into chosen personas; shows warnings). */
import type React from "react";
import { useMemo, useState } from "react";
import { errorText, useCouncilState, useUi } from "./context";
import { useI18n } from "./i18n";
import { IconCopy, IconLock } from "./icons";

export const MIN_PASSPHRASE_CHARS = 12;

/** Mirrors the daemon's assertStrongPassphrase (length in code points, ≥ 4 distinct characters) plus a strength band. */
export function passphraseStrength(passphrase: string): {
	ok: boolean;
	score: 0 | 1 | 2 | 3;
	reason?: "short" | "repetitive";
} {
	const chars = [...passphrase];
	if (chars.length < MIN_PASSPHRASE_CHARS) return { ok: false, score: 0, reason: "short" };
	if (new Set(chars).size < 4) return { ok: false, score: 0, reason: "repetitive" };
	const classes = [/\p{Ll}/u, /\p{Lu}/u, /\p{N}/u, /[^\p{L}\p{N}]/u].filter(re => re.test(passphrase)).length;
	const score =
		chars.length >= 20 || (chars.length >= 16 && classes >= 3) ? 3 : classes >= 3 || chars.length >= 16 ? 2 : 1;
	return { ok: true, score };
}

function Modal({
	title,
	onClose,
	children,
	testId,
}: {
	title: string;
	onClose: () => void;
	children: React.ReactNode;
	testId: string;
}): React.JSX.Element {
	return (
		<div
			className="c-scrim"
			role="presentation"
			onMouseDown={e => {
				if (e.target === e.currentTarget) onClose();
			}}
			onKeyDown={e => e.key === "Escape" && onClose()}
		>
			<div
				className="c-modal"
				role="dialog"
				aria-modal="true"
				aria-labelledby={`${testId}-title`}
				data-testid={testId}
			>
				<h2 id={`${testId}-title`} className="c-row">
					<IconLock size={18} /> {title}
				</h2>
				{children}
			</div>
		</div>
	);
}

export function ExportDialog({ onClose }: { onClose: () => void }): React.JSX.Element {
	const { client, store } = useUi();
	const { t } = useI18n();
	const [passphrase, setPassphrase] = useState("");
	const [confirm, setConfirm] = useState("");
	const [busy, setBusy] = useState(false);
	const [result, setResult] = useState<{ path: string; bytes: number; sha256: string } | null>(null);
	const strength = passphraseStrength(passphrase);
	const matches = passphrase === confirm;
	const levels = [
		t("archive.strength.weak"),
		t("archive.strength.fair"),
		t("archive.strength.good"),
		t("archive.strength.strong"),
	];

	const submit = async () => {
		if (!client.presenceWithFile) return;
		setBusy(true);
		try {
			const res = await client.presenceWithFile("council.memory.export", { passphrase }, t("archive.export.title"));
			if ("path" in res) {
				setResult(res);
				setPassphrase("");
				setConfirm("");
			}
		} catch (err) {
			store.toast(errorText(err, t), "error");
		} finally {
			setBusy(false);
		}
	};

	return (
		<Modal title={t("archive.export.title")} onClose={onClose} testId="export-dialog">
			{result ? (
				<div className="c-card" data-testid="export-result" style={{ marginTop: 0 }}>
					<strong>{t("archive.export.done")}</strong>
					<span className="c-label">{t("archive.path")}</span>
					<code style={{ wordBreak: "break-all" }}>{result.path}</code>
					<span className="c-label">SHA-256</span>
					<div className="c-row">
						<code style={{ wordBreak: "break-all", fontSize: 12 }} data-testid="export-sha256">
							{result.sha256}
						</code>
						<button
							type="button"
							className="c-icon-btn"
							aria-label={t("common.copy")}
							onClick={() => {
								void navigator.clipboard.writeText(result.sha256);
								store.toast(t("common.copied"), "success");
							}}
						>
							<IconCopy size={16} />
						</button>
					</div>
					<span className="c-hint">
						{t("archive.export.size", { kb: Math.max(1, Math.round(result.bytes / 1024)) })}
					</span>
					<span className="c-hint">{t("archive.export.keep")}</span>
					<div className="c-row">
						<span className="c-spacer" />
						<button type="button" className="c-btn c-btn-primary" onClick={onClose}>
							{t("common.close")}
						</button>
					</div>
				</div>
			) : (
				<form
					onSubmit={e => {
						e.preventDefault();
						if (strength.ok && matches) void submit();
					}}
				>
					<p className="c-hint">{t("archive.export.lead")}</p>
					<div className="c-field">
						<label htmlFor="c-archive-pass">{t("archive.passphrase")}</label>
						<input
							id="c-archive-pass"
							className="c-input"
							type="password"
							autoComplete="new-password"
							value={passphrase}
							onChange={e => setPassphrase(e.target.value)}
							aria-describedby="c-archive-strength"
							autoFocus
						/>
						<div className="c-meter" aria-hidden="true">
							<div
								style={{
									width: `${(strength.score / 3) * 100}%`,
									background: strength.ok ? undefined : "var(--c-danger)",
								}}
							/>
						</div>
						<span id="c-archive-strength" className="c-hint" data-testid="passphrase-strength">
							{passphrase.length === 0
								? t("archive.strength.rule", { n: MIN_PASSPHRASE_CHARS })
								: strength.reason === "short"
									? t("archive.strength.short", { n: MIN_PASSPHRASE_CHARS, have: [...passphrase].length })
									: strength.reason === "repetitive"
										? t("archive.strength.repetitive")
										: levels[strength.score]}
						</span>
					</div>
					<div className="c-field">
						<label htmlFor="c-archive-confirm">{t("archive.confirm")}</label>
						<input
							id="c-archive-confirm"
							className="c-input"
							type="password"
							autoComplete="new-password"
							value={confirm}
							onChange={e => setConfirm(e.target.value)}
						/>
						{confirm.length > 0 && !matches && <span className="c-hint">{t("archive.mismatch")}</span>}
					</div>
					<div className="c-row">
						<span className="c-spacer" />
						<button type="button" className="c-btn" onClick={onClose}>
							{t("common.cancel")}
						</button>
						<button
							type="submit"
							className="c-btn c-btn-primary"
							disabled={!strength.ok || !matches || busy}
							data-testid="export-submit"
						>
							{busy ? t("common.loading") : t("archive.export.submit")}
						</button>
					</div>
				</form>
			)}
		</Modal>
	);
}

type ImportSource = "council" | "chatgpt" | "claude";

export function ImportDialog({
	onClose,
	onImported,
}: {
	onClose: () => void;
	onImported: () => void;
}): React.JSX.Element {
	const { client, store } = useUi();
	const { t } = useI18n();
	const allPersonas = useCouncilState(s => s.personas);
	const personas = useMemo(() => allPersonas.filter(p => !p.hidden), [allPersonas]);
	const primary = personas.find(p => p.primary) ?? personas[0];
	const [source, setSource] = useState<ImportSource>("council");
	const [passphrase, setPassphrase] = useState("");
	const [targets, setTargets] = useState<string[]>(primary ? [primary.id] : []);
	const [busy, setBusy] = useState(false);
	const [result, setResult] = useState<{ imported: number; warnings: string[] } | null>(null);
	const ready = source === "council" ? [...passphrase].length >= MIN_PASSPHRASE_CHARS : targets.length > 0;

	const submit = async () => {
		if (!client.presenceWithFile) return;
		setBusy(true);
		try {
			const params = source === "council" ? { source, passphrase } : { source, personaIds: targets };
			const res = await client.presenceWithFile("council.memory.import", params, t("archive.import.title"));
			if ("imported" in res) {
				setResult(res);
				setPassphrase("");
				onImported();
			}
		} catch (err) {
			store.toast(errorText(err, t), "error");
		} finally {
			setBusy(false);
		}
	};

	return (
		<Modal title={t("archive.import.title")} onClose={onClose} testId="import-dialog">
			{result ? (
				<div className="c-card" data-testid="import-result" style={{ marginTop: 0 }}>
					<strong>{t("memory.imported", { n: result.imported })}</strong>
					{result.warnings.length > 0 && (
						<>
							<span className="c-label">{t("archive.import.warnings")}</span>
							<ul style={{ margin: 0, paddingLeft: 18 }} data-testid="import-warnings">
								{result.warnings.map(w => (
									<li key={w} className="c-hint">
										{w}
									</li>
								))}
							</ul>
						</>
					)}
					<div className="c-row">
						<span className="c-spacer" />
						<button type="button" className="c-btn c-btn-primary" onClick={onClose}>
							{t("common.close")}
						</button>
					</div>
				</div>
			) : (
				<form
					onSubmit={e => {
						e.preventDefault();
						if (ready) void submit();
					}}
				>
					<div className="c-field">
						<span className="c-label" id="c-import-source">
							{t("archive.import.source")}
						</span>
						<div className="c-segmented" role="radiogroup" aria-labelledby="c-import-source">
							{(["council", "chatgpt", "claude"] as const).map(s => (
								<button
									key={s}
									type="button"
									role="radio"
									aria-checked={source === s}
									onClick={() => setSource(s)}
									data-testid={`import-source-${s}`}
								>
									{t(`archive.import.source.${s}`)}
								</button>
							))}
						</div>
					</div>
					{source === "council" ? (
						<div className="c-field">
							<label htmlFor="c-import-pass">{t("archive.passphrase")}</label>
							<input
								id="c-import-pass"
								className="c-input"
								type="password"
								autoComplete="current-password"
								value={passphrase}
								onChange={e => setPassphrase(e.target.value)}
							/>
							<span className="c-hint">{t("archive.import.councilHint")}</span>
						</div>
					) : (
						<fieldset className="c-field" style={{ border: "none", padding: 0 }}>
							<legend className="c-label">{t("archive.import.personas")}</legend>
							<span className="c-hint">{t("archive.import.externalHint")}</span>
							{personas.map(p => (
								<label key={p.id} className="c-menu-item">
									<input
										type="checkbox"
										checked={targets.includes(p.id)}
										onChange={() =>
											setTargets(list =>
												list.includes(p.id) ? list.filter(x => x !== p.id) : [...list, p.id],
											)
										}
									/>
									{p.name}
									{p.primary && <span className="c-hint">· {t("archive.import.primary")}</span>}
								</label>
							))}
						</fieldset>
					)}
					<div className="c-row">
						<span className="c-spacer" />
						<button type="button" className="c-btn" onClick={onClose}>
							{t("common.cancel")}
						</button>
						<button
							type="submit"
							className="c-btn c-btn-primary"
							disabled={!ready || busy}
							data-testid="import-submit"
						>
							{busy ? t("common.loading") : t("archive.import.submit")}
						</button>
					</div>
				</form>
			)}
		</Modal>
	);
}
