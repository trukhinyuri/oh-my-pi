/**
 * Pairing and onboarding screens. The pairing link only identifies a one-time pairing on THIS origin; the app
 * never connects anywhere a link names. The server fingerprint from the QR code is pinned before any secret is used.
 */
import { type PairedDevice, type PairingLink, pairDevice } from "@oh-my-pi/pi-coding-agent/council/gateway/client";
import { formatFingerprint } from "@oh-my-pi/pi-coding-agent/council/gateway/protocol";
import { useState } from "react";
import { BrowserAuthenticator } from "./browser-authenticator";

type Phase =
	| { kind: "confirm" }
	| { kind: "working"; note: string }
	| { kind: "sas"; sas: string }
	| { kind: "error"; message: string };

export function PairingScreen(props: {
	link: PairingLink;
	existing: PairedDevice | null;
	onPaired(device: PairedDevice): void;
}) {
	const [name, setName] = useState(props.link.deviceName ?? "Телефон");
	const [replace, setReplace] = useState(false);
	const [phase, setPhase] = useState<Phase>({ kind: "confirm" });
	const origin = window.location.origin;
	const canStart =
		name.trim().length > 0 && (!props.existing || replace) && phase.kind !== "working" && phase.kind !== "sas";

	const start = async () => {
		setPhase({ kind: "working", note: "Подтвердите отпечатком пальца или блокировкой экрана…" });
		try {
			const device = await pairDevice({
				origin,
				link: props.link,
				deviceName: name.trim(),
				authenticator: new BrowserAuthenticator(),
				progress: { onSas: sas => setPhase({ kind: "sas", sas }) },
			});
			props.onPaired(device);
		} catch (error) {
			setPhase({ kind: "error", message: error instanceof Error ? error.message : String(error) });
		}
	};

	return (
		<main className="mobile-screen">
			<h1>Связать телефон с omp council</h1>
			<p>
				Компьютер: <code>{origin}</code>
			</p>
			<p>
				Отпечаток сервера: <code className="fingerprint">{formatFingerprint(props.link.fingerprint)}</code>
				<br />
				Он должен совпадать с отпечатком рядом с QR-кодом на компьютере.
			</p>
			<label className="field">
				Имя устройства
				<input value={name} maxLength={64} onChange={e => setName(e.target.value)} />
			</label>
			{props.existing && (
				<label className="check">
					<input type="checkbox" checked={replace} onChange={e => setReplace(e.target.checked)} />
					Телефон уже связан ({props.existing.endpoints[0]?.origin}). Заменить связь — старая перестанет работать.
				</label>
			)}
			{phase.kind === "working" && <p className="note">{phase.note}</p>}
			{phase.kind === "sas" && (
				<div className="sas">
					<p>Код проверки</p>
					<strong>
						{phase.sas.slice(0, 3)} {phase.sas.slice(3)}
					</strong>
					<p>Сравните с кодом на компьютере и нажмите там «Подтвердить».</p>
				</div>
			)}
			{phase.kind === "error" && <p className="error">Не удалось связать: {phase.message}</p>}
			<button type="button" className="primary" disabled={!canStart} onClick={start}>
				Связать
			</button>
		</main>
	);
}

export function NotPairedScreen() {
	return (
		<main className="mobile-screen">
			<h1>omp council</h1>
			<p>Этот телефон ещё не связан с компьютером.</p>
			<ol>
				<li>На компьютере: omp council → Настройки → Телефон → «Связать телефон».</li>
				<li>Отсканируйте QR-код камерой телефона и откройте ссылку в Chrome.</li>
				<li>Нажмите «Связать», подтвердите отпечатком, сравните код и подтвердите на компьютере.</li>
			</ol>
		</main>
	);
}

export function InsecureScreen() {
	return (
		<main className="mobile-screen">
			<h1>Нужен сертификат компьютера</h1>
			<p>
				Chrome не доверяет сертификату этого компьютера, поэтому вход по отпечатку, уведомления и установка
				приложения недоступны.
			</p>
			<ol>
				<li>
					Скачайте сертификат: <a href="/ca.crt">omp-council-ca.crt</a>.
				</li>
				<li>
					Настройки Android → Безопасность → Шифрование и учётные данные → Установить сертификат → Сертификат ЦС.
				</li>
				<li>Сверьте SHA-256 отпечаток сертификата с отпечатком ЦС на компьютере (Настройки → Телефон).</li>
				<li>Откройте эту страницу заново.</li>
			</ol>
		</main>
	);
}

export function EndpointOffer(props: { offered: string[]; onAccept(): void; onDismiss(): void }) {
	return (
		<div className="banner" role="alert">
			<p>Компьютер сообщает новые адреса подключения:</p>
			<ul>
				{props.offered.map(origin => (
					<li key={origin}>
						<code>{origin}</code>
					</li>
				))}
			</ul>
			<p>Принимайте, только если меняли адреса на компьютере.</p>
			<div className="row">
				<button type="button" onClick={props.onDismiss}>
					Не сейчас
				</button>
				<button type="button" className="primary" onClick={props.onAccept}>
					Принять адреса
				</button>
			</div>
		</div>
	);
}
