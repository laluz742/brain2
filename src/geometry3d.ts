/**
 * Pure-TypeScript 3D Polyhedra Mesh & Projection Renderer (zero external deps, 60fps on mobile & desktop).
 * Every node's vertices are transformed in true 3D space through the camera's yaw/pitch/perspective,
 * backface-culled, Lambert-shaded per facet, and outlined with crisp 3D edges.
 */

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export type RGB = [number, number, number];

export interface PolyMesh {
  vertices: Vec3[];
  faces: number[][]; // CCW winding when viewed from outside
}

function normalize(v: Vec3): Vec3 {
  const len = Math.hypot(v.x, v.y, v.z) || 1;
  return { x: v.x / len, y: v.y / len, z: v.z / len };
}

function sub(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}

function dot(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

function ensureOutwardWinding(vertices: Vec3[], faces: number[][]): PolyMesh {
  const fixed = faces.map((face) => {
    const v0 = vertices[face[0]];
    const v1 = vertices[face[1]];
    const v2 = vertices[face[2]];
    const n = cross(sub(v1, v0), sub(v2, v0));
    const centroid = {
      x: (v0.x + v1.x + v2.x) / 3,
      y: (v0.y + v1.y + v2.y) / 3,
      z: (v0.z + v1.z + v2.z) / 3,
    };
    return dot(n, centroid) < 0 ? [...face].reverse() : face;
  });
  return { vertices, faces: fixed };
}

// 1. Icosahedron (12 vertices, 20 triangular faces) — Clusters
function createIcosahedron(): PolyMesh {
  const phi = (1 + Math.sqrt(5)) / 2;
  const raw: Vec3[] = [
    { x: -1, y: phi, z: 0 },
    { x: 1, y: phi, z: 0 },
    { x: -1, y: -phi, z: 0 },
    { x: 1, y: -phi, z: 0 },
    { x: 0, y: -1, z: phi },
    { x: 0, y: 1, z: phi },
    { x: 0, y: -1, z: -phi },
    { x: 0, y: 1, z: -phi },
    { x: phi, y: 0, z: -1 },
    { x: phi, y: 0, z: 1 },
    { x: -phi, y: 0, z: -1 },
    { x: -phi, y: 0, z: 1 },
  ].map(normalize);

  const faces = [
    [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11],
    [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
    [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9],
    [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
  ];
  return ensureOutwardWinding(raw, faces);
}

// 2. Elongated Octahedron (6 vertices, 8 triangular faces) — Tasks (Obsidian Crystal)
function createOctahedron(yStretch = 1.38): PolyMesh {
  const raw: Vec3[] = [
    { x: 0, y: -yStretch, z: 0 }, // top
    { x: 0, y: yStretch, z: 0 },  // bottom
    { x: 1, y: 0, z: 0 },
    { x: 0, y: 0, z: 1 },
    { x: -1, y: 0, z: 0 },
    { x: 0, y: 0, z: -1 },
  ];
  const faces = [
    [0, 2, 3], [0, 3, 4], [0, 4, 5], [0, 5, 2],
    [1, 3, 2], [1, 4, 3], [1, 5, 4], [1, 2, 5],
  ];
  return ensureOutwardWinding(raw, faces);
}

// 3. 3D Cube / Hexahedron (8 vertices, 6 square faces) — Own Knowledge Notes (Building Blocks)
function createCube(): PolyMesh {
  const s = 0.72;
  const vertices: Vec3[] = [
    { x: -s, y: -s, z: -s },
    { x: s, y: -s, z: -s },
    { x: s, y: s, z: -s },
    { x: -s, y: s, z: -s },
    { x: -s, y: -s, z: s },
    { x: s, y: -s, z: s },
    { x: s, y: s, z: s },
    { x: -s, y: s, z: s },
  ];
  const faces: number[][] = [
    [0, 1, 2, 3], // back
    [4, 7, 6, 5], // front
    [0, 4, 5, 1], // top
    [3, 2, 6, 7], // bottom
    [0, 3, 7, 4], // left
    [1, 5, 6, 2], // right
  ];
  return ensureOutwardWinding(vertices, faces);
}

// 4. Flat 3D Hexagonal Tile Prism (12 vertices, 8 faces) — External Clippings / Reference Material
function createHexPrism(): PolyMesh {
  const vertices: Vec3[] = [];
  const h = 0.34;
  for (let i = 0; i < 6; i++) {
    const a = (Math.PI / 3) * i;
    vertices.push({ x: Math.cos(a), y: -h, z: Math.sin(a) });
  }
  for (let i = 0; i < 6; i++) {
    const a = (Math.PI / 3) * i;
    vertices.push({ x: Math.cos(a), y: h, z: Math.sin(a) });
  }
  const faces: number[][] = [
    [0, 1, 2, 3, 4, 5], // top cap
    [6, 11, 10, 9, 8, 7], // bottom cap
  ];
  for (let i = 0; i < 6; i++) {
    const next = (i + 1) % 6;
    faces.push([i, next, 6 + next, 6 + i]);
  }
  return ensureOutwardWinding(vertices, faces);
}

// 5. Smooth Subdivided Geodesic Sphere (42 vertices, 80 faces) — Warm, Rounded Personal Life Areas
function createSubdividedSphere(): PolyMesh {
  const base = createIcosahedron();
  const vertices: Vec3[] = base.vertices.map((v) => ({ ...v }));
  const midCache = new Map<string, number>();

  const getMid = (i1: number, i2: number): number => {
    const key = i1 < i2 ? `${i1}_${i2}` : `${i2}_${i1}`;
    const existing = midCache.get(key);
    if (existing !== undefined) return existing;
    const a = vertices[i1];
    const b = vertices[i2];
    const mid = normalize({ x: (a.x + b.x) * 0.5, y: (a.y + b.y) * 0.5, z: (a.z + b.z) * 0.5 });
    const idx = vertices.push(mid) - 1;
    midCache.set(key, idx);
    return idx;
  };

  const faces: number[][] = [];
  for (const [a, b, c] of base.faces) {
    const ab = getMid(a, b);
    const bc = getMid(b, c);
    const ca = getMid(c, a);
    faces.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]);
  }
  return ensureOutwardWinding(vertices, faces);
}

export const MESH_CLUSTER = createIcosahedron();
export const MESH_TASK = createOctahedron(1.42);
export const MESH_NOTE = createCube();
export const MESH_REFERENCE = createHexPrism();
export const MESH_ORGANIC_SPHERE = createSubdividedSphere();

const LIGHT_DIR = normalize({ x: -0.45, y: -0.58, z: -0.68 });
const SHADOW_RGB: RGB = [12, 15, 32];
const HIGHLIGHT_RGB: RGB = [255, 255, 255];

function mixRgb(a: RGB, b: RGB, t: number): RGB {
  const k = Math.max(0, Math.min(1, t));
  return [
    a[0] + (b[0] - a[0]) * k,
    a[1] + (b[1] - a[1]) * k,
    a[2] + (b[2] - a[2]) * k,
  ];
}

function rgbaCss([r, g, b]: RGB, alpha: number): string {
  return `rgba(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)}, ${alpha})`;
}

export function rotateVec3(p: Vec3, yaw: number, pitch: number): Vec3 {
  const cosY = Math.cos(yaw);
  const sinY = Math.sin(yaw);
  const x1 = p.x * cosY - p.z * sinY;
  const z1 = p.x * sinY + p.z * cosY;

  const cosP = Math.cos(pitch);
  const sinP = Math.sin(pitch);
  const y2 = p.y * cosP - z1 * sinP;
  const z2 = p.y * sinP + z1 * cosP;

  return { x: x1, y: y2, z: z2 };
}

export interface PolyRenderParams {
  ctx: CanvasRenderingContext2D;
  mesh: PolyMesh;
  centerWorld: Vec3;
  radius: number;
  localSpinY: number;
  yaw: number;
  pitch: number;
  camTarget: Vec3;
  cx: number;
  cy: number;
  fov: number;
  distance: number;
  baseRgb: RGB;
  fillAlpha: number;
  strokeColor?: string;
  strokeWidth?: number;
  wireframeAccent?: boolean;
  softOrganic?: boolean;
  glowBoost?: number;
}

const WARM_SHADOW_RGB: RGB = [42, 24, 34];

/**
 * Projects and renders a true 3D polyhedron with backface culling, per-facet Lambert shading,
 * and crisp architectural wireframe edges (or soft organic shading when softOrganic is true).
 */
export function drawPolyhedron3D(p: PolyRenderParams): void {
  const {
    ctx,
    mesh,
    centerWorld,
    radius,
    localSpinY,
    yaw,
    pitch,
    camTarget,
    cx,
    cy,
    fov,
    distance,
    baseRgb,
    fillAlpha,
    strokeColor,
    strokeWidth = 0.55,
    softOrganic = false,
    glowBoost = 0,
  } = p;

  const cosL = Math.cos(localSpinY);
  const sinL = Math.sin(localSpinY);

  // 1. Transform all vertices into camera space & screen space
  const camVerts: Vec3[] = new Array(mesh.vertices.length);
  const screenVerts: Array<{ sx: number; sy: number; z: number }> = new Array(mesh.vertices.length);

  for (let i = 0; i < mesh.vertices.length; i++) {
    const v = mesh.vertices[i];
    // Subtle local Y orientation per node so adjacent nodes show varied facet angles
    const lx = v.x * cosL - v.z * sinL;
    const lz = v.x * sinL + v.z * cosL;

    const worldRel: Vec3 = {
      x: centerWorld.x + lx * radius - camTarget.x,
      y: centerWorld.y + v.y * radius - camTarget.y,
      z: centerWorld.z + lz * radius - camTarget.z,
    };
    const r = rotateVec3(worldRel, yaw, pitch);
    const z = r.z + distance;
    if (z <= 22) return; // clipped behind near plane
    const scale = fov / z;
    camVerts[i] = { x: r.x, y: r.y, z };
    screenVerts[i] = { sx: cx + r.x * scale, sy: cy + r.y * scale, z };
  }

  // 2. Collect front-facing faces with depth & Lambert illumination
  const visibleFaces: Array<{
    indices: number[];
    avgZ: number;
    light: number;
  }> = [];

  for (const face of mesh.faces) {
    const a = camVerts[face[0]];
    const b = camVerts[face[1]];
    const c = camVerts[face[2]];

    const n = normalize(cross(sub(b, a), sub(c, a)));
    // Camera is at (0, 0, 0) looking along +Z; vector from face to camera is (-a.x, -a.y, -a.z)
    const toCam = { x: -a.x, y: -a.y, z: -a.z };
    if (dot(n, toCam) <= 0) continue; // backface culled

    const ndotl = Math.max(0, dot(n, LIGHT_DIR));
    let avgZ = 0;
    for (const idx of face) avgZ += camVerts[idx].z;
    avgZ /= face.length;

    visibleFaces.push({ indices: face, avgZ, light: ndotl });
  }

  // 3. Painter's sort back-to-front
  visibleFaces.sort((a, b) => b.avgZ - a.avgZ);

  const shadowBase = softOrganic ? WARM_SHADOW_RGB : SHADOW_RGB;
  const edgeCol = strokeColor ?? rgbaCss(mixRgb(baseRgb, HIGHLIGHT_RGB, 0.28), 0.55);

  for (const vf of visibleFaces) {
    // Matte architectural facet shading (or warm smooth shading for organic personal spheres)
    const shadedRgb =
      vf.light >= 0.5
        ? mixRgb(baseRgb, HIGHLIGHT_RGB, (vf.light - 0.5) * (softOrganic ? 0.36 : 0.48))
        : mixRgb(shadowBase, baseRgb, (softOrganic ? 0.48 : 0.38) + vf.light * (softOrganic ? 1.04 : 1.24));

    // Self-colored luminous lift on highlight (preserves hue saturation instead of washing to white)
    const litRgb: RGB =
      glowBoost > 0
        ? [
            Math.min(255, shadedRgb[0] + baseRgb[0] * glowBoost * 0.42 + 12 * glowBoost),
            Math.min(255, shadedRgb[1] + baseRgb[1] * glowBoost * 0.42 + 12 * glowBoost),
            Math.min(255, shadedRgb[2] + baseRgb[2] * glowBoost * 0.42 + 12 * glowBoost),
          ]
        : shadedRgb;

    ctx.beginPath();
    const first = screenVerts[vf.indices[0]];
    ctx.moveTo(first.sx, first.sy);
    for (let k = 1; k < vf.indices.length; k++) {
      const pt = screenVerts[vf.indices[k]];
      ctx.lineTo(pt.sx, pt.sy);
    }
    ctx.closePath();

    ctx.fillStyle = rgbaCss(litRgb, fillAlpha);
    ctx.fill();

    ctx.strokeStyle = softOrganic ? rgbaCss(litRgb, Math.min(1, fillAlpha * 0.85)) : edgeCol;
    ctx.lineWidth = softOrganic ? 0.4 : strokeWidth;
    ctx.lineJoin = "round";
    ctx.stroke();
  }
}
