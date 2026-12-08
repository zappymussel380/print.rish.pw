/**
 * Interactive WebGL preview of an uploaded model. The quote builder imports
 * this module on demand, so three.js (its own chunk) loads only when someone
 * opens a 3D view. Fetches the raw bytes from the model file endpoint and
 * parses them with the format's loader.
 */
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";
import { OBJLoader } from "three/examples/jsm/loaders/OBJLoader.js";
import { ThreeMFLoader } from "three/examples/jsm/loaders/3MFLoader.js";
import { AMFLoader } from "three/examples/jsm/loaders/AMFLoader.js";
import { h, iconEl } from "./dom";

const NEUTRAL = "#d0d4d9";
const NO_WEBGL = "3D preview isn't available in this browser. The image view still works.";

export interface ViewerHandle {
  setWireframe(on: boolean): void;
  setColour(colour: string | null): void;
  dispose(): void;
}

function hasWebGL(): boolean {
  try {
    const canvas = document.createElement("canvas");
    return Boolean(canvas.getContext("webgl2") ?? canvas.getContext("webgl"));
  } catch {
    return false;
  }
}

/** Render the model into `host` (which it fills). Without WebGL, three.js
 *  throws, so that case shows a note instead of taking the page down. */
export function mountViewer(
  host: HTMLElement,
  options: { modelId: string; format: string; wireframe: boolean; colour: string | null },
): ViewerHandle {
  const mount = h("div", { class: "viewer-mount" });
  const overlay = h("div", { class: "viewer-overlay" });
  host.replaceChildren(h("div", { class: "viewer" }, mount, overlay));
  const note = (text: string) => overlay.replaceChildren(text);

  const materials: THREE.MeshStandardMaterial[] = [];
  let wireframe = options.wireframe;
  let colour = options.colour ?? NEUTRAL;
  const handle: ViewerHandle = {
    setWireframe(on) {
      wireframe = on;
      for (const m of materials) m.wireframe = on;
    },
    setColour(next) {
      colour = next ?? NEUTRAL;
      for (const m of materials) m.color.set(colour);
    },
    dispose() {},
  };

  if (!hasWebGL()) {
    note(NO_WEBGL);
    return handle;
  }
  let renderer: THREE.WebGLRenderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  } catch {
    // WebGL looked available but a context still couldn't be made.
    note(NO_WEBGL);
    return handle;
  }
  overlay.replaceChildren(iconEl("loader", "icon-lg spin", 1.65));

  let raf = 0;
  let disposed = false;
  const width = mount.clientWidth || 400;
  const height = mount.clientHeight || 300;
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(45, width / height, 0.1, 5000);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(width, height);
  mount.appendChild(renderer.domElement);

  scene.add(new THREE.AmbientLight(0xffffff, 0.7));
  const key = new THREE.DirectionalLight(0xffffff, 1.1);
  key.position.set(1, 1.4, 1);
  scene.add(key);
  const fill = new THREE.DirectionalLight(0xffffff, 0.4);
  fill.position.set(-1, -0.5, -1);
  scene.add(fill);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;

  const frame = (object: THREE.Object3D) => {
    const box = new THREE.Box3().setFromObject(object);
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    object.position.sub(center);
    const radius = Math.max(size.x, size.y, size.z, 1);
    const dist = radius * 2.4;
    camera.position.set(dist * 0.8, dist * 0.6, dist * 0.9);
    camera.near = radius / 100;
    camera.far = radius * 100;
    camera.updateProjectionMatrix();
    controls.target.set(0, 0, 0);
    controls.update();
  };

  const material = () => {
    const m = new THREE.MeshStandardMaterial({ color: colour, metalness: 0.05, roughness: 0.75, wireframe });
    materials.push(m);
    return m;
  };

  const addGeometry = (geometry: THREE.BufferGeometry) => {
    geometry.computeVertexNormals();
    const mesh = new THREE.Mesh(geometry, material());
    scene.add(mesh);
    frame(mesh);
  };

  const addGroup = (group: THREE.Object3D) => {
    group.traverse((child) => {
      if ((child as THREE.Mesh).isMesh) (child as THREE.Mesh).material = material();
    });
    scene.add(group);
    frame(group);
  };

  const animate = () => {
    if (disposed) return;
    raf = requestAnimationFrame(animate);
    controls.update();
    renderer.render(scene, camera);
  };

  const onResize = () => {
    const w = mount.clientWidth || width;
    const ht = mount.clientHeight || height;
    camera.aspect = w / ht;
    camera.updateProjectionMatrix();
    renderer.setSize(w, ht);
  };
  window.addEventListener("resize", onResize);

  const controller = new AbortController();
  void (async () => {
    try {
      const res = await fetch(`/api/models/${options.modelId}/file`, { signal: controller.signal });
      if (!res.ok) throw new Error(`Could not load model (HTTP ${res.status})`);
      const buffer = await res.arrayBuffer();
      if (disposed) return;
      switch (options.format) {
        case "stl":
          addGeometry(new STLLoader().parse(buffer));
          break;
        case "obj":
          addGroup(new OBJLoader().parse(new TextDecoder().decode(buffer)));
          break;
        case "3mf":
          addGroup(new ThreeMFLoader().parse(buffer));
          break;
        case "amf":
          addGroup(new AMFLoader().parse(buffer));
          break;
        default:
          throw new Error("Unsupported format");
      }
      overlay.replaceChildren();
      animate();
    } catch (err) {
      if (controller.signal.aborted) return;
      note(err instanceof Error ? err.message : "Preview unavailable");
    }
  })();

  handle.dispose = () => {
    disposed = true;
    controller.abort();
    cancelAnimationFrame(raf);
    window.removeEventListener("resize", onResize);
    controls.dispose();
    renderer.dispose();
    scene.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (mesh.geometry) mesh.geometry.dispose();
    });
    for (const m of materials) m.dispose();
    materials.length = 0;
    renderer.domElement.remove();
  };
  return handle;
}
