# UI preview assets

The display controls, music page, mini player, Touch settings and wallpaper library
use the desktop React renderer with demonstration data. The wallpaper library
shows the demo cover and three original illustrations of hills at different times of day.
The clock controls screenshot comes from the native
Daozai window on a virtual X11 display with the same fictional track and cover.
The lyrics and 3D gallery screenshots show the December 22, 2026 build.
The gallery uses a simulated queue and original geometric designs for the
surrounding covers. The remaining desktop previews are from December 18, 2026.

## Touch screenshots

| Image in the README | Source |
| --- | --- |
| Home and Codex, left and center of the overview | 480×480 LVGL previews recorded on December 9, 2026. Home shows the handwritten Music title and shortcuts. Codex shows sample quota and reset times. |
| API, right of the overview | USB framebuffer capture recorded on December 10, 2026 during the 16 MHz test. The page was waiting for desktop sync. The RGB565 pixels were rotated 180° to match the device orientation. |
| Music player and idle animation | December 9 LVGL playback screenshot and 120-frame idle animation from the controls preview. The GIF plays each frame for 80 ms. |

The fictional track **星夜 / YangCi Demo**, its sample lyric lines, and the device
and wallpaper status in the desktop previews are fixtures. The cover is original
demo artwork, not the official artwork of a music release. Actual playback uses
the artwork returned by the detected player or supported music metadata provider.

## Original demo cover

- File: `azoria-demo-cover.png` (512×512).
- Generated with the built-in image generation tool; then resized for the
  documentation and converted to 64×64 RGB565 for the LVGL preview fixture.
- Prompt:

> Create one original square music demo cover for a local music control app's documentation. A deep midnight-blue sky above a simple dark mountain horizon, one luminous warm white star with a restrained blue glow, subtle faint stars. Elegant atmospheric photographic illustration, strong readable composition even at 64x64 pixels. No lettering, no logos, no borders, no people. This is original placeholder art and must not imitate any existing album cover.

The demo cover is used only by documentation preview fixtures; it does not
replace live player artwork in the application.
