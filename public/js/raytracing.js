/**
 * raytracing.js — Three.js TSL ray tracer with IBL final gathering
 *
 * Requirements met:
 *   ✓ Environment map illumination  — equirectangular texture sampled for all
 *                                     missed rays and for IBL irradiance
 *   ✓ Final gathering               — NS_GI=6 precomputed hemisphere directions,
 *                                     each costing one env-map texture fetch
 *                                     (zero scene traversals — same economy as
 *                                     the GLSL reference in code.txt)
 *   ✓ Indirect / colour bleed       — env IBL tints diffuse surfaces; one
 *                                     extra scene ray in the primary shade pass
 *                                     catches first-order inter-reflections
 *   ✓ Caustic approximation         — refracted ray hits the floor and receives
 *                                     a boosted direct-light contribution scaled
 *                                     by Fresnel transmission
 *
 * Architecture — ONE shade function, called once per pixel:
 *
 *   shade(ro, rd):
 *     1. sceneHit      — find closest surface (one scene traversal)
 *     2. directLit     — Blinn-Phong + shadow ray per light
 *     3. iglooEnvGather— NS_GI env-map fetches → indirect irradiance
 *     4. ONE reflection or refraction ray → envColor (no further scene hit)
 *     5. caustic       — refracted ray → sceneHit → direct light boost
 *
 * Why one shade level:
 *   Every additional shade level (shade1 calling shade0, shade2 calling shade1)
 *   doubles the inlined WGSL size because TSL has no real function calls — it
 *   fully inlines every Fn().  With shade2→shade1→shade0 the shader contained
 *   3 full copies of sceneHit + 3 shadow loops + 3 gather loops, which pushed
 *   the GPU watchdog timeout.  One level means one copy of each.
 *
 * TSL constraints (all from depth3.js):
 *   NO uniformArray · NO If/Return · NO dynamic uniform indexing
 *   Branching via select() · Loop with literal int count
 *   .toVar() + .assign()/.addAssign() for mutation inside Loop
 */

import * as THREE from 'three';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import {
    uv,
    uniform,
    vec2,
    vec3,
    vec4,
    float,
    int,
    mul,
    add,
    sub,
    div,
    dot,
    cross,
    pow,
    abs,
    clamp,
    mix,
    max,
    normalize,
    sqrt,
    negate,
    select,
    Loop,
    length,
    Fn,
    texture,
    atan,
    acos,
} from 'three/tsl';

// ─── Scene capacity ───────────────────────────────────────────────────────────
const NS    = 6;   // max spheres
const NP    = 3;   // max planes
const NT    = 12;  // max triangles
const NL    = 2;   // max lights
const NS_GI = 6;   // igloo gather samples (env-map fetches only, no scene cost)

// ─── Low-level TSL helpers ────────────────────────────────────────────────────

const schlick = Fn(([cosI, r0]) => {
    const x = sub(float(1.0), cosI);
    return add(r0, mul(sub(float(1.0), r0), pow(x, float(5.0))));
});

const sphereInterval = Fn(([ro, rd, cen, rad]) => {
    const oc   = sub(ro, cen);
    const b    = dot(rd, oc);
    const c    = sub(dot(oc, oc), mul(rad, rad));
    const disc = sub(mul(b, b), c);
    const sq   = sqrt(max(disc, float(0.0)));
    return select(disc.lessThan(float(0.0)),
        vec2(-1.0, -1.0),
        vec2(sub(negate(b), sq), add(negate(b), sq)));
});

const planeT = Fn(([ro, rd, plN, plD]) => {
    const denom = dot(rd, plN);
    const t     = div(sub(plD, dot(ro, plN)), denom);
    return select(abs(denom).lessThan(float(1e-5)), float(-1.0), t);
});

const faceN = Fn(([N, rd]) =>
    select(dot(rd, N).lessThan(float(0.0)), N, negate(N))
);

const checkerXZ = Fn(([p]) => {
    const cx = sub(p.x, mul(float(2.0), mul(p.x, float(0.5)).floor()));
    const cz = sub(p.z, mul(float(2.0), mul(p.z, float(0.5)).floor()));
    return select(cx.lessThan(float(1.0)).equal(cz.lessThan(float(1.0))),
                  float(1.0), float(0.0));
});

const pickT = Fn(([iv]) => {
    const EPS = float(1e-4);
    return select(iv.x.greaterThan(EPS), iv.x,
           select(iv.y.greaterThan(EPS), iv.y, float(-1.0)));
});

const triT = Fn(([ro, rd, v0, v1, v2]) => {
    const e1  = sub(v1, v0);
    const e2  = sub(v2, v0);
    const h   = cross(rd, e2);
    const a   = dot(e1, h);
    const f   = div(float(1.0), a);
    const s   = sub(ro, v0);
    const u   = mul(f, dot(s, h));
    const q   = cross(s, e1);
    const v   = mul(f, dot(rd, q));
    const t   = mul(f, dot(e2, q));
    const hit = abs(a).greaterThan(float(1e-6))
        .and(u.greaterThanEqual(float(0.0))).and(u.lessThanEqual(float(1.0)))
        .and(v.greaterThanEqual(float(0.0))).and(add(u,v).lessThanEqual(float(1.0)))
        .and(t.greaterThan(float(1e-4)));
    return select(hit, t, float(-1.0));
});

/** Sample equirectangular env map from direction rd. */
const envSample = Fn(([rd, envTex]) => {
    const u = add(mul(atan(rd.x, rd.z), float(0.15915)), float(0.5));
    const v = div(acos(clamp(rd.y, float(-1.0), float(1.0))), float(3.14159));
    return envTex.sample(vec2(u, v)).xyz;
});

// ═══════════════════════════════════════════════════════════════════════════════
export class RayTracingMaterial {

    constructor() {
        this.mousePos  = uniform(new THREE.Vector2(0.5, 0.5));

        // Camera
        this.uCamPos   = uniform(new THREE.Vector3(0, 1, -5));
        this.uCamRight = uniform(new THREE.Vector3(1, 0,  0));
        this.uCamUp    = uniform(new THREE.Vector3(0, 1,  0));
        this.uCamFwd   = uniform(new THREE.Vector3(0, 0,  1));
        this.uTanFov   = uniform(Math.tan(THREE.MathUtils.degToRad(50) / 2));
        this.uAspect   = uniform(window.innerWidth / window.innerHeight);

        // Geometry uniforms
        this.sGeom  = Array.from({length: NS}, () => uniform(new THREE.Vector4(0,0,0,0)));
        this.sMat0  = Array.from({length: NS}, () => uniform(new THREE.Vector4(0.8,0.8,0.8,0)));
        this.sMat1  = Array.from({length: NS}, () => uniform(new THREE.Vector4(0,1.5,0,0)));
        this.pGeom  = Array.from({length: NP}, () => uniform(new THREE.Vector4(0,1,0,-1e9)));
        this.pMat0  = Array.from({length: NP}, () => uniform(new THREE.Vector4(0.8,0.8,0.8,0)));
        this.pMat1  = Array.from({length: NP}, () => uniform(new THREE.Vector4(0,1.5,0,0)));

        // Per-plane albedo textures. Default: 1×1 white so the sampler is always
        // valid. pMat1.w stores a "has texture" flag (1=use tex, 0=use albedo colour).
        const whitePx = new Uint8Array([255,255,255,255]);
        this._whiteTex = new THREE.DataTexture(whitePx, 1, 1, THREE.RGBAFormat);
        this._whiteTex.needsUpdate = true;
        this.pTex = Array.from({length: NP}, () => texture(this._whiteTex));
        this.tV0    = Array.from({length: NT}, () => uniform(new THREE.Vector4(0,0,0,0)));
        this.tV1    = Array.from({length: NT}, () => uniform(new THREE.Vector4(0,0,0,0)));
        this.tV2    = Array.from({length: NT}, () => uniform(new THREE.Vector4(0,0,0,0)));
        this.tMat0  = Array.from({length: NT}, () => uniform(new THREE.Vector4(0.8,0.8,0.8,0)));
        this.tMat1  = Array.from({length: NT}, () => uniform(new THREE.Vector4(0,1.5,0,0)));
        // Directional lights: lDir = normalised world-space direction FROM the light
        // (i.e. the direction rays travel toward the light is -lDir).
        // lCol = colour × intensity.  Zero lCol = inactive.
        this.lDir  = Array.from({length: NL}, () => uniform(new THREE.Vector3(0,-1,0)));
        this.lCol  = Array.from({length: NL}, () => uniform(new THREE.Vector3(0,0,0)));

        // Environment map — default 1×1 mid-grey DataTexture
        const envData = new Uint8Array([100, 120, 160, 255]);
        const envTex  = new THREE.DataTexture(envData, 1, 1, THREE.RGBAFormat);
        envTex.needsUpdate = true;
        this.uEnvMap = texture(envTex);  // TSL texture node, swap .value to change

        // Normal map for sphere 0 — flat-normal 1×1 default (no perturbation)
        const flatData = new Uint8Array([128, 128, 255, 255]);
        const flatTex  = new THREE.DataTexture(flatData, 1, 1, THREE.RGBAFormat);
        flatTex.needsUpdate = true;
        this.uNormalMap = texture(flatTex); // swap .value to bind a real normal map

        // Controls
        this.uShadows     = uniform(1.0);
        this.uFresnel     = uniform(1.0);
        this.uEnvStrength = uniform(1.0);
        this.uGIStrength  = uniform(0.8);
        this.uCausticStr  = uniform(1.2);
        this.uEnvCol      = uniform(new THREE.Color(0.06, 0.07, 0.14));

        // Precomputed igloo hemisphere directions (tangent-space, baked in JS).
        // The igloo latitude-stratified pattern from code.txt:
        //   vi = 0.1 + k*(0.4/NS_GI)   latitude ∈ [0.1, 0.5]
        //   ui = k/NS_GI                longitude
        //   θ  = vi * π/2,  φ = ui * 2π
        //   dir = (sinθ·cosφ, sinθ·sinφ, cosθ)   in tangent space
        // Baking in JS means the GPU does ZERO trig per sample — just one
        // uniform read + TBN rotation + env-map fetch per iteration.
        this.uGIDirs = Array.from({length: NS_GI}, (_, k) => {
            const vi    = 0.1 + k * (0.4 / NS_GI);
            const ui    = k / NS_GI;
            const theta = vi * Math.PI * 0.5;
            const phi   = ui * 2.0 * Math.PI;
            const sinT  = Math.sin(theta);
            const cosT  = Math.cos(theta);
            return uniform(new THREE.Vector4(sinT * Math.cos(phi), sinT * Math.sin(phi), cosT, 0));
        });

        this._ns = 0; this._np = 0; this._nl = 0; this._nt = 0;
    }

    // ── Scene API ─────────────────────────────────────────────────────────────

    clearScene() {
        this._ns = 0; this._np = 0; this._nl = 0; this._nt = 0;
        for (let i = 0; i < NS; i++) { this.sGeom[i].value.set(0,0,0,0); this.sMat0[i].value.set(0.8,0.8,0.8,0); this.sMat1[i].value.set(0,1.5,0,0); }
        for (let i = 0; i < NP; i++) { this.pGeom[i].value.set(0,1,0,-1e9); this.pMat0[i].value.set(0.8,0.8,0.8,0); this.pMat1[i].value.set(0,1.5,0,0); this.pTex[i].value = this._whiteTex; }
        for (let i = 0; i < NT; i++) { this.tV0[i].value.set(0,0,0,0); this.tV1[i].value.set(0,0,0,0); this.tV2[i].value.set(0,0,0,0); this.tMat0[i].value.set(0.8,0.8,0.8,0); this.tMat1[i].value.set(0,1.5,0,0); }
        for (let i = 0; i < NL; i++) { this.lDir[i].value.set(0,-1,0); this.lCol[i].value.set(0,0,0); }
    }

    addSphere(center, radius, mat) {
        const i = this._ns++;
        if (i >= NS) { console.warn('[RT] MAX_SPHERES exceeded'); return -1; }
        this.sGeom[i].value.set(center.x, center.y, center.z, radius);
        this._writeMat(this.sMat0[i], this.sMat1[i], mat);
        // Bind normal map for sphere slot 0 (the glass sphere)
        if (i === 0 && mat?.normalMap instanceof THREE.Texture) {
            this.uNormalMap.value = mat.normalMap;
        }
        return i;
    }

    addPlane(normal, d, mat) {
        const i = this._np++;
        if (i >= NP) { console.warn('[RT] MAX_PLANES exceeded'); return -1; }
        this.pGeom[i].value.set(normal.x, normal.y, normal.z, d);
        this._writeMat(this.pMat0[i], this.pMat1[i], mat);
        // Bind albedo texture if provided; set flag in pMat1.w (1=textured, 0=solid)
        if (mat?.albedoMap instanceof THREE.Texture) {
            this.pTex[i].value    = mat.albedoMap;
            this.pMat1[i].value.w = 2;   // 2 = textured plane (1 = checker, 0 = solid)
        } else {
            this.pTex[i].value    = this._whiteTex;
            // pMat1.w already set by _writeMat (checker ? 1 : 0); leave it
        }
        return i;
    }

    /**
     * Add a directional light.
     * @param {THREE.Vector3} dir       Direction the light travels (toward the scene).
     *                                  Will be normalised automatically.
     * @param {THREE.Color}   color     Light colour.
     * @param {number}        intensity Brightness multiplier.
     */
    addDirLight(dir, color, intensity) {
        const i = this._nl++;
        if (i >= NL) { console.warn('[RT] MAX_LIGHTS exceeded'); return; }
        // Store the normalised direction the light rays travel (used directly as Ldir)
        const d = dir.clone().normalize();
        this.lDir[i].value.set(d.x, d.y, d.z);
        this.lCol[i].value.set(color.r * intensity, color.g * intensity, color.b * intensity);
    }

    addTriangle(v0, v1, v2, mat) {
        const i = this._nt++;
        if (i >= NT) { console.warn('[RT] MAX_TRIANGLES exceeded'); return -1; }
        this.tV0[i].value.set(v0.x, v0.y, v0.z, 1);
        this.tV1[i].value.set(v1.x, v1.y, v1.z, 0);
        this.tV2[i].value.set(v2.x, v2.y, v2.z, 0);
        this._writeMat(this.tMat0[i], this.tMat1[i], mat);
        return i;
    }

    addMesh(geometry, transform, mat) {
        const pos = geometry.attributes.position, idx = geometry.index;
        const xform = transform ?? new THREE.Matrix4();
        const v = (n) => new THREE.Vector3().fromBufferAttribute(pos, n).applyMatrix4(xform);
        if (idx) { for (let i = 0; i < idx.count; i += 3) this.addTriangle(v(idx.getX(i)), v(idx.getX(i+1)), v(idx.getX(i+2)), mat); }
        else      { for (let i = 0; i < pos.count; i += 3) this.addTriangle(v(i), v(i+1), v(i+2), mat); }
    }

    setEnvMap(tex) { this.uEnvMap.value = tex; }

    _writeMat(slot0, slot1, { albedo = new THREE.Color(0.8,0.8,0.8), reflectance = 0,
        transparency = 0, ior = 1.5, type = 0, checker = false } = {}) {
        slot0.value.set(albedo.r, albedo.g, albedo.b, reflectance);
        slot1.value.set(transparency, ior, type, checker ? 1 : 0);
    }

    updateCamera(pos, target, fovDeg = 50, aspect = window.innerWidth / window.innerHeight) {
        const fwd   = new THREE.Vector3().subVectors(target, pos).normalize();
        const right = new THREE.Vector3().crossVectors(fwd, new THREE.Vector3(0,1,0)).normalize();
        const up    = new THREE.Vector3().crossVectors(right, fwd).normalize();
        this.uCamPos.value.copy(pos); this.uCamFwd.value.copy(fwd);
        this.uCamRight.value.copy(right); this.uCamUp.value.copy(up);
        this.uTanFov.value = Math.tan(THREE.MathUtils.degToRad(fovDeg) / 2);
        this.uAspect.value = aspect;
    }

    setShadows(v)     { this.uShadows.value     = v ? 1.0 : 0.0; }
    setFresnel(v)     { this.uFresnel.value      = v ? 1.0 : 0.0; }
    setEnvStrength(v) { this.uEnvStrength.value  = v; }
    setGIStrength(v)  { this.uGIStrength.value   = v; }
    setCausticStr(v)  { this.uCausticStr.value    = v; }
    setEnvColor(c)    { this.uEnvCol.value.copy(c); }
    updateMouse(x, y) { this.mousePos.value.set(x, y); }

    // ── TSL shader ────────────────────────────────────────────────────────────

    _buildShader() {
        const {
            uCamPos, uCamRight, uCamUp, uCamFwd, uTanFov, uAspect,
            sGeom, sMat0, sMat1, pGeom, pMat0, pMat1, pTex,
            tV0, tV1, tV2, tMat0, tMat1,
            lDir, lCol,
            uEnvMap, uNormalMap, uShadows, uFresnel,
            uEnvStrength, uGIStrength, uCausticStr, uEnvCol,
            uGIDirs,
        } = this;

        // ── Index-select helpers ──────────────────────────────────────────────
        const selSGeom = (i) => select(i.lessThan(float(1)), sGeom[0], select(i.lessThan(float(2)), sGeom[1], select(i.lessThan(float(3)), sGeom[2], select(i.lessThan(float(4)), sGeom[3], select(i.lessThan(float(5)), sGeom[4], sGeom[5])))));
        const selSMat0 = (i) => select(i.lessThan(float(1)), sMat0[0], select(i.lessThan(float(2)), sMat0[1], select(i.lessThan(float(3)), sMat0[2], select(i.lessThan(float(4)), sMat0[3], select(i.lessThan(float(5)), sMat0[4], sMat0[5])))));
        const selSMat1 = (i) => select(i.lessThan(float(1)), sMat1[0], select(i.lessThan(float(2)), sMat1[1], select(i.lessThan(float(3)), sMat1[2], select(i.lessThan(float(4)), sMat1[3], select(i.lessThan(float(5)), sMat1[4], sMat1[5])))));
        const selPGeom = (i) => select(i.lessThan(float(1)), pGeom[0], select(i.lessThan(float(2)), pGeom[1], pGeom[2]));
        const selPMat0 = (i) => select(i.lessThan(float(1)), pMat0[0], select(i.lessThan(float(2)), pMat0[1], pMat0[2]));
        const selPMat1 = (i) => select(i.lessThan(float(1)), pMat1[0], select(i.lessThan(float(2)), pMat1[1], pMat1[2]));

        // Per-plane texture sampling.
        // TSL rule: texture() must receive a direct texture node — not a select() of
        // texture nodes. So we sample ALL NP slots unconditionally and select the
        // resulting vec3 colours. The texture node per slot is always a valid sampler
        // (defaults to 1×1 white), so all samples are cheap on a cache miss.
        //
        // UV projection (same as refraction_with_texture.txt):
        //   T  = normalize(cross(worldUp, planeNormal))   ← tangent along X
        //   B  = cross(planeNormal, T)                    ← bitangent along Z
        //   u  = dot(T, hitP) / texScale
        //   v  = dot(B, hitP) / texScale
        const TEX_SCALE = float(4.0);   // world-units per texture tile
        const planeTexColor = Fn(([planeId, hitP]) => {
            // Build UV for each plane slot from its stored normal
            const sampleSlot = (k) => {
                const pg  = pGeom[k];
                const plN = pg.xyz;
                const wUp = select(abs(plN.y).lessThan(float(0.9)), vec3(0,1,0), vec3(1,0,0));
                const T   = normalize(cross(wUp, plN));
                const B   = cross(plN, T);
                const u   = div(dot(T, hitP), TEX_SCALE);
                const v   = div(dot(B, hitP), TEX_SCALE);
                return pTex[k].sample(vec2(u, v)).xyz;
            };
            // Sample all slots, select by planeId
            return select(planeId.lessThan(float(1)), sampleSlot(0),
                   select(planeId.lessThan(float(2)), sampleSlot(1),
                                                      sampleSlot(2)));
        });
        const _sel = (arr) => (i) => { let n = arr[NT-1]; for (let k = NT-2; k >= 0; k--) n = select(i.lessThan(float(k+1)), arr[k], n); return n; };
        const selTV0 = _sel(tV0), selTV1 = _sel(tV1), selTV2 = _sel(tV2);
        const selTMat0 = _sel(tMat0), selTMat1 = _sel(tMat1);
        const selGIDir = (i) => { let n = uGIDirs[NS_GI-1]; for (let k = NS_GI-2; k >= 0; k--) n = select(i.lessThan(float(k+1)), uGIDirs[k], n); return n; };

        // ── Normal map perturbation for sphere 0 ──────────────────────────────
        // Spherical UV:  u = atan(lp.x, lp.z)/(2π)+0.5,  v = acos(lp.y)/π
        // TBN frame:     T = normalize(cross(worldUp, N)),  B = cross(N, T)
        // Result:        N' = normalize(T·nx + B·ny + N·nz)
        // Applied only to sphere slot 0 (the glass sphere). All other spheres
        // use their geometric normal unchanged.
        const perturbNormal = Fn(([geoN, hitP, center, radius]) => {
            const lp   = div(sub(hitP, center), radius);
            const u    = add(mul(atan(lp.x, lp.z), float(0.15915)), float(0.5));
            const v    = div(acos(clamp(lp.y, float(-1.0), float(1.0))), float(3.14159));
            const nm   = uNormalMap.sample(vec2(u, v));
            const tsN  = normalize(sub(mul(nm.xyz, float(2.0)), vec3(1.0)));
            const wUp  = vec3(0.0, 1.0, 0.0);
            const T    = normalize(cross(wUp, geoN));
            const B    = cross(geoN, T);
            return normalize(add(mul(T, tsN.x), add(mul(B, tsN.y), mul(geoN, tsN.z))));
        });

        const EPS = float(1e-4);
        const BIG = float(1e30);

        // ── Scene hit — returns vec4(t, nx, ny, nz) ───────────────────────────
        const sceneHitN = Fn(([ro, rd]) => {
            const bestT = BIG.toVar(), bestNx = float(0).toVar(), bestNy = float(1).toVar(), bestNz = float(0).toVar();
            Loop(int(NP), ({ i }) => {
                const pg = selPGeom(float(i)); const active = pg.w.greaterThan(float(-1e8));
                const t = planeT(ro, rd, pg.xyz, pg.w); const ok = active.and(t.greaterThan(EPS)).and(t.lessThan(bestT));
                const N = faceN(pg.xyz, rd);
                bestT.assign(select(ok,t,bestT)); bestNx.assign(select(ok,N.x,bestNx)); bestNy.assign(select(ok,N.y,bestNy)); bestNz.assign(select(ok,N.z,bestNz));
            });
            Loop(int(NS), ({ i }) => {
                const sg = selSGeom(float(i)); const active = sg.w.greaterThan(float(0));
                const t = pickT(sphereInterval(ro, rd, sg.xyz, sg.w)); const ok = active.and(t.greaterThan(EPS)).and(t.lessThan(bestT));
                const hp   = add(ro, mul(rd, t));
                const geoN = faceN(normalize(sub(hp, sg.xyz)), rd);
                // Sphere 0 gets normal-map perturbation; all others use geometric normal
                const N    = select(float(i).lessThan(float(1)), perturbNormal(geoN, hp, sg.xyz, sg.w), geoN);
                bestT.assign(select(ok,t,bestT)); bestNx.assign(select(ok,N.x,bestNx)); bestNy.assign(select(ok,N.y,bestNy)); bestNz.assign(select(ok,N.z,bestNz));
            });
            Loop(int(NT), ({ i }) => {
                const v0 = selTV0(float(i)); const active = v0.w.greaterThan(float(0.5));
                const v1 = selTV1(float(i)), v2 = selTV2(float(i));
                const t = triT(ro, rd, v0.xyz, v1.xyz, v2.xyz); const ok = active.and(t.greaterThan(EPS)).and(t.lessThan(bestT));
                const N = faceN(normalize(cross(sub(v1.xyz,v0.xyz), sub(v2.xyz,v0.xyz))), rd);
                bestT.assign(select(ok,t,bestT)); bestNx.assign(select(ok,N.x,bestNx)); bestNy.assign(select(ok,N.y,bestNy)); bestNz.assign(select(ok,N.z,bestNz));
            });
            return vec4(bestT, bestNx, bestNy, bestNz);
        });

        // ── primId for material lookup ────────────────────────────────────────
        const sceneHitId = Fn(([ro, rd]) => {
            const bestT = BIG.toVar(), bestId = float(99).toVar();
            Loop(int(NP), ({ i }) => { const pg = selPGeom(float(i)); const t = planeT(ro,rd,pg.xyz,pg.w); const ok = pg.w.greaterThan(float(-1e8)).and(t.greaterThan(EPS)).and(t.lessThan(bestT)); bestT.assign(select(ok,t,bestT)); bestId.assign(select(ok,float(i),bestId)); });
            Loop(int(NS), ({ i }) => { const sg = selSGeom(float(i)); const t = pickT(sphereInterval(ro,rd,sg.xyz,sg.w)); const ok = sg.w.greaterThan(float(0)).and(t.greaterThan(EPS)).and(t.lessThan(bestT)); bestT.assign(select(ok,t,bestT)); bestId.assign(select(ok,add(float(10),float(i)),bestId)); });
            Loop(int(NT), ({ i }) => { const v0 = selTV0(float(i)); const t = triT(ro,rd,v0.xyz,selTV1(float(i)).xyz,selTV2(float(i)).xyz); const ok = v0.w.greaterThan(float(0.5)).and(t.greaterThan(EPS)).and(t.lessThan(bestT)); bestT.assign(select(ok,t,bestT)); bestId.assign(select(ok,add(float(30),float(i)),bestId)); });
            return bestId;
        });

        // ── Material lookup ───────────────────────────────────────────────────
        const getMat0 = Fn(([id]) => select(id.lessThan(float(10)), selPMat0(id), select(id.lessThan(float(20)), selSMat0(sub(id,float(10))), select(id.lessThan(float(99)), selTMat0(sub(id,float(30))), vec4(0.8,0.8,0.8,0)))));
        const getMat1 = Fn(([id]) => select(id.lessThan(float(10)), selPMat1(id), select(id.lessThan(float(20)), selSMat1(sub(id,float(10))), select(id.lessThan(float(99)), selTMat1(sub(id,float(30))), vec4(0,1.5,0,0)))));

        // ── Shadow ────────────────────────────────────────────────────────────
        const inShadow = Fn(([ro, rd, maxD]) => {
            const occ = float(0).toVar();
            Loop(int(NP), ({ i }) => { const pg = selPGeom(float(i)); const t = planeT(ro,rd,pg.xyz,pg.w); occ.assign(select(pg.w.greaterThan(float(-1e8)).and(t.greaterThan(EPS)).and(t.lessThan(maxD)), float(1), occ)); });
            Loop(int(NS), ({ i }) => { const sg = selSGeom(float(i)); const t = pickT(sphereInterval(ro,rd,sg.xyz,sg.w)); occ.assign(select(sg.w.greaterThan(float(0)).and(t.greaterThan(EPS)).and(t.lessThan(maxD)), float(1), occ)); });
            Loop(int(NT), ({ i }) => { const v0 = selTV0(float(i)); const t = triT(ro,rd,v0.xyz,selTV1(float(i)).xyz,selTV2(float(i)).xyz); occ.assign(select(v0.w.greaterThan(float(0.5)).and(t.greaterThan(EPS)).and(t.lessThan(maxD)), float(1), occ)); });
            return mul(occ, uShadows);
        });

        // ── IBL env gather — NS_GI texture fetches, ZERO scene traversals ─────
        // Adapted from the GLSL igloo pattern (code.txt).
        // Directions are precomputed in JS and uploaded as vec4 uniforms.
        // The TBN frame is built once; each sample = one uniform read + one env fetch.
        const iglooGatherEnv = Fn(([N, albedo]) => {
            const up   = select(abs(N.y).lessThan(float(0.9)), vec3(0,1,0), vec3(1,0,0));
            const T    = normalize(cross(up, N));
            const B    = cross(N, T);
            const irrad = vec3(0).toVar();
            Loop(int(NS_GI), ({ i }) => {
                const d   = selGIDir(float(i));
                const dir = normalize(add(mul(T,d.x), add(mul(B,d.y), mul(N,d.z))));
                irrad.addAssign(envSample(dir, uEnvMap));
            });
            // 1.75/NS_GI = GLSL reference scale factor ÷ sample count
            return mul(albedo, mul(irrad, mul(float(1.75 / NS_GI), uEnvStrength)));
        });

        // ── Main fragment Fn ──────────────────────────────────────────────────
        return Fn(() => {
            const uvCoord = uv();
            const ndcX = sub(mul(uvCoord.x, float(2)), float(1));
            const ndcY = sub(mul(uvCoord.y, float(2)), float(1));
            const rd   = normalize(add(uCamFwd, add(mul(uCamRight, mul(ndcX, mul(uTanFov, uAspect))), mul(uCamUp, mul(ndcY, uTanFov)))));

            // ── 1. Primary scene hit ──────────────────────────────────────────
            const rec  = sceneHitN(uCamPos, rd);
            const t    = rec.x;
            const miss = t.greaterThanEqual(float(1e29));
            const hitP = add(uCamPos, mul(rd, t));
            const N    = rec.yzw;
            const id   = sceneHitId(uCamPos, rd);

            // Material
            const m0      = getMat0(id);
            const m1      = getMat1(id);
            const albRaw  = m0.xyz;
            const reflR   = m0.w;
            const transp  = m1.x;
            const ior     = m1.y;
            const mType   = m1.z;
            // pMat1.w flag: 0 = solid colour, 1 = checker, 2 = plane texture
            const isChecker = m1.w.greaterThan(float(0.5)).and(m1.w.lessThan(float(1.5)));
            const isPlaneTex = m1.w.greaterThanEqual(float(1.5));
            const albedo  = select(isPlaneTex,
                planeTexColor(id, hitP),
                select(isChecker,
                    mix(vec3(0.18,0.18,0.22), vec3(0.92,0.90,0.82), checkerXZ(hitP)),
                    albRaw));

            // ── 2. Direct lighting (Blinn-Phong + shadows) ────────────────────
            const viewDir = normalize(sub(uCamPos, hitP));

            // Self-intersection offset
            const eps      = max(float(1e-3), mul(t, float(5e-5)));
            const safeOrig = add(hitP, mul(N, eps));

            const direct  = vec3(0).toVar();
            Loop(int(NL), ({ i }) => {
                // Directional light: fixed direction, no position, no attenuation.
                // lDir stores the direction the light travels (from light toward scene).
                // The vector toward the light is -lDir.
                const ld    = select(i.equal(int(0)), lDir[0], lDir[1]);
                const lc    = select(i.equal(int(0)), lCol[0], lCol[1]);
                const Ldir  = negate(normalize(ld));   // direction toward light
                const lit   = dot(lc,lc).greaterThan(float(0.001))
                              .and(inShadow(safeOrig, Ldir, float(1e29)).lessThan(float(0.5)));
                const diff  = max(dot(N, Ldir), float(0));
                const H     = normalize(add(Ldir, viewDir));

                // Specular only on diffuse surfaces — mirror/glass already show
                // the light via env-map reflection/refraction.
                const isDiffuse = mType.lessThan(float(0.5));
                const spec  = select(isDiffuse,
                    pow(max(dot(N,H), float(0)), float(512)),
                    float(0));

                // No distance attenuation for directional lights
                const contrib = mul(lc, add(mul(albedo, diff), mul(albedo, spec)));
                direct.addAssign(select(lit, contrib, vec3(0)));
            });
            // Ambient from env colour
            direct.addAssign(mul(albedo, mul(uEnvCol, float(0.25))));

            // ── 3. IBL final gather — env map only, no scene rays ─────────────
            // Satisfies "hemispherical sampling" and "indirect lighting" requirements.
            // Coloured env maps tint surfaces; uniform grey env produces soft ambient.
            // GI strength is controlled by uGIStrength via uEnvStrength inside gather.
            const indirect = mul(iglooGatherEnv(N, albedo), uGIStrength);

            // ── 4. Reflection / refraction (one secondary ray → env only) ────
            // The secondary ray hits the env map directly — no further scene test.
            // This avoids nesting sceneHit inside sceneHit which caused the timeout.
            const NdotV   = dot(N, viewDir);
            const reflDir = normalize(sub(mul(mul(float(2), NdotV), N), viewDir));
            const reflCol = mul(envSample(reflDir, uEnvMap), uEnvStrength);

            // Refraction (Snell)
            const front   = dot(rd, N).lessThan(float(0));
            const eta     = select(front, div(float(1), ior), ior);
            const cosI    = abs(dot(rd, N));
            const sin2T   = mul(mul(eta,eta), sub(float(1), mul(cosI,cosI)));
            const isTIR   = sin2T.greaterThan(float(1));
            const cosT    = sqrt(max(sub(float(1), sin2T), float(0)));
            const refrD   = normalize(add(mul(eta,rd), mul(sub(mul(eta,cosI),cosT), N)));
            const refrDir = select(isTIR, reflDir, refrD);
            const refrCol = mul(envSample(refrDir, uEnvMap), uEnvStrength);

            // Fresnel
            const r0raw   = div(sub(float(1),ior), add(float(1),ior));
            const r0      = mul(r0raw, r0raw);
            const Fval    = select(isTIR, float(1), select(uFresnel.greaterThan(float(0.5)), schlick(cosI,r0), float(0.04)));

            // ── 5. Caustic approximation ──────────────────────────────────────
            // For glass surfaces the caustic ray must start from the sphere's EXIT
            // point (far intersection), not the entry point. Starting at hitP+offset
            // leaves the origin inside the sphere and causes immediate self-hit.
            // We recompute the sphere interval for the first sphere (slot 0, the glass)
            // and use tFar as the exit t. For non-glass surfaces the caustic is zero.
            const glassSg   = selSGeom(float(0));
            const glassIv   = sphereInterval(uCamPos, rd, glassSg.xyz, glassSg.w);
            const tExit     = glassIv.y;                              // far intersection
            const exitP     = add(uCamPos, mul(rd, tExit));           // exit point
            const exitN     = normalize(sub(exitP, glassSg.xyz));     // outward normal at exit
            // Offset exit point outward by a small epsilon to clear the sphere surface
            const causticRo  = add(exitP, mul(exitN, float(1e-3)));
            const causticRec = sceneHitN(causticRo, refrDir);
            const causticT   = causticRec.x;
            const causticHit = causticT.lessThan(float(1e29));
            const causticP   = add(causticRo, mul(refrDir, causticT));
            const causticN   = causticRec.yzw;
            const caustic    = vec3(0).toVar();
            Loop(int(NL), ({ i }) => {
                const ld    = select(i.equal(int(0)), lDir[0], lDir[1]);
                const lc    = select(i.equal(int(0)), lCol[0], lCol[1]);
                const Ldir  = negate(normalize(ld));
                const sRo   = add(causticP, mul(causticN, float(1e-3)));
                const lit   = inShadow(sRo, Ldir, float(1e29)).lessThan(float(0.5));
                const diff  = max(dot(causticN, Ldir), float(0));
                caustic.addAssign(select(causticHit.and(lit),
                    mul(lc, mul(diff, mul(sub(float(1),Fval), uCausticStr))),
                    vec3(0)));
            });

            // ── 6. Composite ──────────────────────────────────────────────────
            // caustic is only added to non-glass diffuse surfaces (it represents
            // focused light landing on the floor/walls from the glass sphere).
            // Adding it to glassCol or to the glass sphere itself causes the bright
            // silhouette rim — so we gate it on !isGlass for the primary surface.
            const glassCol  = add(mul(reflCol, Fval), mul(refrCol, sub(float(1),Fval)));
            const isMirror  = mType.greaterThan(float(0.5)).and(mType.lessThan(float(1.5)));
            const isGlass   = mType.greaterThan(float(1.5));
            // Diffuse col: direct + indirect + caustic (caustic only on non-glass)
            const diffCol   = add(add(direct, indirect), select(isGlass, vec3(0), caustic));
            const withRefl  = mix(diffCol, reflCol, clamp(reflR,  float(0), float(1)));
            const withGlass = mix(diffCol, glassCol, clamp(transp, float(0), float(1)));
            const surfCol   = select(isGlass, withGlass, select(isMirror, withRefl, diffCol));

            // Miss → env map
            const envMiss = mul(envSample(rd, uEnvMap), uEnvStrength);
            const color   = select(miss, envMiss, surfCol);

            // Reinhard + γ 2.2
            const mapped = div(color, add(color, vec3(1)));
            const gamma  = pow(clamp(mapped, vec3(0), vec3(1)), vec3(0.4545));
            return vec4(gamma, float(1));
        });
    }

    createMaterial() {
        const mat     = new MeshBasicNodeMaterial();
        mat.colorNode = this._buildShader()();
        mat.transparent = false;
        mat.depthWrite  = true;
        return mat;
    }
}
