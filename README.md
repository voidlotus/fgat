# Ray Tracing: Algorithm, Implicit Surfaces, and Light Transport

## 1. The Ray Tracing Algorithm

Ray tracing is a rendering technique that simulates the physical behaviour of light by tracing the path of rays through a scene. Unlike rasterisation, which projects geometry onto the screen, ray tracing works backwards from the camera: for every pixel, a ray is cast into the scene, and the colour of that pixel is determined by what the ray hits and how light interacts with that surface.

The process for each pixel is:

1. **Primary ray generation.** A ray is constructed from the camera position through the pixel's position on the image plane. In this implementation the camera is described by a position, a forward vector, a right vector, and an up vector — together forming an orthonormal basis. The pixel's normalised device coordinates (NDC) are used to offset the ray direction from the forward vector, scaled by `tan(fov/2)` and the viewport aspect ratio, producing a standard perspective projection without any matrix operations.

2. **Scene intersection.** The ray is tested against every primitive in the scene — planes, spheres, and triangles. The primitive that returns the smallest positive `t` value (ray parameter at the hit point) is the closest visible surface. The hit point is then `P = O + t·D`, where `O` is the ray origin and `D` is the ray direction.

3. **Shading.** At the hit point the renderer computes direct illumination using the Blinn-Phong model, then spawns secondary rays for reflection and refraction. The colour contributions from all these rays are blended according to the material's reflectance, transparency, and Fresnel coefficient.

4. **Tone mapping and gamma correction.** The raw HDR radiance values are compressed into the displayable range using Reinhard tone mapping (`L_out = L_in / (L_in + 1)`) and then gamma-encoded for sRGB display (`L_encoded = L_linear^(1/2.2)`).

Because GPU shaders cannot recurse, the bounce depth is unrolled into three explicitly nested functions: `shade0` (direct light only, terminal), `shade1` (direct light plus one secondary ray evaluated by `shade0`), and `shade2` (direct light plus a secondary ray evaluated by `shade1`). This gives an effective maximum depth of two specular bounces per primary ray.

---

## 2. Implicit Surface Representation

An implicit surface is defined not by a mesh of triangles but by a mathematical equation of the form `f(P) = 0`. Any point `P` that satisfies the equation lies on the surface. Ray–surface intersection then reduces to solving for the parameter `t` such that `f(O + t·D) = 0`.

### Spheres

A sphere of radius `r` centred at `C` satisfies `|P − C|² = r²`. Substituting the ray equation and expanding yields a quadratic in `t`:

```
t² + 2·dot(D, O−C)·t + (|O−C|² − r²) = 0
```

Let `b = dot(D, O−C)` and `c = |O−C|² − r²`. The discriminant `Δ = b² − c` determines whether the ray intersects the sphere:

- `Δ < 0` — no intersection (ray misses).
- `Δ ≥ 0` — two roots `t₀ = −b − √Δ` (entry) and `t₁ = −b + √Δ` (exit).

Both roots are retained as an interval `[t₀, t₁]`. This is essential for correctly computing the outward surface normal — at entry the normal points away from the centre, `N = (P − C) / r`. After intersection the normal is oriented to face the incoming ray: if `dot(D, N) > 0` the ray is inside the sphere and the normal is flipped.

### Infinite Planes

A plane is defined by `dot(N, P) = d`, where `N` is a unit normal and `d` is the signed distance from the origin. Substituting the ray gives a direct solution:

```
t = (d − dot(N, O)) / dot(N, D)
```

The intersection is invalid if `|dot(N, D)| < ε` (ray parallel to the plane) or if `t ≤ 0` (plane behind the ray). Planes in the scene are stored as `vec4(nx, ny, nz, d)` and deactivated by setting `d = −10⁹`.

### Triangles — Möller–Trumbore

Triangles with vertices `V₀`, `V₁`, `V₂` are intersected using the Möller–Trumbore algorithm (1997), which solves the ray–triangle system using Cramer's rule directly in 3D without first computing the plane equation:

```
e₁ = V₁ − V₀,   e₂ = V₂ − V₀
h  = D × e₂,    a  = dot(e₁, h)        ← determinant; ≈0 means ray parallel
f  = 1/a
s  = O − V₀
u  = f · dot(s, h)                      ← barycentric u
q  = s × e₁
v  = f · dot(D, q)                      ← barycentric v
t  = f · dot(e₂, q)                     ← ray distance
```

A valid intersection requires `u ∈ [0,1]`, `v ≥ 0`, `u + v ≤ 1`, and `t > ε`. The surface normal is computed as the cross product of the two edge vectors, `N = normalize(e₁ × e₂)`, giving flat (face) shading. Back-face culling is disabled so triangles are visible from both sides.

---

## 3. Reflection

Mirror reflection is governed by the law of reflection: the angle of incidence equals the angle of reflection, measured from the surface normal. The reflected ray direction is:

```
R = D − 2·dot(D, N)·N
```

where `D` is the incoming ray direction (pointing toward the surface) and `N` is the surface normal. In the Blinn-Phong shading model a **specular highlight** approximates the appearance of reflection without spawning a secondary ray — the half-vector `H = normalize(L + V)` between the light direction `L` and the view direction `V` is compared to the normal, and `pow(max(dot(N, H), 0), 64)` produces a tight highlight.

For mirror materials a full secondary **reflection ray** is cast from the hit point along `R`, offset by a small epsilon to avoid self-intersection (`P + N·ε`). The colour returned by that ray is then blended with the direct lighting contribution according to the material's `reflectance` parameter.

---

## 4. Refraction and Snell's Law

When a ray passes through a transparent boundary between two media with different indices of refraction (`n₁` for the incident medium, `n₂` for the transmitted medium), its direction changes according to **Snell's Law**:

```
n₁ · sin θᵢ = n₂ · sin θₜ
```

The vectorised form used in the shader, derived from Snell's Law, is:

```
η   = n₁ / n₂
T   = η · D + (η · cosθᵢ − cosθₜ) · N
```

where `cosθᵢ = |dot(D, N)|` and `cosθₜ = √(1 − η²·sin²θᵢ)`.

The renderer tracks whether the ray is entering or exiting the glass by checking `dot(D, N)`: a negative dot product means the ray is hitting the front face (entering), so `η = 1/IOR`; a positive dot product means it is exiting, so `η = IOR`. This ensures the correct refraction ratio is applied at both surfaces of a glass sphere.

### Total Internal Reflection (TIR)

When the incident ray travels from a denser medium into a less dense one at a sufficiently shallow angle, `sin²θₜ = η²·(1 − cos²θᵢ) > 1`. There is no real solution for `θₜ` — all light is reflected rather than transmitted. The shader detects this condition and substitutes the mirror reflection direction when TIR occurs, matching the physical behaviour of glass at glancing angles.

### Index of Refraction

Common values used for comparison:

| Material | IOR |
|---|---|
| Air | 1.000 |
| Water | 1.333 |
| Glass (typical) | 1.45–1.9 |
| Diamond | 2.42 |

---

## 5. Fresnel Effects

At any dielectric boundary — even at normal incidence — some fraction of the light is reflected and the remainder is transmitted. This fraction depends on the angle of incidence and the contrast between the two media. At glancing angles (ray nearly parallel to the surface) almost all light is reflected; at normal incidence only a small fraction is. This is the **Fresnel effect**, responsible for the way glass windows become mirror-like when viewed at a shallow angle.

The physically exact Fresnel equations involve separate calculations for the two polarisation states of light. In real-time and offline rendering the **Schlick approximation** (Schlick 1994) is universally used instead:

```
R₀ = ((n₁ − n₂) / (n₁ + n₂))²
R(θ) = R₀ + (1 − R₀)·(1 − cosθ)⁵
```

`R₀` is the reflectance at normal incidence (`θ = 0°`). `R(θ)` rises steeply toward 1.0 as `θ` approaches 90°, which produces the characteristic edge-brightening seen on glass and water surfaces.

In the renderer, the Fresnel coefficient `F` is computed at every glass surface hit. The final colour at that point is then a weighted blend of the reflected and refracted ray colours:

```
colour = F · reflectedColour + (1 − F) · refractedColour
```

When Total Internal Reflection occurs, `F` is forced to 1.0 and no refracted ray is spawned — only the reflected ray contributes. The Fresnel toggle in the scene controls allow comparison between Fresnel-modulated blending and a fixed `F = 0.04` (physically plausible glass at normal incidence, with no angular variation), making the angular dependence of the effect directly observable.

---

## 6. Normal Mapping

The glass sphere in Scene 0 receives a normal map texture sampled at spherical UV coordinates. The geometric normal is perturbed using a tangent-space TBN frame:

- **Spherical UV** — the hit point is expressed in sphere-local coordinates. The longitude `u = atan(localP.x, localP.z) / (2π) + 0.5` and latitude `v = acos(localP.y) / π` map the sphere surface bijectively to the unit square.
- **TBN frame** — a tangent vector `T = normalize(worldUp × N)` and bitangent `B = N × T` form a local coordinate frame aligned to the sphere surface.
- **Perturbation** — the normal map's RGB, decoded from `[0,1]` to `[-1,1]`, is interpreted as a tangent-space displacement and transformed into world space: `N' = normalize(T·nₓ + B·nᵧ + N·n_z)`.

The perturbed normal `N'` is used for all subsequent lighting calculations — diffuse shading, specular highlights, reflection direction, refraction direction, and Fresnel angle — producing the appearance of surface detail without altering the sphere's geometric shape.

---

## References

- Kajiya, J. T. (1986). *The Rendering Equation.* SIGGRAPH '86, pp. 143–150.
- Möller, T. & Trumbore, B. (1997). *Fast, Minimum Storage Ray-Triangle Intersection.* Journal of Graphics Tools, 2(1), 21–28.
- Schlick, C. (1994). *An Inexpensive BRDF Model for Physically-based Rendering.* Computer Graphics Forum, 13(3), 233–246.
- Shirley, P. & Morley, R. K. (2003). *Realistic Ray Tracing, 2nd ed.* A K Peters.
- Pharr, M., Jakob, W. & Humphreys, G. (2023). *Physically Based Rendering: From Theory to Implementation, 4th ed.* MIT Press.
