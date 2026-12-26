import {palettes} from "./palettes.mjs?v=64";
import {clamp} from "./scene.mjs?v=64";

export const filters = {
  rgbIntensity:{title:"RGB Intensity",exposure:true,rgb:true,hint:"Total light reaching the camera, shown in color from the red, green, and blue channels."},
  rgbAnalyzer:{title:"RGB Analyzer",exposure:true,rgb:true,analyzer:true,hint:"Light intensity passed by a linear polarizer at the analyzer angle, shown in color."},
  intensity:{title:"Intensity",exposure:true,log:true,hint:"Total light reaching the camera in the selected channel."},
  analyzer:{title:"Analyzer",exposure:true,log:true,analyzer:true,hint:"Light intensity passed by a linear polarizer at the analyzer angle, in the selected channel."},
  dop:{title:"Degree of Polarization",log:true,hint:"The fraction of the light that is polarized."},
  aolp:{title:"AoLP [°]",range:[-90,90],map:"phase",hint:"The angle of linear polarization, measured in degrees, for the selected color channel."},
  ellipticity:{title:"Ellipticity",range:[-1,1],map:"viridis",hint:"How close the polarization is to linear (0) or circular (+1 right, −1 left), for the selected color channel."},
  q:{title:"Q-Stokes",range:[-1,1],map:"diverging",hint:"Q / I: horizontal versus vertical linear polarization, divided by intensity, for the selected color channel."},
  u:{title:"U-Stokes",range:[-1,1],map:"diverging",hint:"U / I: +45° versus −45° linear polarization, divided by intensity, for the selected color channel."},
  v:{title:"V-Stokes",range:[-1,1],map:"diverging",hint:"V / I: right versus left circular polarization, divided by intensity, for the selected color channel."},
};
export const luminanceWeights = [.212671,.715160,.072169];
export const channelNames = {rgb:"Luminance",0:"Red",1:"Green",2:"Blue"};
export const maps = ["turbo","viridis","phase","diverging","grayscale","seismic"];

export function displayDefaults(filter) {
  const [minimum,maximum] = filters[filter].range ?? [0,1];
  return {filter,channel:0,exposure:0,angle:0,minimum,maximum,map:filters[filter].map ?? "grayscale",log:false};
}

function scalar(pixels,offset,filter,cosine,sine) {
  const i = pixels[offset], q = pixels[offset+1], u = pixels[offset+2], v = pixels[offset+3];
  switch (filter) {
    case "rgbIntensity":
    case "intensity": return i;
    case "rgbAnalyzer":
    case "analyzer": return .5*(i+q*cosine+u*sine);
    default: if (i<=0) return NaN;
  }
  const linear = Math.hypot(q,u);
  const polarized = Math.hypot(linear,v);
  switch (filter) {
    case "dop": return polarized/i;
    case "aolp": return linear>0 ? Math.atan2(u,q)*90/Math.PI : NaN;
    case "ellipticity": return polarized>0 ? v/(polarized+linear) : NaN;
    case "q": return q/i;
    case "u": return u/i;
    case "v": return v/i;
  }
}

function srgb(value) {
  const x = clamp(value,0,1);
  return x<=.0031308 ? x*12.92 : 1.055*x**(1/2.4)-.055;
}

// log1p preserves narrow intervals; separate logarithms handle ratios too large to represent.
function logRatio(high,low) {
  const increase = (high-low)/low;
  return Number.isFinite(increase) ? Math.log1p(increase) : Math.log(high)-Math.log(low);
}

function scalePosition(minimum,maximum,log) {
  const span = maximum-minimum;
  if (!log) return value => clamp((value-minimum)/span,0,1);
  if (minimum<=0) {
    // Work in fractions of the span so the three-decade floor cannot underflow.
    return value => 1+Math.log10(clamp((value-minimum)/span,.001,1))/3;
  }
  const width = logRatio(maximum,minimum);
  return value => logRatio(clamp(value,minimum,maximum),minimum)/width;
}

function tickLabel(value,spacing = 0) {
  // Use the exact input at an endpoint. Only trim arithmetic noise on derived
  // ticks when doing so moves the label by less than 0.01% of the interval.
  const rounded = Number(value.toPrecision(15));
  return String(Math.abs(rounded-value)<=spacing*.0001 ? rounded : value).replaceAll("-","−");
}

export function colorbarTicks({filter,log,minimum,maximum}) {
  const span = maximum-minimum;
  const endpoint = (position,value) => ({position,label:tickLabel(value)});
  if (!(log && filters[filter].log)) {
    const middle = minimum+span/2;
    const ticks = [endpoint(0,minimum)];
    if (middle>minimum && middle<maximum) ticks.push({position:.5,label:tickLabel(middle,span/2)});
    ticks.push(endpoint(1,maximum));
    return ticks;
  }
  const shifted = minimum<=0;
  const lastLog = Math.log10(shifted ? span : maximum);
  const firstLog = shifted ? lastLog-3 : Math.log10(minimum);
  const first = Math.ceil(firstLog-1e-9), last = Math.floor(lastLog+1e-9);
  const step = Math.max(1,Math.ceil((last-first+1)/6));
  const scale = scalePosition(minimum,maximum,true);
  const ticks = [];
  for (let k=first; k<=last; k+=step) {
    const decade = Number("1e"+k);
    if (!shifted && (decade<minimum || decade>maximum)) continue;
    const position = shifted ? clamp(1+(k-lastLog)/3,0,1) : scale(decade);
    if (minimum<0) {
      const label = tickLabel(minimum+decade,Math.max(decade,Number.MIN_VALUE));
      if (label!==ticks.at(-1)?.label) ticks.push({position,label});
    } else {
      ticks.push({position,exponent:k});
    }
  }
  if (ticks.length<2) {
    const ends = [endpoint(0,shifted ? minimum+span*.001 : minimum),endpoint(1,maximum)];
    for (const end of ends) if (!ticks.some(tick => Math.abs(tick.position-end.position)<.08)) ticks.push(end);
  }
  return ticks;
}

export function displayPixels(frame,display) {
  const {size,channels,pixels} = frame;
  const {filter,channel,exposure,angle,minimum,maximum,map,log} = display;
  const spec = filters[filter];
  const gain = spec.exposure ? 2**exposure : 1;
  const cosine = Math.cos(angle*Math.PI/90);
  const sine = Math.sin(angle*Math.PI/90);
  const palette = palettes[map];
  const position = scalePosition(minimum,maximum,log && spec.log);
  const result = new Uint8ClampedArray(size*size*4);
  // The RGB view combines the channels' Stokes parameters with luminance weights for scalar filters.
  const luminance = channel === "rgb" && channels === 3;
  const index = luminance ? 0 : Math.min(Number(channel) || 0,channels-1);
  const combined = new Float64Array(4);
  for (let pixel=0; pixel<size*size; pixel++) {
    const output = pixel*4;
    result[output+3] = 255;
    const base = pixel*channels*4;
    if (spec.rgb) {
      for (let c=0; c<3; c++) {
        const value = scalar(pixels,base+Math.min(channels-1,c)*4,filter,cosine,sine);
        result[output+c] = srgb(value*gain)*255;
      }
      continue;
    }
    let value;
    if (luminance) {
      for (let s=0; s<4; s++) combined[s] = luminanceWeights[0]*pixels[base+s]+luminanceWeights[1]*pixels[base+4+s]+luminanceWeights[2]*pixels[base+8+s];
      value = scalar(combined,0,filter,cosine,sine)*gain;
    } else {
      value = scalar(pixels,base+index*4,filter,cosine,sine)*gain;
    }
    if (!Number.isFinite(value)) continue;
    const entry = position(value)*(palette.length-1);
    const lower = Math.floor(entry);
    const upper = Math.min(lower+1,palette.length-1);
    for (let c=0; c<3; c++) result[output+c] = 255*(palette[lower][c]+(entry-lower)*(palette[upper][c]-palette[lower][c]));
  }
  return result;
}

export function colorbar(map,direction = "to top") {
  return "linear-gradient("+direction+","+palettes[map].map(color => "rgb("+color.map(x=>Math.round(x*255)).join(" ")+")").join(",")+")";
}
