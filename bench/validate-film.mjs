const colors = ["R","G","B"], stokes = ["I","Q","U","V"];

export function validateFilm(frame,label) {
  const {pixels,channels,size} = frame;
  const index = pixels.findIndex(value => !Number.isFinite(value));
  if (index<0) return;
  const channel = Math.floor(index/4);
  const pixel = Math.floor(channel/channels);
  const color = channels===1 ? "Y" : colors[channel%channels];
  throw new Error(`${label} has ${pixels[index]} at pixel (${pixel%size}, ${Math.floor(pixel/size)}), ${stokes[index%4]}.${color}`);
}
