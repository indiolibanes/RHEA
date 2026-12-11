# RHEA visual identity

RHEA's mark is a disc of lamps inside an open gold ring. The lamps form eyes
and a smile. Three lamps above the opening form the antenna. The open ring
represents the workspace folder and its authorized entrance.

## Palette and typography

Keep the workspace's three shared tones and their semantic roles in
[`tones.css`](../../apps/web/src/rhea/tones.css). Floresta uses deep green,
Terra uses earth brown, and Marfim uses ivory. Gold identifies the mark and
important accents across the three tones. Provider views use their own
accents while sharing the workspace's controls and typography.

| Role | Typeface |
| --- | --- |
| Editorial headings | EB Garamond |
| Interface and prose | Atkinson Hyperlegible |
| Technical labels and wordmark | IBM Plex Mono |

Use semantic color and typography tokens on screens so that the workspace's
appearance modes and contrast settings also apply to new controls.

## Motion and language

[`lamps.mjs`](../../apps/web/src/rhea/lamps.mjs) owns the lamp geometry and
interaction. The static mark carries the same identity as the interactive
face. Blinking, gaze and touch feedback are secondary to reading and
navigation. Keep motion still in reduced-motion and serious modes and keep
essential text accessible independently of animations.

The original project-page concept explored kinetic lettering and a clockwise
turn for Portuguese, with the opposite direction for English. A language
switch using that concept needs a visible, keyboard-accessible control and
an immediate text swap when reduced motion is active. The workspace
currently uses Brazilian Portuguese interface labels.

## Íris mark

Íris is the RHEA module that gathers gallery images and names the characters
in them. Its mark is an iris diaphragm: six blades around a hexagonal pupil,
inside a thin gradient ring on a deep violet disc. It reads as an eye, as a
camera aperture and, through the blade colors, as the rainbow the name refers
to. The blades step through a rose-to-mint spectrum, and a small white
highlight in the pupil keeps it from reading as a plain shutter.

- The disc, ring and gradient (`#ead7ff`, `#c4a2ff`, `#8debff`) stay on the
  violet that the Íris navigation entry already uses.
- Blade gaps are 2 units wide in the 48-unit grid so the blades still separate
  at 24 px, the size used in navigation.
- [`iris-mark.svg`](iris-mark.svg) is the canonical file. The served copy is
  `apps/web/public/rhea-ui/brands/iris.svg` and the Android alpha uses a 96 px
  render, `iris_original.png`. Regenerate both from the SVG.

## Exported marks

- [Standalone mark](rhea-mark.svg) and [animated mark](rhea-mark-animated.svg)
- [App icon](rhea-icon.svg) and [animated icon](rhea-icon-animated.svg)
- [Íris mark](iris-mark.svg)
- [Wordmark](rhea-wordmark.svg)
- [Repository banner](rhea-banner.svg)
