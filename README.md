# soundSlicer

soundSlicer opens an audio clip in a waveform editor, lets you slice its edges and timing, then swaps in a processed copy in Ableton Live.

## Download

[Download soundSlicer-1.1.0.ablx](https://github.com/AntiWorkProTwerk/soundSlicer/releases/latest/download/soundSlicer-1.1.0.ablx)

## Use

1. Open Live's **Settings -> Extensions** and drag the `.ablx` onto it.
2. Right-click an audio clip -> **Sound Slicer…**.
3. Draw or apply a preset, preview the result, then click **Apply Slice** to replace the clip with a processed copy.

## Controls

soundSlicer decodes the clip audio, shows it as a waveform or spectrogram, and writes a new 32-bit float WAV when you apply the slice. The original audio file stays untouched.

| Control | What it does |
|---------|--------------|
| **Preset** | Chooses a procedural shape for the slice pattern. |
| **Mode** | Switches the editor between waveform and spectrogram views. |
| **Depth** | Sets how far the preset bites into the waveform edges. Higher values cut deeper. |
| **Shift** | Sets how far the preset moves audio left and right in time. Higher values move the waveform more. |
| **Sideways** | Tilts waveform columns horizontally. Higher values lean the waveform farther on its side. |
| **Apply** | Applies the selected preset to the editor view. |
| **Variant** | Generates a different version of the selected preset. |
| **Play** | Plays the current edit preview. |
| **Reset** | Clears the current cuts and sideways movement. |
| **Cancel** | Closes the editor without changing the clip. |
| **Apply Slice** | Creates the processed audio file and replaces the selected clip with it. |

## Build from source

```bash
npm install
npm run package   # -> soundSlicer-1.1.0.ablx
```
