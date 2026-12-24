// GLSL shaders of the 3D graph: contact points, flow curves and the points travelling along them.

export const MAX_CLUSTERS = 32;

export const VERTEX = /* glsl */ `
  attribute vec3 aFrom;
  attribute vec3 aColor;
  attribute vec3 aColorFrom;
  attribute float aDelay;
  attribute float aCluster;
  attribute float aRank;
  uniform float uT;
  uniform float uMode;
  uniform float uStagger;
  uniform float uOvershoot;
  uniform float uArc;
  uniform float uSize;
  uniform float uScale;
  uniform float uMinPx;
  uniform float uAlpha;
  uniform float uUnknownAlpha;
  uniform float uUnknownSize;
  uniform float uTime;
  uniform float uBreathe;
  uniform float uSelected;
  uniform float uHover;
  uniform float uHighlight;
  uniform float uHoverDim;
  uniform float uSelectDim;
  uniform float uFog;
  uniform float uFogNear;
  uniform float uFogFar;
  uniform vec4 uCenters[${MAX_CLUSTERS}];
  uniform float uBoost[${MAX_CLUSTERS}];
  varying vec3 vColor;
  varying float vAlpha;
  float easeInOut(float t) { return t < 0.5 ? 4.0 * t * t * t : 1.0 - pow(-2.0 * t + 2.0, 3.0) / 2.0; }
  float easeOutBack(float t) { float c3 = uOvershoot + 1.0; float u = t - 1.0; return 1.0 + c3 * u * u * u + uOvershoot * u * u; }
  void main() {
    float k = clamp((uT - aDelay) / (1.0 - uStagger), 0.0, 1.0);
    float e = uMode < 0.5 ? easeOutBack(k) : easeInOut(k);
    vec3 p;
    if (uMode < 0.5) {
      p = mix(aFrom, position, e);
    } else {
      // Voyage en arc : le point passe au-dessus du chemin direct, chacun à sa hauteur.
      vec3 ctrl = (aFrom + position) * 0.5 + vec3(0.0, length(position - aFrom) * uArc * (0.4 + 2.0 * aDelay), 0.0);
      p = mix(mix(aFrom, ctrl, e), mix(ctrl, position, e), e);
    }
    bool dust = aCluster < 0.0;
    bool lit = !dust && abs(aCluster - uHover) < 0.5;
    if (!dust) {
      vec4 c = uCenters[int(aCluster + 0.5)];
      // Respiration de l'amas (une fois arrivé), l'amas survolé s'ouvre un peu.
      float s = 1.0 + (uBreathe * sin(uTime * 0.8 + c.w) + (lit ? 0.035 : 0.0)) * k * k;
      p = c.xyz + (p - c.xyz) * s;
    }
    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    float depth = max(0.01, -mv.z);
    float fog = clamp((depth - uFogNear) / max(0.01, uFogFar - uFogNear), 0.0, 1.0);
    // Un petit amas est éclairé un peu plus : sinon, à côté d'une foule, il paraît éteint.
    float boost = dust ? 1.0 : uBoost[int(aCluster + 0.5)];
    float a = dust ? uUnknownAlpha : min(1.0, uAlpha * boost);
    if (uSelected >= 0.0 && abs(aCluster - uSelected) > 0.5) a *= uSelectDim;
    else if (uHover >= 0.0 && !lit) a *= uHoverDim;
    if (uHighlight >= 0.0 && abs(aRank - uHighlight) > 0.5) a *= 0.16;
    float size = uSize * (0.7 + 0.6 * fract(aDelay * 97.31)) * (dust ? uUnknownSize : sqrt(boost)) * (lit ? 1.2 : 1.0);
    gl_PointSize = max(uMinPx, size * uScale / depth);
    vColor = mix(aColorFrom, aColor, clamp(e, 0.0, 1.0)) * (1.0 - uFog * fog) * (lit ? 1.25 : 1.0);
    vAlpha = a;
    gl_Position = projectionMatrix * mv;
  }
`;

export const FRAGMENT = /* glsl */ `
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    float d = length(gl_PointCoord - vec2(0.5)) * 2.0;
    if (d > 1.0) discard;
    // Disque à bord doux : cœur net, halo court.
    float core = 1.0 - smoothstep(0.15, 0.55, d);
    float glow = (1.0 - d) * (1.0 - d);
    gl_FragColor = vec4(vColor, vAlpha * (0.8 * core + 0.45 * glow));
    #include <colorspace_fragment>
  }
`;

export const FLOW_VERTEX = /* glsl */ `
  attribute float aT;
  varying float vT;
  void main() {
    vT = aT;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

export const FLOW_FRAGMENT = /* glsl */ `
  uniform vec3 uColor;
  uniform float uTime;
  uniform float uOpacity;
  varying float vT;
  void main() {
    // Impulsions qui vont du départ vers l'arrivée : le sens du mouvement se lit sans flèche.
    float pulse = smoothstep(0.75, 1.0, fract(vT * 3.0 - uTime * 0.45));
    float ends = smoothstep(0.0, 0.08, vT) * smoothstep(1.0, 0.9, vT);
    gl_FragColor = vec4(uColor, (0.38 + 0.62 * pulse) * ends * uOpacity);
    #include <colorspace_fragment>
  }
`;

// Flow particles: each one slides along its flow's curve (start to end), in a loop.
export const MAX_FLOWS = 8;

export const FLOW_POINT_VERTEX = /* glsl */ `
  attribute float aU;
  attribute float aFlow;
  attribute float aSeed;
  uniform vec3 uA[${MAX_FLOWS}];
  uniform vec3 uC[${MAX_FLOWS}];
  uniform vec3 uB[${MAX_FLOWS}];
  uniform float uTime;
  uniform float uSpeed;
  uniform float uSize;
  uniform float uScale;
  uniform float uOpacity;
  varying float vAlpha;
  void main() {
    int f = int(aFlow + 0.5);
    float u = fract(aU + uTime * uSpeed);
    vec3 p = (1.0 - u) * (1.0 - u) * uA[f] + 2.0 * u * (1.0 - u) * uC[f] + u * u * uB[f];
    p += (vec3(fract(aSeed * 13.17), fract(aSeed * 7.71), fract(aSeed * 3.37)) - 0.5) * 0.35;
    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    gl_PointSize = max(1.5, uSize * uScale / max(0.01, -mv.z));
    vAlpha = uOpacity * sin(3.14159 * u);
    gl_Position = projectionMatrix * mv;
  }
`;

export const FLOW_POINT_FRAGMENT = /* glsl */ `
  uniform vec3 uColor;
  varying float vAlpha;
  void main() {
    float d = length(gl_PointCoord - vec2(0.5)) * 2.0;
    if (d > 1.0) discard;
    gl_FragColor = vec4(uColor, vAlpha * (1.0 - d));
    #include <colorspace_fragment>
  }
`;
