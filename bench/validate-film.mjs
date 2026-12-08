const colors = ["R","G","B"], stokes = ["I","Q","U","V"];

export function validateFilm(frame,label,settings,spp) {
  if (!frame) throw new Error(label+" produced no film");
  const {pixels,channels,size} = frame;
  const expectedChannels = settings.channels==="mono" ? 1 : 3;
  if (size!==settings.size || channels!==expectedChannels) {
    throw new Error(`${label} has size ${size} and ${channels} channels, expected ${settings.size} and ${expectedChannels}`);
  }
  const expectedLength = settings.size*settings.size*expectedChannels*4;
  if (pixels?.length!==expectedLength) {
    throw new Error(`${label} has ${pixels?.length ?? 0} Stokes values, expected ${expectedLength}`);
  }
  if (frame.samples!==spp) throw new Error(`${label} has ${frame.samples} SPP, expected ${spp}`);
  const index = pixels.findIndex(value => !Number.isFinite(value));
  if (index<0) return;
  const channel = Math.floor(index/4);
  const pixel = Math.floor(channel/channels);
  const color = channels===1 ? "Y" : colors[channel%channels];
  throw new Error(`${label} has ${pixels[index]} at pixel (${pixel%size}, ${Math.floor(pixel/size)}), ${stokes[index%4]}.${color}`);
}
