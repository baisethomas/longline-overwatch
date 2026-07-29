/**
 * ============================================================================
 * POST CHAIN — AO -> bloom -> heat haze -> scope optics -> grade -> AA
 * ============================================================================
 *
 * The world is rendered into a half-float HDR target with a sampleable depth
 * texture; everything after that is full-screen work. Nothing here is a stock
 * three pass:
 *
 *   AO        half-resolution obscurance from depth alone (no normal buffer,
 *             no second scene draw), separable bilateral blur, depth-aware
 *             upsample. Three's SSAOPass re-renders the whole scene twice; at
 *             the geometry density of this compound that is not affordable.
 *   Bloom     quadratic-knee threshold and a five-mip down/up pyramid. The
 *             threshold sits above direct sunlight on sand, so sunlit ground
 *             does NOT bloom — only the disc itself, muzzle flash and specular
 *             glints off galvanised steel do.
 *   Haze      screen-space shimmer masked by view depth AND world altitude, so
 *             it boils over the compound pad and dies before the sky and before
 *             the near ridge. It scales with magnification, which is what makes
 *             a long shot through glass feel hot.
 *   Optics    circular mask with a soft edge, rim chromatic aberration, mild
 *             barrel distortion, an off-axis eye-box scuff and a faint
 *             blue-green coating bloom. At progress 0 the pass is switched off
 *             entirely and costs literally nothing.
 *   Grade     ACES (bit-identical to three's, so the no-post fallback matches),
 *             warm-shadow / cool-highlight split tone, a small shadow lift so
 *             the near-black interiors stay readable against a blinding
 *             exterior, mild vignette, fine grain that thins as exposure rises.
 *
 * WHY NOT EffectComposer
 *   EffectComposer ping-pongs between two clones of one render target. Give
 *   that target a depth texture — which AO and the haze both need — and the
 *   depth attachment ends up bound to the framebuffer being written while it is
 *   also bound as a sampler, which is a feedback loop with undefined results.
 *   The chain below keeps the scene target (with depth) strictly separate from
 *   the two colour ping-pong targets, which makes the ordering provably safe.
 *   Pass semantics, ordering and the `enabled` flag mirror EffectComposer's.
 *
 * Every pass is individually guarded: disabling it in a preset removes the
 * draw, the target and the memory.
 */
import * as THREE from 'three';

import { ATMOSPHERE } from '../core/constants';
import type { QualitySettings } from '../core/types';
import { clamp, clamp01 } from '../core/units';
import { FullScreenTri } from './sky';

// ---------------------------------------------------------------------------
// Tuning
// ---------------------------------------------------------------------------

const AO_RADIUS = 1.15;
const AO_INTENSITY = 1.15;
const AO_BIAS = 0.012;
const AO_STRENGTH = 0.62;
const AO_BLUR_SHARPNESS = 12;

const BLOOM_MIPS = 5;
const BLOOM_THRESHOLD = 2.35;
const BLOOM_KNEE = 0.55;
const BLOOM_STRENGTH = 0.44;

const GRADE_VIGNETTE = 0.3;
const GRADE_GRAIN = 0.028;
const GRADE_LIFT = 0.026;

// ---------------------------------------------------------------------------
// Shared GLSL
// ---------------------------------------------------------------------------

const FULLSCREEN_VERTEX = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4( position.xy, 0.0, 1.0 );
}
`;

/** Depth helpers shared by AO and the heat haze. */
const DEPTH_GLSL = /* glsl */ `
uniform sampler2D tDepth;
uniform vec2 uNearFar;
uniform vec2 uProjScale;

float fxRawDepth( vec2 uv ) {
  return texture2D( tDepth, uv ).x;
}

/** Negative, metres. Matches three's perspectiveDepthToViewZ. */
float fxViewZ( float rawDepth ) {
  return ( uNearFar.x * uNearFar.y ) / ( ( uNearFar.y - uNearFar.x ) * rawDepth - uNearFar.y );
}

vec3 fxViewPosition( vec2 uv, float viewZ ) {
  vec2 ndc = uv * 2.0 - 1.0;
  return vec3( ndc * uProjScale * ( -viewZ ), viewZ );
}
`;

const HASH_GLSL = /* glsl */ `
float fxHash12( vec2 p ) {
  vec3 p3 = fract( vec3( p.xyx ) * 0.1031 );
  p3 += dot( p3, p3.yzx + 33.33 );
  return fract( ( p3.x + p3.y ) * p3.z );
}

float fxValueNoise( vec2 p ) {
  vec2 i = floor( p );
  vec2 f = fract( p );
  f = f * f * ( 3.0 - 2.0 * f );
  float a = fxHash12( i );
  float b = fxHash12( i + vec2( 1.0, 0.0 ) );
  float c = fxHash12( i + vec2( 0.0, 1.0 ) );
  float d = fxHash12( i + vec2( 1.0, 1.0 ) );
  return mix( mix( a, b, f.x ), mix( c, d, f.x ), f.y );
}
`;

// ---------------------------------------------------------------------------
// Fragment shaders
// ---------------------------------------------------------------------------

const AO_FRAGMENT = /* glsl */ `
varying vec2 vUv;
${DEPTH_GLSL}
${HASH_GLSL}
uniform vec2 uResolution;
uniform float uRadius;
uniform float uIntensity;
uniform float uBias;

#ifndef AO_TAPS
  #define AO_TAPS 12
#endif

const float FX_TAU = 6.283185307179586;
const float FX_TURNS = 7.0;

void main() {
  float raw = fxRawDepth( vUv );
  if ( raw >= 0.9999 ) {
    gl_FragColor = vec4( 1.0 );
    return;
  }

  float viewZ = fxViewZ( raw );
  vec3 P = fxViewPosition( vUv, viewZ );

  // Normals from depth. Picking the closer neighbour on each axis keeps the
  // reconstruction from smearing across silhouettes.
  vec2 texel = 1.0 / uResolution;
  float rawR = fxRawDepth( vUv + vec2( texel.x, 0.0 ) );
  float rawL = fxRawDepth( vUv - vec2( texel.x, 0.0 ) );
  float rawU = fxRawDepth( vUv + vec2( 0.0, texel.y ) );
  float rawD = fxRawDepth( vUv - vec2( 0.0, texel.y ) );
  vec3 pR = fxViewPosition( vUv + vec2( texel.x, 0.0 ), fxViewZ( rawR ) );
  vec3 pL = fxViewPosition( vUv - vec2( texel.x, 0.0 ), fxViewZ( rawL ) );
  vec3 pU = fxViewPosition( vUv + vec2( 0.0, texel.y ), fxViewZ( rawU ) );
  vec3 pD = fxViewPosition( vUv - vec2( 0.0, texel.y ), fxViewZ( rawD ) );
  vec3 ddx = ( abs( rawR - raw ) < abs( raw - rawL ) ) ? ( pR - P ) : ( P - pL );
  vec3 ddy = ( abs( rawU - raw ) < abs( raw - rawD ) ) ? ( pU - P ) : ( P - pD );
  vec3 N = normalize( cross( ddx, ddy ) );
  if ( dot( N, -normalize( P ) ) < 0.0 ) N = -N;

  // Screen-space kernel radius for a fixed world radius.
  float pixelsPerUnit = 0.5 * uResolution.y / max( uProjScale.y, 1.0e-4 );
  float radiusPixels = clamp( uRadius * pixelsPerUnit / max( -viewZ, 0.1 ), 2.0, 96.0 );

  float rotation = fxHash12( gl_FragCoord.xy ) * FX_TAU;
  float occlusion = 0.0;
  float r2 = uRadius * uRadius;

  for ( int i = 0; i < AO_TAPS; i ++ ) {
    float alpha = ( float( i ) + 0.5 ) / float( AO_TAPS );
    float angle = alpha * FX_TAU * FX_TURNS + rotation;
    vec2 offset = vec2( cos( angle ), sin( angle ) ) * ( alpha * radiusPixels );
    vec2 sampleUv = vUv + offset * texel;
    if ( sampleUv.x < 0.0 || sampleUv.x > 1.0 || sampleUv.y < 0.0 || sampleUv.y > 1.0 ) continue;

    float sRaw = fxRawDepth( sampleUv );
    if ( sRaw >= 0.9999 ) continue;
    vec3 Q = fxViewPosition( sampleUv, fxViewZ( sRaw ) );
    vec3 v = Q - P;
    float vv = dot( v, v );
    float vn = dot( v, N );
    float falloff = max( 0.0, 1.0 - vv / r2 );
    occlusion += falloff * max( 0.0, vn + uBias * viewZ ) / ( vv + 0.02 );
  }

  float ao = max( 0.0, 1.0 - ( 2.0 * uIntensity / float( AO_TAPS ) ) * occlusion );
  gl_FragColor = vec4( ao, ao, ao, 1.0 );
}
`;

const AO_BLUR_FRAGMENT = /* glsl */ `
varying vec2 vUv;
${DEPTH_GLSL}
uniform sampler2D tAo;
uniform vec2 uResolution;
uniform vec2 uDirection;
uniform float uSharpness;

void main() {
  float centreZ = fxViewZ( fxRawDepth( vUv ) );
  vec2 stride = uDirection / uResolution;

  float total = texture2D( tAo, vUv ).r;
  float weightSum = 1.0;

  for ( int i = 1; i <= 3; i ++ ) {
    float gaussian = exp( -float( i * i ) * 0.34 );
    vec2 delta = stride * float( i );

    vec2 uvA = vUv + delta;
    float wA = gaussian * exp( -abs( fxViewZ( fxRawDepth( uvA ) ) - centreZ ) * uSharpness );
    total += texture2D( tAo, uvA ).r * wA;
    weightSum += wA;

    vec2 uvB = vUv - delta;
    float wB = gaussian * exp( -abs( fxViewZ( fxRawDepth( uvB ) ) - centreZ ) * uSharpness );
    total += texture2D( tAo, uvB ).r * wB;
    weightSum += wB;
  }

  float ao = total / max( weightSum, 1.0e-4 );
  gl_FragColor = vec4( ao, ao, ao, 1.0 );
}
`;

const AO_COMPOSITE_FRAGMENT = /* glsl */ `
varying vec2 vUv;
${DEPTH_GLSL}
uniform sampler2D tInput;
uniform sampler2D tAo;
uniform vec2 uAoResolution;
uniform float uStrength;

void main() {
  vec4 colour = texture2D( tInput, vUv );
  float raw = fxRawDepth( vUv );
  if ( raw >= 0.9999 ) {
    gl_FragColor = colour;
    return;
  }

  // Depth-aware upsample: reject half-res taps that straddle a silhouette.
  float centreZ = fxViewZ( raw );
  vec2 texel = 1.0 / uAoResolution;
  float ao = 0.0;
  float weightSum = 0.0;
  for ( int y = 0; y < 2; y ++ ) {
    for ( int x = 0; x < 2; x ++ ) {
      vec2 uv = vUv + ( vec2( float( x ), float( y ) ) - 0.5 ) * texel;
      float z = fxViewZ( fxRawDepth( uv ) );
      float w = 1.0 / ( 1.0 + abs( z - centreZ ) * 4.0 );
      ao += texture2D( tAo, uv ).r * w;
      weightSum += w;
    }
  }
  ao = weightSum > 0.0 ? ao / weightSum : 1.0;

  colour.rgb *= mix( 1.0, clamp( ao, 0.0, 1.0 ), uStrength );
  gl_FragColor = colour;
}
`;

const BLOOM_PREFILTER_FRAGMENT = /* glsl */ `
varying vec2 vUv;
uniform sampler2D tInput;
uniform float uThreshold;
uniform float uKnee;
uniform float uExposure;

void main() {
  vec3 c = texture2D( tInput, vUv ).rgb * uExposure;
  float brightness = max( c.r, max( c.g, c.b ) );
  float knee = uThreshold * uKnee + 1.0e-4;
  float soft = clamp( brightness - uThreshold + knee, 0.0, 2.0 * knee );
  soft = soft * soft / ( 4.0 * knee );
  float contribution = max( soft, brightness - uThreshold ) / max( brightness, 1.0e-4 );
  // Return to pre-exposure space so the grade's exposure stays authoritative.
  gl_FragColor = vec4( c * contribution / max( uExposure, 1.0e-4 ), 1.0 );
}
`;

const BLOOM_DOWN_FRAGMENT = /* glsl */ `
varying vec2 vUv;
uniform sampler2D tInput;
uniform vec2 uTexel;

void main() {
  vec3 sum = texture2D( tInput, vUv + uTexel * vec2( -1.0, -1.0 ) ).rgb;
  sum += texture2D( tInput, vUv + uTexel * vec2( 1.0, -1.0 ) ).rgb;
  sum += texture2D( tInput, vUv + uTexel * vec2( -1.0, 1.0 ) ).rgb;
  sum += texture2D( tInput, vUv + uTexel * vec2( 1.0, 1.0 ) ).rgb;
  gl_FragColor = vec4( sum * 0.25, 1.0 );
}
`;

const BLOOM_UP_FRAGMENT = /* glsl */ `
varying vec2 vUv;
uniform sampler2D tInput;
uniform vec2 uTexel;
uniform float uScale;

void main() {
  // Nine-tap tent. Wider than a box, which is what keeps the halo smooth
  // instead of stepping between mips.
  vec3 sum = texture2D( tInput, vUv ).rgb * 4.0;
  sum += texture2D( tInput, vUv + vec2( uTexel.x, 0.0 ) ).rgb * 2.0;
  sum += texture2D( tInput, vUv - vec2( uTexel.x, 0.0 ) ).rgb * 2.0;
  sum += texture2D( tInput, vUv + vec2( 0.0, uTexel.y ) ).rgb * 2.0;
  sum += texture2D( tInput, vUv - vec2( 0.0, uTexel.y ) ).rgb * 2.0;
  sum += texture2D( tInput, vUv + uTexel ).rgb;
  sum += texture2D( tInput, vUv - uTexel ).rgb;
  sum += texture2D( tInput, vUv + vec2( uTexel.x, -uTexel.y ) ).rgb;
  sum += texture2D( tInput, vUv + vec2( -uTexel.x, uTexel.y ) ).rgb;
  gl_FragColor = vec4( sum * ( uScale / 16.0 ), 1.0 );
}
`;

const BLOOM_COMPOSITE_FRAGMENT = /* glsl */ `
varying vec2 vUv;
uniform sampler2D tInput;
uniform sampler2D tBloom;
uniform float uStrength;

void main() {
  vec4 base = texture2D( tInput, vUv );
  vec3 bloom = texture2D( tBloom, vUv ).rgb;
  gl_FragColor = vec4( base.rgb + bloom * uStrength, base.a );
}
`;

const HAZE_FRAGMENT = /* glsl */ `
varying vec2 vUv;
${DEPTH_GLSL}
${HASH_GLSL}
uniform sampler2D tInput;
uniform vec2 uResolution;
uniform float uTime;
uniform float uStrength;
uniform float uStartDistance;
uniform float uMagnification;
uniform mat4 uCameraMatrixWorld;
uniform vec2 uAltitudeBand;

void main() {
  float raw = fxRawDepth( vUv );
  if ( raw >= 0.9999 ) {
    gl_FragColor = texture2D( tInput, vUv );
    return;
  }

  float viewZ = fxViewZ( raw );
  float dist = -viewZ;
  float distanceMask = smoothstep( uStartDistance, uStartDistance * 2.4, dist );
  if ( distanceMask <= 0.0 ) {
    gl_FragColor = texture2D( tInput, vUv );
    return;
  }

  vec3 viewPos = fxViewPosition( vUv, viewZ );
  vec3 worldPos = ( uCameraMatrixWorld * vec4( viewPos, 1.0 ) ).xyz;
  float altitudeMask = 1.0 - smoothstep( uAltitudeBand.x, uAltitudeBand.y, worldPos.y );
  float mask = distanceMask * altitudeMask;
  if ( mask <= 0.0 ) {
    gl_FragColor = texture2D( tInput, vUv );
    return;
  }

  // Two decorrelated noise fields drive the two axes; the vertical one drifts
  // upward faster because the air is rising off hot ground.
  vec2 p = vUv * vec2( uResolution.x / uResolution.y, 1.0 ) * 34.0;
  float n1 = fxValueNoise( p + vec2( uTime * 0.35, -uTime * 1.25 ) );
  float n2 = fxValueNoise( p * 1.9 + vec2( -uTime * 0.5, -uTime * 1.9 ) + 17.3 );
  vec2 wobble = vec2( n1 - 0.5, ( n2 - 0.5 ) * 1.6 );

  // 2.6 px of displacement against a ~14 px noise cell put the local vertical
  // magnification between roughly 0.25x and 1.75x — the image tore rather than
  // shimmered. Halved, so the same field reads as moving air.
  float zoom = 1.0 + 0.14 * ( uMagnification - 1.0 );
  vec2 offset = wobble * uStrength * mask * zoom * 1.2 / uResolution;
  gl_FragColor = texture2D( tInput, clamp( vUv + offset, vec2( 0.0 ), vec2( 1.0 ) ) );
}
`;

const SCOPE_FRAGMENT = /* glsl */ `
varying vec2 vUv;
uniform sampler2D tInput;
uniform vec2 uResolution;
uniform float uProgress;
uniform float uMagnification;

void main() {
  float aspect = uResolution.x / max( uResolution.y, 1.0 );
  vec2 p = ( vUv - 0.5 ) * vec2( aspect, 1.0 );
  float r = length( p );

  float radius = 0.452;
  float progress = clamp( uProgress, 0.0, 1.0 );

  // Barrel distortion, chromatic aberration and everything else scale with
  // progress, so a half-raised optic is genuinely half an optic.
  float k = 0.13 * progress;
  vec2 warped = p * ( 1.0 + k * r * r );
  vec2 uv = warped / vec2( aspect, 1.0 ) + 0.5;

  float rim = smoothstep( radius * 0.35, radius, r );
  float ca = 0.0032 * progress * rim * ( 0.75 + 0.25 * clamp( uMagnification / 8.0, 0.0, 1.5 ) );
  vec2 dir = r > 1.0e-5 ? p / r : vec2( 0.0 );
  vec2 caOffset = dir * ca / vec2( aspect, 1.0 );

  vec3 colour;
  colour.r = texture2D( tInput, clamp( uv + caOffset, vec2( 0.0 ), vec2( 1.0 ) ) ).r;
  colour.g = texture2D( tInput, clamp( uv, vec2( 0.0 ), vec2( 1.0 ) ) ).g;
  colour.b = texture2D( tInput, clamp( uv - caOffset, vec2( 0.0 ), vec2( 1.0 ) ) ).b;

  // Faint blue-green coating bloom just inside the field stop.
  float ring = smoothstep( radius * 0.80, radius * 0.975, r ) * ( 1.0 - smoothstep( radius * 0.975, radius, r ) );
  float lum = dot( colour, vec3( 0.2126, 0.7152, 0.0722 ) );
  colour += vec3( 0.05, 0.16, 0.14 ) * ring * lum * progress;

  // Elliptical eye-box scuff — the optic is not clean and never was.
  vec2 scuffP = ( p - vec2( 0.055, -0.035 ) ) / vec2( 0.56, 0.40 );
  float scuff = smoothstep( 0.86, 1.05, length( scuffP ) );
  colour *= mix( 1.0, 0.90, scuff * progress );

  // Field stop: soft-edged black surround, plus a gentle interior rim fall.
  float edge = 1.0 - smoothstep( radius * 0.982, radius * 1.004, r );
  colour *= mix( 1.0, mix( 0.70, 1.0, 1.0 - rim ), progress );
  vec3 scoped = mix( vec3( 0.0025, 0.0028, 0.0032 ), colour, edge );

  vec3 plain = texture2D( tInput, vUv ).rgb;
  gl_FragColor = vec4( mix( plain, scoped, progress ), 1.0 );
}
`;

const GRADE_FRAGMENT = /* glsl */ `
varying vec2 vUv;
${HASH_GLSL}
uniform sampler2D tInput;
uniform vec2 uResolution;
uniform float uExposure;
uniform float uTime;
uniform float uVignette;
uniform float uGrain;
uniform float uLift;

vec3 rrtAndOdtFit( vec3 v ) {
  vec3 a = v * ( v + 0.0245786 ) - 0.000090537;
  vec3 b = v * ( 0.983729 * v + 0.4329510 ) + 0.238081;
  return a / b;
}

/** Identical to three's ACESFilmicToneMapping so the no-post path matches. */
vec3 acesFilmic( vec3 colour, float exposure ) {
  const mat3 inputMat = mat3(
    vec3( 0.59719, 0.07600, 0.02840 ),
    vec3( 0.35458, 0.90834, 0.13383 ),
    vec3( 0.04823, 0.01566, 0.83777 )
  );
  const mat3 outputMat = mat3(
    vec3(  1.60475, -0.10208, -0.00327 ),
    vec3( -0.53108,  1.10813, -0.07276 ),
    vec3( -0.07367, -0.00605,  1.07602 )
  );
  colour *= exposure / 0.6;
  colour = inputMat * colour;
  colour = rrtAndOdtFit( colour );
  colour = outputMat * colour;
  return clamp( colour, 0.0, 1.0 );
}

vec3 linearToSrgb( vec3 c ) {
  return mix( c * 12.92, 1.055 * pow( max( c, vec3( 0.0 ) ), vec3( 0.41666 ) ) - 0.055, step( 0.0031308, c ) );
}

void main() {
  vec3 colour = acesFilmic( texture2D( tInput, vUv ).rgb, uExposure );

  float luma = dot( colour, vec3( 0.2126, 0.7152, 0.0722 ) );

  // Shadow lift. Interiors in this piece are nearly black against a blinding
  // exterior; a couple of percent of lift is the difference between "dark" and
  // "unreadable", and it is the only thing here that is not purely cosmetic.
  // The inner smoothstep protects the black point, so the scope surround and
  // true shadow stay black instead of going milky.
  colour += uLift * ( 1.0 - smoothstep( 0.0, 0.34, luma ) ) * smoothstep( 0.0, 0.02, luma );

  // Split tone: the shadows carry bounced sand, the highlights carry sky.
  float shadowMask = 1.0 - smoothstep( 0.0, 0.45, luma );
  float highlightMask = smoothstep( 0.55, 1.0, luma );
  colour *= mix( vec3( 1.0 ), vec3( 1.045, 0.995, 0.945 ), shadowMask * 0.85 );
  colour *= mix( vec3( 1.0 ), vec3( 0.985, 0.997, 1.020 ), highlightMask * 0.75 );

  // Very slight filmic contrast on top of ACES.
  colour = mix( colour, colour * colour * ( 3.0 - 2.0 * colour ), 0.11 );

  float aspect = uResolution.x / max( uResolution.y, 1.0 );
  float vignetteR = length( ( vUv - 0.5 ) * vec2( aspect, 1.0 ) ) / max( aspect, 1.0 );
  float vignette = smoothstep( 1.02, 0.34, vignetteR * 1.55 );
  colour *= mix( 1.0, vignette, uVignette );

  colour = clamp( colour, 0.0, 1.0 );
  colour = linearToSrgb( colour );

  // Grain: fine, animated, and quieter the brighter the eye is stopped down.
  float grainAmount = uGrain / ( 1.0 + max( uExposure - 1.0, 0.0 ) * 0.9 );
  float grain = fxHash12( gl_FragCoord.xy + vec2( uTime * 61.7, uTime * 37.3 ) ) - 0.5;
  colour += grain * grainAmount * ( 1.0 - luma * 0.55 );

  gl_FragColor = vec4( clamp( colour, 0.0, 1.0 ), 1.0 );
}
`;

const FXAA_FRAGMENT = /* glsl */ `
varying vec2 vUv;
uniform sampler2D tInput;
uniform vec2 uResolution;

const float FXAA_SPAN_MAX = 8.0;
const float FXAA_REDUCE_MUL = 0.125;
const float FXAA_REDUCE_MIN = 0.0078125;

float fxaaLuma( vec3 c ) {
  return dot( c, vec3( 0.299, 0.587, 0.114 ) );
}

void main() {
  vec2 texel = 1.0 / uResolution;
  vec3 rgbM = texture2D( tInput, vUv ).rgb;
  vec3 rgbNW = texture2D( tInput, vUv + vec2( -1.0, -1.0 ) * texel ).rgb;
  vec3 rgbNE = texture2D( tInput, vUv + vec2( 1.0, -1.0 ) * texel ).rgb;
  vec3 rgbSW = texture2D( tInput, vUv + vec2( -1.0, 1.0 ) * texel ).rgb;
  vec3 rgbSE = texture2D( tInput, vUv + vec2( 1.0, 1.0 ) * texel ).rgb;

  float lumaNW = fxaaLuma( rgbNW );
  float lumaNE = fxaaLuma( rgbNE );
  float lumaSW = fxaaLuma( rgbSW );
  float lumaSE = fxaaLuma( rgbSE );
  float lumaM = fxaaLuma( rgbM );
  float lumaMin = min( lumaM, min( min( lumaNW, lumaNE ), min( lumaSW, lumaSE ) ) );
  float lumaMax = max( lumaM, max( max( lumaNW, lumaNE ), max( lumaSW, lumaSE ) ) );

  if ( lumaMax - lumaMin < lumaMax * 0.0625 ) {
    gl_FragColor = vec4( rgbM, 1.0 );
    return;
  }

  vec2 dir = vec2(
    -( ( lumaNW + lumaNE ) - ( lumaSW + lumaSE ) ),
    ( ( lumaNW + lumaSW ) - ( lumaNE + lumaSE ) )
  );

  float dirReduce = max( ( lumaNW + lumaNE + lumaSW + lumaSE ) * 0.25 * FXAA_REDUCE_MUL, FXAA_REDUCE_MIN );
  float rcpDirMin = 1.0 / ( min( abs( dir.x ), abs( dir.y ) ) + dirReduce );
  dir = clamp( dir * rcpDirMin, vec2( -FXAA_SPAN_MAX ), vec2( FXAA_SPAN_MAX ) ) * texel;

  vec3 rgbA = 0.5 * (
    texture2D( tInput, vUv + dir * ( 1.0 / 3.0 - 0.5 ) ).rgb +
    texture2D( tInput, vUv + dir * ( 2.0 / 3.0 - 0.5 ) ).rgb
  );
  vec3 rgbB = rgbA * 0.5 + 0.25 * (
    texture2D( tInput, vUv + dir * -0.5 ).rgb +
    texture2D( tInput, vUv + dir * 0.5 ).rgb
  );

  float lumaB = fxaaLuma( rgbB );
  gl_FragColor = vec4( ( lumaB < lumaMin || lumaB > lumaMax ) ? rgbA : rgbB, 1.0 );
}
`;

// ---------------------------------------------------------------------------
// PostFx
// ---------------------------------------------------------------------------

export interface PostFxOptions {
  readonly renderer: THREE.WebGLRenderer;
  readonly width: number;
  readonly height: number;
  readonly quality: QualitySettings;
}

interface BloomMip {
  readonly target: THREE.WebGLRenderTarget;
  width: number;
  height: number;
}

const HDR_OPTIONS: THREE.RenderTargetOptions = {
  type: THREE.HalfFloatType,
  format: THREE.RGBAFormat,
  minFilter: THREE.LinearFilter,
  magFilter: THREE.LinearFilter,
  depthBuffer: false,
  stencilBuffer: false,
  generateMipmaps: false,
};

export class PostFx {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly quad: FullScreenTri;

  private readonly sceneTarget: THREE.WebGLRenderTarget;
  private readonly depthTexture: THREE.DepthTexture;
  private readonly chainA: THREE.WebGLRenderTarget;
  private readonly chainB: THREE.WebGLRenderTarget;
  private aoTarget: THREE.WebGLRenderTarget | null = null;
  private aoBlurTarget: THREE.WebGLRenderTarget | null = null;
  private readonly bloomMips: BloomMip[] = [];

  private readonly aoMaterial: THREE.ShaderMaterial;
  private readonly aoBlurMaterial: THREE.ShaderMaterial;
  private readonly aoCompositeMaterial: THREE.ShaderMaterial;
  private readonly bloomPrefilterMaterial: THREE.ShaderMaterial;
  private readonly bloomDownMaterial: THREE.ShaderMaterial;
  private readonly bloomUpMaterial: THREE.ShaderMaterial;
  private readonly bloomCompositeMaterial: THREE.ShaderMaterial;
  private readonly hazeMaterial: THREE.ShaderMaterial;
  private readonly scopeMaterial: THREE.ShaderMaterial;
  private readonly gradeMaterial: THREE.ShaderMaterial;
  private readonly fxaaMaterial: THREE.ShaderMaterial;

  private quality: QualitySettings;
  private width: number;
  private height: number;
  private elapsed = 0;
  private exposure = 1;
  private scopeProgress = 0;
  private magnification = 1;
  private writeTarget: THREE.WebGLRenderTarget;
  private readTarget: THREE.WebGLRenderTarget;
  private readTexture: THREE.Texture;
  private disposed = false;

  constructor(options: PostFxOptions) {
    this.renderer = options.renderer;
    this.quality = options.quality;
    this.width = Math.max(1, Math.round(options.width));
    this.height = Math.max(1, Math.round(options.height));

    this.depthTexture = new THREE.DepthTexture(this.width, this.height);
    this.depthTexture.format = THREE.DepthFormat;
    this.depthTexture.type = THREE.UnsignedIntType;
    this.depthTexture.minFilter = THREE.NearestFilter;
    this.depthTexture.magFilter = THREE.NearestFilter;
    this.depthTexture.name = 'postfx.depth';

    this.sceneTarget = new THREE.WebGLRenderTarget(this.width, this.height, {
      ...HDR_OPTIONS,
      depthBuffer: true,
      depthTexture: this.depthTexture,
    });
    this.sceneTarget.texture.name = 'postfx.scene';

    // The ping-pong targets carry a plain depth RENDERBUFFER — never a depth
    // texture. Nothing samples it, so there is no feedback loop, and it is what
    // lets the view model be drawn into the chain with a depth clear of its own
    // instead of destroying the scene depth AO and the haze depend on.
    this.chainA = new THREE.WebGLRenderTarget(this.width, this.height, {
      ...HDR_OPTIONS,
      depthBuffer: true,
    });
    this.chainB = new THREE.WebGLRenderTarget(this.width, this.height, {
      ...HDR_OPTIONS,
      depthBuffer: true,
    });
    this.chainA.texture.name = 'postfx.chainA';
    this.chainB.texture.name = 'postfx.chainB';

    this.writeTarget = this.chainA;
    this.readTarget = this.sceneTarget;
    this.readTexture = this.sceneTarget.texture;

    this.aoMaterial = createPassMaterial('postfx.ao', AO_FRAGMENT, {
      tDepth: { value: this.depthTexture },
      uNearFar: { value: new THREE.Vector2(0.08, 4000) },
      uProjScale: { value: new THREE.Vector2(1, 1) },
      uResolution: { value: new THREE.Vector2(1, 1) },
      uRadius: { value: AO_RADIUS },
      uIntensity: { value: AO_INTENSITY },
      uBias: { value: AO_BIAS },
    });
    this.aoMaterial.defines = { AO_TAPS: Math.max(4, this.quality.ssaoSamples || 12) };

    this.aoBlurMaterial = createPassMaterial('postfx.ao.blur', AO_BLUR_FRAGMENT, {
      tAo: { value: null },
      tDepth: { value: this.depthTexture },
      uNearFar: this.aoMaterial.uniforms.uNearFar,
      uProjScale: this.aoMaterial.uniforms.uProjScale,
      uResolution: { value: new THREE.Vector2(1, 1) },
      uDirection: { value: new THREE.Vector2(1, 0) },
      uSharpness: { value: AO_BLUR_SHARPNESS },
    });

    this.aoCompositeMaterial = createPassMaterial('postfx.ao.composite', AO_COMPOSITE_FRAGMENT, {
      tInput: { value: null },
      tAo: { value: null },
      tDepth: { value: this.depthTexture },
      uNearFar: this.aoMaterial.uniforms.uNearFar,
      uProjScale: this.aoMaterial.uniforms.uProjScale,
      uAoResolution: { value: new THREE.Vector2(1, 1) },
      uStrength: { value: AO_STRENGTH },
    });

    this.bloomPrefilterMaterial = createPassMaterial('postfx.bloom.prefilter', BLOOM_PREFILTER_FRAGMENT, {
      tInput: { value: null },
      uThreshold: { value: BLOOM_THRESHOLD },
      uKnee: { value: BLOOM_KNEE },
      uExposure: { value: 1 },
    });

    this.bloomDownMaterial = createPassMaterial('postfx.bloom.down', BLOOM_DOWN_FRAGMENT, {
      tInput: { value: null },
      uTexel: { value: new THREE.Vector2() },
    });

    this.bloomUpMaterial = createPassMaterial('postfx.bloom.up', BLOOM_UP_FRAGMENT, {
      tInput: { value: null },
      uTexel: { value: new THREE.Vector2() },
      uScale: { value: 1 },
    });
    this.bloomUpMaterial.blending = THREE.AdditiveBlending;
    this.bloomUpMaterial.transparent = true;

    this.bloomCompositeMaterial = createPassMaterial('postfx.bloom.composite', BLOOM_COMPOSITE_FRAGMENT, {
      tInput: { value: null },
      tBloom: { value: null },
      uStrength: { value: BLOOM_STRENGTH },
    });

    this.hazeMaterial = createPassMaterial('postfx.haze', HAZE_FRAGMENT, {
      tInput: { value: null },
      tDepth: { value: this.depthTexture },
      uNearFar: this.aoMaterial.uniforms.uNearFar,
      uProjScale: this.aoMaterial.uniforms.uProjScale,
      uResolution: { value: new THREE.Vector2(1, 1) },
      uTime: { value: 0 },
      uStrength: { value: ATMOSPHERE.heatHazeStrength },
      uStartDistance: { value: ATMOSPHERE.heatHazeStartDistance },
      uMagnification: { value: 1 },
      uCameraMatrixWorld: { value: new THREE.Matrix4() },
      uAltitudeBand: { value: new THREE.Vector2(8, 30) },
    });

    this.scopeMaterial = createPassMaterial('postfx.scope', SCOPE_FRAGMENT, {
      tInput: { value: null },
      uResolution: { value: new THREE.Vector2(1, 1) },
      uProgress: { value: 0 },
      uMagnification: { value: 1 },
    });

    this.gradeMaterial = createPassMaterial('postfx.grade', GRADE_FRAGMENT, {
      tInput: { value: null },
      uResolution: { value: new THREE.Vector2(1, 1) },
      uExposure: { value: 1 },
      uTime: { value: 0 },
      uVignette: { value: GRADE_VIGNETTE },
      uGrain: { value: GRADE_GRAIN },
      uLift: { value: GRADE_LIFT },
    });

    this.fxaaMaterial = createPassMaterial('postfx.fxaa', FXAA_FRAGMENT, {
      tInput: { value: null },
      uResolution: { value: new THREE.Vector2(1, 1) },
    });

    this.quad = new FullScreenTri(this.gradeMaterial);
    this.rebuildTargets();
  }

  /** Live pixel dimensions of the HDR buffer. */
  get bufferWidth(): number {
    return this.width;
  }

  get bufferHeight(): number {
    return this.height;
  }

  setQuality(quality: QualitySettings): void {
    const taps = Math.max(4, quality.ssaoSamples || 12);
    const previousTaps = (this.aoMaterial.defines as Record<string, number>).AO_TAPS;
    this.quality = quality;
    if (taps !== previousTaps) {
      this.aoMaterial.defines = { AO_TAPS: taps };
      this.aoMaterial.needsUpdate = true;
    }
    this.rebuildTargets();
  }

  setSize(width: number, height: number): void {
    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height));
    if (w === this.width && h === this.height) return;
    this.width = w;
    this.height = h;
    this.sceneTarget.setSize(w, h);
    this.chainA.setSize(w, h);
    this.chainB.setSize(w, h);
    this.rebuildTargets();
  }

  /** 0..1 scope coverage and the optic's current magnification. */
  setScope(progress: number, magnification: number): void {
    this.scopeProgress = clamp01(progress);
    // Ramp the magnification the PASSES see with how far into the scope the
    // player actually is. The rifle publishes its optic setting whether or not
    // the player is looking through it, so at an 8x setting the heat haze was
    // running at 1 + 0.14*7 = 1.98x amplitude permanently — including from the
    // hip, where there is no optic in the way at all. Looking down the ridge at
    // the compound, that is a doubled distortion across the whole lower frame,
    // which is the warp.
    const effective = 1 + (Math.max(1, magnification) - 1) * this.scopeProgress;
    this.magnification = effective;
  }

  /** The eye-adapted exposure the grade should apply. */
  setExposure(value: number): void {
    this.exposure = Math.max(1e-3, value);
  }

  /** The HDR target the world must be rendered into. */
  get target(): THREE.WebGLRenderTarget {
    return this.sceneTarget;
  }

  /**
   * Run the chain. `target` must already contain the rendered world.
   *
   * The view model, if supplied, is composited after the optics and before the
   * grade: it must NOT be in the scene target, because the depth clear it needs
   * would destroy the world depth that AO and the haze read, and it must be in
   * the chain before the grade so it is tone mapped and anti-aliased with
   * everything else. Output lands on the default framebuffer in sRGB.
   */
  render(
    camera: THREE.PerspectiveCamera,
    dt: number,
    viewModelScene?: THREE.Scene,
    viewModelCamera?: THREE.Camera,
  ): void {
    if (this.disposed) return;
    this.elapsed += dt;

    const tanHalf = Math.tan((camera.fov * Math.PI) / 360);
    const projScale = this.aoMaterial.uniforms.uProjScale.value as THREE.Vector2;
    projScale.set(tanHalf * camera.aspect, tanHalf);
    (this.aoMaterial.uniforms.uNearFar.value as THREE.Vector2).set(camera.near, camera.far);

    const useAo = this.quality.ssao && this.aoTarget !== null && this.aoBlurTarget !== null;
    const useBloom = this.quality.bloom && this.bloomMips.length > 0;
    const useHaze = this.quality.heatHaze && ATMOSPHERE.heatHazeStrength > 0;
    const useScope = this.scopeProgress > 0.001;
    const useFxaa = this.quality.antialias;

    let remaining =
      (useAo ? 1 : 0) + (useBloom ? 1 : 0) + (useHaze ? 1 : 0) + (useScope ? 1 : 0) + 1 + (useFxaa ? 1 : 0);

    this.writeTarget = this.chainA;
    this.readTarget = this.sceneTarget;
    this.readTexture = this.sceneTarget.texture;

    const previousAutoClear = this.renderer.autoClear;
    this.renderer.autoClear = false;

    if (useAo) {
      this.renderAo();
      this.aoCompositeMaterial.uniforms.tInput.value = this.readTexture;
      this.aoCompositeMaterial.uniforms.tAo.value = this.aoTarget!.texture;
      remaining = this.emit(this.aoCompositeMaterial, remaining);
    }

    if (useBloom) {
      this.renderBloom();
      this.bloomCompositeMaterial.uniforms.tInput.value = this.readTexture;
      this.bloomCompositeMaterial.uniforms.tBloom.value = this.bloomMips[0].target.texture;
      remaining = this.emit(this.bloomCompositeMaterial, remaining);
    }

    if (useHaze) {
      const uniforms = this.hazeMaterial.uniforms;
      uniforms.tInput.value = this.readTexture;
      uniforms.uTime.value = this.elapsed;
      uniforms.uMagnification.value = this.magnification;
      (uniforms.uCameraMatrixWorld.value as THREE.Matrix4).copy(camera.matrixWorld);
      remaining = this.emit(this.hazeMaterial, remaining);
    }

    if (useScope) {
      const uniforms = this.scopeMaterial.uniforms;
      uniforms.tInput.value = this.readTexture;
      uniforms.uProgress.value = this.scopeProgress;
      uniforms.uMagnification.value = this.magnification;
      remaining = this.emit(this.scopeMaterial, remaining);
    }

    if (viewModelScene && viewModelCamera) {
      this.renderer.setRenderTarget(this.readTarget);
      this.renderer.clearDepth();
      this.renderer.render(viewModelScene, viewModelCamera);
    }

    const gradeUniforms = this.gradeMaterial.uniforms;
    gradeUniforms.tInput.value = this.readTexture;
    gradeUniforms.uExposure.value = this.exposure;
    gradeUniforms.uTime.value = this.elapsed;
    remaining = this.emit(this.gradeMaterial, remaining);

    if (useFxaa) {
      this.fxaaMaterial.uniforms.tInput.value = this.readTexture;
      remaining = this.emit(this.fxaaMaterial, remaining);
    }

    this.renderer.autoClear = previousAutoClear;
    this.renderer.setRenderTarget(null);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    this.sceneTarget.dispose();
    this.depthTexture.dispose();
    this.chainA.dispose();
    this.chainB.dispose();
    this.aoTarget?.dispose();
    this.aoBlurTarget?.dispose();
    for (const mip of this.bloomMips) mip.target.dispose();
    this.bloomMips.length = 0;

    this.aoMaterial.dispose();
    this.aoBlurMaterial.dispose();
    this.aoCompositeMaterial.dispose();
    this.bloomPrefilterMaterial.dispose();
    this.bloomDownMaterial.dispose();
    this.bloomUpMaterial.dispose();
    this.bloomCompositeMaterial.dispose();
    this.hazeMaterial.dispose();
    this.scopeMaterial.dispose();
    this.gradeMaterial.dispose();
    this.fxaaMaterial.dispose();
    this.quad.dispose();
  }

  // -------------------------------------------------------------------------

  private emit(material: THREE.ShaderMaterial, remaining: number): number {
    const next = remaining - 1;
    const target = next === 0 ? null : this.writeTarget;
    this.draw(material, target);
    if (target !== null) {
      this.readTarget = target;
      this.readTexture = target.texture;
      this.writeTarget = target === this.chainA ? this.chainB : this.chainA;
    }
    return next;
  }

  private draw(material: THREE.Material, target: THREE.WebGLRenderTarget | null): void {
    this.quad.material = material;
    this.renderer.setRenderTarget(target);
    this.quad.render(this.renderer);
  }

  private renderAo(): void {
    const ao = this.aoTarget;
    const blur = this.aoBlurTarget;
    if (!ao || !blur) return;

    this.draw(this.aoMaterial, ao);

    const blurUniforms = this.aoBlurMaterial.uniforms;
    blurUniforms.tAo.value = ao.texture;
    (blurUniforms.uDirection.value as THREE.Vector2).set(1, 0);
    this.draw(this.aoBlurMaterial, blur);

    blurUniforms.tAo.value = blur.texture;
    (blurUniforms.uDirection.value as THREE.Vector2).set(0, 1);
    this.draw(this.aoBlurMaterial, ao);
  }

  private renderBloom(): void {
    if (this.bloomMips.length === 0) return;

    this.bloomPrefilterMaterial.uniforms.tInput.value = this.readTexture;
    this.bloomPrefilterMaterial.uniforms.uExposure.value = this.exposure;
    this.draw(this.bloomPrefilterMaterial, this.bloomMips[0].target);

    for (let i = 1; i < this.bloomMips.length; i++) {
      const source = this.bloomMips[i - 1];
      this.bloomDownMaterial.uniforms.tInput.value = source.target.texture;
      (this.bloomDownMaterial.uniforms.uTexel.value as THREE.Vector2).set(
        1 / source.width,
        1 / source.height,
      );
      this.draw(this.bloomDownMaterial, this.bloomMips[i].target);
    }

    // Additive upsample back down the pyramid. Blending means no extra target.
    for (let i = this.bloomMips.length - 1; i > 0; i--) {
      const source = this.bloomMips[i];
      this.bloomUpMaterial.uniforms.tInput.value = source.target.texture;
      (this.bloomUpMaterial.uniforms.uTexel.value as THREE.Vector2).set(
        1 / source.width,
        1 / source.height,
      );
      this.bloomUpMaterial.uniforms.uScale.value = 0.78;
      this.draw(this.bloomUpMaterial, this.bloomMips[i - 1].target);
    }
  }

  private rebuildTargets(): void {
    const resolutionUniforms: THREE.Vector2[] = [
      this.hazeMaterial.uniforms.uResolution.value as THREE.Vector2,
      this.scopeMaterial.uniforms.uResolution.value as THREE.Vector2,
      this.gradeMaterial.uniforms.uResolution.value as THREE.Vector2,
      this.fxaaMaterial.uniforms.uResolution.value as THREE.Vector2,
    ];
    for (const uniform of resolutionUniforms) uniform.set(this.width, this.height);

    // -- AO ------------------------------------------------------------------
    if (this.quality.ssao) {
      const aw = Math.max(1, Math.floor(this.width * 0.5));
      const ah = Math.max(1, Math.floor(this.height * 0.5));
      if (!this.aoTarget) {
        this.aoTarget = new THREE.WebGLRenderTarget(aw, ah, {
          type: THREE.UnsignedByteType,
          format: THREE.RGBAFormat,
          minFilter: THREE.LinearFilter,
          magFilter: THREE.LinearFilter,
          depthBuffer: false,
          stencilBuffer: false,
          generateMipmaps: false,
        });
        this.aoTarget.texture.name = 'postfx.ao';
        this.aoBlurTarget = this.aoTarget.clone();
        this.aoBlurTarget.texture.name = 'postfx.ao.blur';
      } else {
        this.aoTarget.setSize(aw, ah);
        this.aoBlurTarget?.setSize(aw, ah);
      }
      (this.aoMaterial.uniforms.uResolution.value as THREE.Vector2).set(aw, ah);
      (this.aoBlurMaterial.uniforms.uResolution.value as THREE.Vector2).set(aw, ah);
      (this.aoCompositeMaterial.uniforms.uAoResolution.value as THREE.Vector2).set(aw, ah);
    } else if (this.aoTarget) {
      this.aoTarget.dispose();
      this.aoBlurTarget?.dispose();
      this.aoTarget = null;
      this.aoBlurTarget = null;
    }

    // -- Bloom ---------------------------------------------------------------
    if (this.quality.bloom) {
      let w = Math.max(1, Math.floor(this.width * 0.5));
      let h = Math.max(1, Math.floor(this.height * 0.5));
      for (let i = 0; i < BLOOM_MIPS; i++) {
        const existing = this.bloomMips[i];
        if (existing) {
          existing.target.setSize(w, h);
          existing.width = w;
          existing.height = h;
        } else {
          const target = new THREE.WebGLRenderTarget(w, h, HDR_OPTIONS);
          target.texture.name = `postfx.bloom.${i}`;
          this.bloomMips.push({ target, width: w, height: h });
        }
        w = Math.max(1, Math.floor(w * 0.5));
        h = Math.max(1, Math.floor(h * 0.5));
      }
    } else if (this.bloomMips.length > 0) {
      for (const mip of this.bloomMips) mip.target.dispose();
      this.bloomMips.length = 0;
    }
  }
}

function createPassMaterial(
  name: string,
  fragmentShader: string,
  uniforms: Record<string, THREE.IUniform>,
): THREE.ShaderMaterial {
  const material = new THREE.ShaderMaterial({
    name,
    uniforms,
    vertexShader: FULLSCREEN_VERTEX,
    fragmentShader,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
    fog: false,
  });
  material.blending = THREE.NoBlending;
  return material;
}

/** Exported so the renderer can report which effects a preset actually runs. */
export const describeChain = (quality: QualitySettings): string => {
  const stages: string[] = ['world'];
  if (quality.ssao) stages.push(`ao x${clamp(quality.ssaoSamples, 4, 32)}`);
  if (quality.bloom) stages.push('bloom');
  if (quality.heatHaze) stages.push('haze');
  stages.push('scope', 'grade');
  if (quality.antialias) stages.push('fxaa');
  return stages.join(' -> ');
};
