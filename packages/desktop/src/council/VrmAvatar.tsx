/** VRM avatar (three.js + @pixiv/three-vrm, MIT): visemes from `call` events, blink, gaze. Loaded lazily. */
import { VRMLoaderPlugin, type VRM, VRMUtils } from "@pixiv/three-vrm";
import type React from "react";
import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import type { VisemeFrame } from "./store";

const VISEMES = ["aa", "ih", "ou", "ee", "oh"] as const;

export interface VrmAvatarProps {
	url: string;
	viseme: VisemeFrame | undefined;
	gaze: { x: number; y: number };
	onMeta?: (meta: { title?: string; licence?: string }) => void;
	onError?: (message: string) => void;
}

export default function VrmAvatar({ url, viseme, gaze, onMeta, onError }: VrmAvatarProps): React.JSX.Element {
	const hostRef = useRef<HTMLDivElement>(null);
	const visemeRef = useRef(viseme);
	const gazeRef = useRef(gaze);
	const [fps, setFps] = useState(0);
	visemeRef.current = viseme;
	gazeRef.current = gaze;

	useEffect(() => {
		const host = hostRef.current;
		if (!host) return;
		let renderer: THREE.WebGLRenderer;
		try {
			renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "high-performance" });
		} catch (err) {
			// No WebGL (driver/GPU process unavailable): the call falls back to the shape avatar.
			onError?.(err instanceof Error ? err.message : String(err));
			return;
		}
		renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
		renderer.outputColorSpace = THREE.SRGBColorSpace;
		host.appendChild(renderer.domElement);
		const scene = new THREE.Scene();
		const camera = new THREE.PerspectiveCamera(24, 1, 0.1, 20);
		camera.position.set(0, 1.42, 1.25);
		camera.lookAt(0, 1.38, 0);
		scene.add(new THREE.AmbientLight(0xffffff, 0.75));
		const key = new THREE.DirectionalLight(0xffffff, 1.4);
		key.position.set(0.5, 1.8, 1.2);
		scene.add(key);
		const lookTarget = new THREE.Object3D();
		scene.add(lookTarget);

		let vrm: VRM | null = null;
		let disposed = false;
		let raf = 0;
		let nextBlink = performance.now() + 2500;
		let blinkUntil = 0;
		let blinks = 0;
		let headY = 1.4;
		const weights: Record<string, number> = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };
		const clock = new THREE.Clock();
		let frames = 0;
		let fpsAt = performance.now();

		const resize = () => {
			const { clientWidth: w, clientHeight: h } = host;
			renderer.setSize(w, h, false);
			camera.aspect = w / Math.max(1, h);
			camera.updateProjectionMatrix();
		};
		const observer = new ResizeObserver(resize);
		observer.observe(host);
		resize();

		const loader = new GLTFLoader();
		loader.register(parser => new VRMLoaderPlugin(parser));
		loader.load(
			url,
			gltf => {
				if (disposed) return;
				const loaded = gltf.userData.vrm as VRM | undefined;
				if (!loaded) {
					onError?.("not a VRM file");
					return;
				}
				VRMUtils.removeUnnecessaryVertices(gltf.scene);
				VRMUtils.combineSkeletons(gltf.scene);
				VRMUtils.rotateVRM0(loaded);
				vrm = loaded;
				scene.add(loaded.scene);
				host.dataset.loaded = "1";
				host.dataset.vrmVersion = loaded.meta.metaVersion;
				if (loaded.lookAt) loaded.lookAt.target = lookTarget;
				// Models ship in T-pose: lower the arms to a relaxed rest pose. VRM 1.0 normalized bones face +Z;
				// VRM 0.x faces -Z in bone space (rotateVRM0 turns the scene), which mirrors the Z rotation sign.
				const bone = (name: Parameters<typeof loaded.humanoid.getNormalizedBoneNode>[0]) =>
					loaded.humanoid.getNormalizedBoneNode(name);
				const sign = loaded.meta.metaVersion === "0" ? -1 : 1;
				const leftArm = bone("leftUpperArm");
				const rightArm = bone("rightUpperArm");
				const leftFore = bone("leftLowerArm");
				const rightFore = bone("rightLowerArm");
				if (leftArm) leftArm.rotation.z = -1.22 * sign;
				if (rightArm) rightArm.rotation.z = 1.22 * sign;
				if (leftFore) leftFore.rotation.z = -0.12 * sign;
				if (rightFore) rightFore.rotation.z = 0.12 * sign;
				loaded.humanoid.update();
				// Portrait framing from the head bone so models of any height are centred.
				loaded.scene.updateMatrixWorld(true);
				const head = bone("head");
				if (head) {
					const p = head.getWorldPosition(new THREE.Vector3());
					headY = p.y + 0.06;
					// Head-and-shoulders: ~0.65 m visible height at the 24° field of view, headroom above the hair.
					camera.position.set(0, headY, 1.5);
					camera.lookAt(0, headY - 0.07, 0);
				}
				const meta = loaded.meta as unknown as Record<string, unknown>;
				const licence =
					typeof meta.licenseUrl === "string"
						? meta.licenseUrl
						: typeof meta.licenseName === "string"
							? meta.licenseName
							: undefined;
				onMeta?.({
					title:
						typeof meta.name === "string" ? meta.name : typeof meta.title === "string" ? meta.title : undefined,
					licence,
				});
			},
			undefined,
			err => onError?.(err instanceof Error ? err.message : String(err)),
		);

		const animate = () => {
			raf = requestAnimationFrame(animate);
			const dt = clock.getDelta();
			const now = performance.now();
			if (vrm) {
				const em = vrm.expressionManager;
				const frame = visemeRef.current;
				const fresh = frame && Date.now() - frame.at < 260 ? frame : undefined;
				let dominant = "sil";
				let dominantWeight = 0.05;
				for (const v of VISEMES) {
					const target = fresh && fresh.shape === v ? fresh.weight : 0;
					weights[v] += (target - weights[v]) * Math.min(1, dt * 18);
					em?.setValue(v, weights[v]);
					if (weights[v] > dominantWeight) {
						dominant = v;
						dominantWeight = weights[v];
					}
				}
				if (now > nextBlink) {
					blinkUntil = now + 140;
					nextBlink = now + 2400 + Math.random() * 3600;
					blinks += 1;
				}
				em?.setValue("blink", now < blinkUntil ? 1 : 0);
				const g = gazeRef.current;
				lookTarget.position.set(g.x * 0.6, headY + g.y * 0.3, 2);
				vrm.update(dt);
				// Observable state for diagnostics and e2e (no React re-render per frame).
				host.dataset.viseme = dominant;
				host.dataset.blinks = String(blinks);
				host.dataset.gaze = `${g.x.toFixed(2)},${g.y.toFixed(2)}`;
			}
			renderer.render(scene, camera);
			frames += 1;
			if (now - fpsAt > 1000) {
				setFps(Math.round((frames * 1000) / (now - fpsAt)));
				frames = 0;
				fpsAt = now;
			}
		};
		animate();

		return () => {
			disposed = true;
			cancelAnimationFrame(raf);
			observer.disconnect();
			if (vrm) VRMUtils.deepDispose(vrm.scene);
			renderer.dispose();
			renderer.domElement.remove();
		};
	}, [url, onMeta, onError]);

	return <div ref={hostRef} style={{ width: "100%", height: "100%" }} data-testid="vrm-avatar" data-fps={fps} />;
}
