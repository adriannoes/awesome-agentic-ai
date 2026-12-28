# Styles

A style is a ready-made design system the user picks by name: `style material-you`, `style monochrome`. It sets the tokens and the component rules. It does not set the content, the brand, or the platform. Read this file, then the one style file the user named.

| Style | For | File |
|---|---|---|
| `material-you` | Android apps. Material 3: tonal color from the brand, the M3 type and shape scales, real M3 components. | [styles/material-you.md](styles/material-you.md) |
| `ios-native` | iPhone and iPad apps. Apple's HIG: SF Pro and SF Symbols, semantic colors, inset grouped lists, one tint. | [styles/ios-native.md](styles/ios-native.md) |
| `monochrome` | Tools people use all day. Black, white, and grays, one accent with a job, dense type, hairlines instead of cards. | [styles/monochrome.md](styles/monochrome.md) |
| `editorial` | Reading apps and content sites. A serif for headlines, a real type scale, a comfortable measure, almost no chrome. | [styles/editorial.md](styles/editorial.md) |

## Names

Match what the user typed to a style before anything else. Spaces, case, and hyphens do not matter.

- `material-you`: materialyou, material, m3, material 3
- `ios-native`: ios, hig, cupertino, apple
- `monochrome`: mono, black and white, vercel
- `editorial`: serif, magazine, reading

An unknown name, or `style` with no name: print the table above and ask which one. Do not guess.

## How a style is applied

`style <name> [screens]` is `treat` with the style as part of the direction. Run every step of `treat`, with these changes:

1. **Step 1, the chart.** If the chart already names a style for this platform and it is a different one, say so and ask before replacing it.
2. **Step 2, the platform.** Check the style against the platforms in the scope (see Platforms below) before planning anything.
3. **Step 9, the direction.** Write the five lines from [treatment.md](treatment.md). Product, Use, the bright spot, and the signature still come from the product. Character comes from the style and the brand together. Under the five lines, list the tokens the style will change and the files they live in. Wait for the user's answer, as in any heavy case.
4. **Step 10, the source.** Tokens first, because a style is mostly tokens: color roles, type scale, radius, elevation, spacing. Then shared components. Then the scoped screens. Changing a token changes every screen that uses it; say that in the direction, and list the screens outside the scope that will look different.
5. **Step 12, the record.** Write `Style:` in the chart's Brand section, and the style's waivers under Accepted, with the date. If there is no chart, create `.unslop-anything/chart.md` in the format [chart.md](chart.md) gives, with what you already know (stack, platforms, brand, the style and its waivers), and leave the rest for `chart`. See [chart.md](chart.md).

The triage in [treatment.md](treatment.md) still runs, but a style is a change the user asked for: a healthy screen still gets the style. Friction and truth findings are still fixed first. A style never hides a broken task path behind a new look.

## The brand stays

A style sets the system around the brand. It never replaces it.

- The brand color stays the accent, or the seed the style builds its palette from. The style file says which.
- The logo, the brand typeface for display moments, and anything under Keep in the chart stay.
- If the brand color fails the style's contrast rules in a role, keep the hue and adjust lightness for that role only, and say which role changed.
- Replacing the brand color or typeface needs the user to say so in words. Record it in the chart.
- No brand color and no chart: ask for one. Do not invent one, and do not fall back to the style's sample values in a shipping app.

## Platforms

- `material-you` is for Android. `ios-native` is for iOS and iPadOS. Each is that platform's own system, so neither belongs on the other. On a cross-platform app, apply the style to its platform and ask whether the other platform gets its own (`ios-native` for an app styled `material-you`, and the reverse) or keeps what it has. A user who wants one look on both platforms can say so; record it under Accepted, and keep each platform's navigation, back behavior, and system controls anyway.
- On the web, `material-you` applies tokens and components where the project already uses Material, and the tokens alone otherwise. `ios-native` does not apply to a website; say so and offer `monochrome` or `editorial`. Ionic and Capacitor apps use `mode="ios"` on iOS and `mode="md"` on Android. Angular Native follows the React Native row, through the project's Angular components, and NativeScript Angular follows the platform's native row (SwiftUI, UIKit on iOS, Jetpack Compose on Android).
- `monochrome` and `editorial` work on every platform, with each platform's native controls and navigation underneath.

## What a style cannot do

- Waive the floor in [treatment.md](treatment.md). Targets, contrast, text scaling, focus, and states hold in every style.
- Move, remove, or redefine a frequently used control, or change the navigation structure, without asking.
- Add a dependency or a font without asking. Use the platform's own type, and the project's components and theming.
- Pass the self-check by itself. Cover the logo: a screen in a style must still look like this product, because its content, nouns, bright spot, and signature are this product's. Two apps in the same style should differ in everything but the system.

## Adding a style

A style file follows the format of the four above, with these sections in this order: Fits, Brand, Tokens, Components, Do, Don't, Waives, Check. Tokens are values or named platform roles, not adjectives. Components are named per stack. Every claim about a platform API or guideline is one a reader can check in the platform's documentation. Add the style to the table and the names list here, and to the gallery in `docs/styles/`.
