/**
 * main.js — Three.js WebGPU ray tracer entry point
 *
 * Resolution: fixed 720 × 480, centered in the viewport.
 *
 * Environment: bg-ffxiii.jpg is used as the equirectangular environment map.
 * It wraps around the entire scene — missed rays sample it, IBL gather
 * samples it, and reflections/refractions show it.
 *
 * Camera orbit: mouse position rotates the camera around the scene centre in 3D.
 *   • Mouse X → azimuth  (left/right orbit)
 *   • Mouse Y → elevation (up/down orbit)
 *
 * Keyboard controls
 *   S          Toggle hard shadows
 *   F          Toggle Fresnel
 *   G/Shift+G  GI strength ±0.1
 *   C/Shift+C  Caustic strength ±0.1
 *   E/Shift+E  Env map strength ±0.1
 */

import * as THREE from 'three';
import { WebGPURenderer } from 'three/webgpu';
import { RayTracingMaterial } from './public/js/raytracing.js';

// ─── Fixed resolution ─────────────────────────────────────────────────────────
const RT_W = 720;
const RT_H = 480;

// ─── Renderer ─────────────────────────────────────────────────────────────────
const scene  = new THREE.Scene();
const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

const renderer = new WebGPURenderer({ antialias: true });
renderer.setPixelRatio(1);
renderer.setSize(RT_W, RT_H);
document.body.appendChild(renderer.domElement);

const quadGeom = new THREE.PlaneGeometry(2, 2);
const rtMat    = new RayTracingMaterial();

let currentScene = -1;
let mesh         = null;

// ─── Camera orbit state ───────────────────────────────────────────────────────
const orbitTarget = new THREE.Vector3(0, 0.5, 2.5);
const orbitRadius = 6.5;

let orbitAzimuth   =  0.0;
let orbitElevation =  0.12;

const AZ_RANGE = Math.PI * 1.2;
const EL_MIN   = -0.25;
const EL_MAX   =  0.70;

function updateCameraFromOrbit() {
    const x = orbitTarget.x + orbitRadius * Math.sin(orbitAzimuth) * Math.cos(orbitElevation);
    const y = orbitTarget.y + orbitRadius * Math.sin(orbitElevation);
    const z = orbitTarget.z - orbitRadius * Math.cos(orbitAzimuth) * Math.cos(orbitElevation);
    rtMat.updateCamera(new THREE.Vector3(x, y, z), orbitTarget, 52, RT_W / RT_H);
}

// ─── Texture loaders ──────────────────────────────────────────────────────────
const loader = new THREE.TextureLoader();

async function loadEnvMap() {
    try {
        const tex = await loader.loadAsync('res/tex/bg-ffxiii.jpg');
        tex.mapping    = THREE.EquirectangularReflectionMapping;
        tex.colorSpace = THREE.SRGBColorSpace;
        rtMat.setEnvMap(tex);
        console.log('[RT] env map (FFXIII) loaded');
    } catch {
        console.warn('[RT] env map not found — using solid colour fallback');
    }
}

// ─── Scene preset ─────────────────────────────────────────────────────────────

async function buildScene_GlassSphere() {
    rtMat.clearScene();

    const normalMap = await loader.loadAsync('res/tex/normal.png').catch(() => null);

    const mFloor   = { albedo: new THREE.Color(0.95, 0.95, 0.90), reflectance: 0.12, checker: true };
    const mCeiling = { albedo: new THREE.Color(0.80, 0.80, 0.88), reflectance: 0.04 };
    const mWall    = { albedo: new THREE.Color(0.80, 0.80, 0.88), reflectance: 0.04 };
    const mGlass   = { albedo: new THREE.Color(0.92, 0.98, 1.0),  transparency: 0.92, ior: 1.52, type: 2,
                       ...(normalMap ? { normalMap } : {}) };
    const mMirror  = { albedo: new THREE.Color(0.95, 0.92, 0.85), reflectance: 0.92, type: 1 };
    const mRed     = { albedo: new THREE.Color(0.85, 0.08, 0.05), reflectance: 0.06 };
    const mBlue    = { albedo: new THREE.Color(0.10, 0.30, 0.85), reflectance: 0.06 };

    rtMat.addPlane(new THREE.Vector3(0,  1, 0), -1.2, mFloor);
    // rtMat.addPlane(new THREE.Vector3(0, -1, 0),  4.0, mCeiling);
    // rtMat.addPlane(new THREE.Vector3(0,  0, 1),  6.0, mWall);

    rtMat.addSphere(new THREE.Vector3( 0.0, -0.2,  3.0), 1.0, mGlass);
    rtMat.addSphere(new THREE.Vector3(-2.4, -0.5,  2.5), 0.8, mMirror);
    rtMat.addSphere(new THREE.Vector3( 2.4, -0.5,  2.5), 0.8, mRed);
    rtMat.addSphere(new THREE.Vector3( 0.0,  1.8,  4.0), 0.7, mBlue);

    // Directional lights — direction is where the light travels (toward the scene).
    // (−1, −2, 1) → coming from upper-left-front; (1, −1, 0) → upper-right.
    rtMat.addDirLight(new THREE.Vector3(-1, -2,  1).normalize(), new THREE.Color(0.2, 0.225, 0.185), 1.4);
    // rtMat.addDirLight(new THREE.Vector3( 1, -1, -0.5).normalize(), new THREE.Color(0.4, 0.55, 1.0),   0.6);

    updateCameraFromOrbit();
    rtMat.setEnvColor(new THREE.Color(0.06, 0.07, 0.14));
}

// ─── Scene switcher ───────────────────────────────────────────────────────────

async function switchScene(id) {
    if (id === currentScene) return;
    currentScene = id;
    await buildScene_GlassSphere();
    if (mesh) { scene.remove(mesh); mesh.material.dispose(); }
    mesh = new THREE.Mesh(quadGeom, rtMat.createMaterial());
    scene.add(mesh);
    console.log('[RT] scene ready');
}

// ─── Init ─────────────────────────────────────────────────────────────────────

async function init() {
    await renderer.init();
    await loadEnvMap();

    rtMat.setShadows(true);
    rtMat.setFresnel(true);
    rtMat.setGIStrength(0.6);
    rtMat.setCausticStr(1.0);
    rtMat.setEnvStrength(0.55);

    await switchScene(0);
    renderer.setAnimationLoop(animate);
    console.log('[RT] ready');
}

// ─── Render loop ──────────────────────────────────────────────────────────────

function animate() {
    renderer.render(scene, camera);
}

// ─── Mouse — camera orbit ─────────────────────────────────────────────────────

window.addEventListener('mousemove', (e) => {
    const nx =       e.clientX / window.innerWidth;   // 0=left,  1=right
    const ny =       e.clientY / window.innerHeight;  // 0=top,   1=bottom

    orbitAzimuth   = (nx - 0.5) * AZ_RANGE;
    orbitElevation = EL_MAX - ny * (EL_MAX - EL_MIN); // top = high, bottom = low

    updateCameraFromOrbit();
});

// ─── Keyboard ─────────────────────────────────────────────────────────────────

window.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? -0.1 : 0.1;
    switch (e.key) {
        case 's': case 'S':
            rtMat.setShadows(!rtMat.uShadows.value);
            console.log('[RT] shadows:', rtMat.uShadows.value ? 'ON' : 'OFF'); break;
        case 'f': case 'F':
            rtMat.setFresnel(!rtMat.uFresnel.value);
            console.log('[RT] Fresnel:', rtMat.uFresnel.value ? 'ON' : 'OFF'); break;
        case 'g': case 'G':
            rtMat.setGIStrength(Math.max(0, rtMat.uGIStrength.value + step));
            console.log('[RT] GI:', rtMat.uGIStrength.value.toFixed(2)); break;
        case 'c': case 'C':
            rtMat.setCausticStr(Math.max(0, rtMat.uCausticStr.value + step));
            console.log('[RT] caustic:', rtMat.uCausticStr.value.toFixed(2)); break;
        case 'e': case 'E':
            rtMat.setEnvStrength(Math.max(0, rtMat.uEnvStrength.value + step));
            console.log('[RT] env:', rtMat.uEnvStrength.value.toFixed(2)); break;
    }
});

// ─── Start ────────────────────────────────────────────────────────────────────

init();
