# Right to left

Read this first when a screen is in Arabic, Persian, Urdu, or Hebrew, or is meant to be. Where it disagrees with a treatment pass, this file wins: a mirrored layout that reads correctly beats any visual fix.

The idea of a separate right-to-left guide comes from [Unslop](https://github.com/heydamir/unslop) by Damir Sokolovsky ([@heydamir](https://x.com/heydamir)), licensed CC BY 4.0. The text here is our own.

## Set the direction once

- The root element carries `dir="rtl"` and the right `lang` (`ar`, `fa`, `ur`, `he`). On native, use the platform's layout direction: SwiftUI and UIKit follow the language, Compose follows `LocalLayoutDirection`, Flutter follows `Directionality`, React Native follows `I18nManager`.
- A product that switches language sets `dir` from the language, not from a setting the user has to find.
- Never fake right to left with `text-align: right` on a left-to-right page. Lists, tables, forms, and focus order stay backwards.

## Logical sides, not left and right [`rtl-physical`]

| Physical | Logical |
|---|---|
| `margin-left`, `padding-right` | `margin-inline-start`, `padding-inline-end` |
| `left: 0`, `right: 0` | `inset-inline-start: 0`, `inset-inline-end: 0` |
| `text-align: left` | `text-align: start` |
| `border-left`, `border-top-left-radius` | `border-inline-start`, `border-start-start-radius` |
| Tailwind `ml-4 pr-2 left-0 text-left rounded-l-lg border-l` | `ms-4 pe-2 start-0 text-start rounded-s-lg border-s` |
| SwiftUI `.padding(.left)` | `.padding(.leading)` |
| Compose `Modifier.padding(start = 8.dp)` | already logical; avoid `absolutePadding` |
| Flutter `EdgeInsets.only(left: 8)` | `EdgeInsetsDirectional.only(start: 8)` |

When a value must differ by direction, use the `rtl:` and `ltr:` variants or `:dir(rtl)`, not a second stylesheet.

## Mirror what points, keep what does not

- Mirror: back and forward arrows, chevrons in lists and breadcrumbs, a progress bar's fill, a slider's track, a timeline, the sidebar's side, the position of the close button.
- Keep: media controls (play, rewind), clocks, a checkmark, a phone or a camera, charts whose x axis is time (keep time running left to right unless the product's users expect otherwise; ask), logos, and photographs.
- An icon that holds text or a hand (a pen, a "send" plane) follows the platform's own set. SF Symbols and Material Symbols already ship the mirrored forms.

## Type

- Letter spacing is 0 on Arabic script. Spacing breaks the joins between letters, so an uppercase-label style carried over from the Latin design is a bug here, not a taste call.
- Arabic has no italic and no capitals. Emphasis comes from weight or size. A synthesized slant or a fake bold from a Latin font is a tell.
- Pick a family drawn for the script, with real weights, and load it. A Latin face falling back to whatever the system has gives two typefaces on one line. A family nobody chose, on every screen, is the same default problem as Inter on a Latin site.
- Arabic needs more line height than Latin: about 1.6 to 1.8 for body text and 1.3 to 1.4 for headings, or the dots and vowel marks clip.
- Do not shrink Arabic to match a Latin cap height. It reads small at the same font size.

## Numbers and mixed text

- One digit system per screen. Western digits are fine in most products; Eastern Arabic or Persian digits are fine where users expect them. Never both side by side.
- A Latin word, a number with a sign, a phone number, or a code inside right-to-left text goes in `<bdi>` or `unicode-bidi: isolate`, so punctuation does not jump to the wrong end. A signed change such as `+12%` stays in left-to-right order: `<bdi dir="ltr">+12%</bdi>`.
- Use the script's own punctuation in running text: the Arabic comma `،` and question mark `؟`.
- Inputs for email, URLs, codes, and card numbers stay `dir="ltr"` even on a right-to-left screen.

## Copy

- The copy rules hold in every language: no greeting headlines, no hype, no exclamation marks as personality, no invented numbers. Translate the meaning of a label, not its letters.
- Religious or quoted text is set plainly in a reading face, exactly as the source has it. No gradient, glow, or animation on it.

## Checking it

- Switch the app or page to the right-to-left language and walk the top task. Focus order, swipe direction, and the back gesture all run from the right.
- Screenshot every changed screen in both directions. Look for anything still on the left that should have moved: the sidebar, the back arrow, a badge on an avatar, the unread dot.
- Run the detector; `rtl-physical` finds left and right sides and letter spacing in files that declare right to left or contain Arabic or Hebrew text. Components that never say their direction are not caught, so check them on screen.
