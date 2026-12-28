# monochrome

Black, white, and a ramp of grays, with one accent that only appears where it means something. Hierarchy comes from type, weight, and space. Dense enough for a tool used many times a day. Close in spirit to developer tools such as Vercel's dashboard, and close in danger to the generated default in section 6 of [../tells.md](../tells.md) and the web's new default in [../web.md](../web.md). The guardrails below are what keep it on the right side.

## Fits

- Tools people work in all day: dashboards, admin, developer tools, inboxes, trading and logistics boards.
- Products where the content is numbers, names, and states, and color should only mean something.
- Any platform, with each platform's own navigation and controls underneath.
- Not a playful consumer app, a children's app, or a product whose brand is its color.

## Brand

- The brand color is the one accent. It goes on the primary action, the selected state, focus, and links. Nowhere else.
- A brand typeface stays. Without one, use the platform's: SF Pro on Apple, Roboto or the system font on Android, `system-ui` on the web. Geist or Inter only if the project already ships it or the user asks; adding a font is a dependency.
- A brand whose identity is several colors does not fit this style. Say so and offer `editorial` or a light treatment instead.

## Tokens

**Color.** Sample values from a neutral ramp, with contrast against the page. Use the project's own ramp if it has one.

| Role | Light | Dark |
|---|---|---|
| Page | `#FFFFFF` | `#0A0A0A` |
| Raised surface (menus, popovers, sheets) | `#FFFFFF` with a hairline | `#171717` |
| Text | `#0A0A0A`, 19.8:1 | `#EDEDED`, 16.9:1 |
| Secondary text | `#525252`, 7.8:1 | `#A3A3A3`, 7.9:1 |
| Disabled and placeholder | `#737373`, 4.7:1 | `#8F8F8F`, 6.1:1 |
| Hairline | `#E5E5E5` | `#262626` |
| Accent | the brand | the brand, lightened if it fails 4.5:1 |
| Status | red, amber, green, each with a word or icon | the same, lightened |

Status colors are for status. If nothing on screen is failing, late, or done, nothing on screen is red, amber, or green.

**Type.** Two weights, regular and semibold. Tabular figures for every number (`font-variant-numeric: tabular-nums`, `.monospacedDigit()`, `fontFeatureSettings = "tnum"` in a Compose `TextStyle`). A monospace face for IDs, hashes, code, and keyboard shortcuts.

- Web app: 14px body, 13px secondary, 16px for inputs on touch devices, 20 and 24px for page and section titles. Rows 36 to 40px tall.
- Mobile: the platform's text styles, one step denser where the platform allows (Subheadline for secondary text on iOS, Body Medium on Android). Targets stay 44pt and 48dp.

**Shape.** One small radius, 6px or 8px, nested correctly. Pills only for badges that carry a status.

**Depth.** Hairlines and whitespace. No shadows, except a soft one under things that float over content: menus, popovers, dialogs, toasts.

## Components

| Stack | Use |
|---|---|
| Web | CSS custom properties for the roles at `:root`, with `prefers-color-scheme` and `color-scheme`. Tables as `<table>` with sticky headers. `<dialog>`, the `popover` attribute, real `<select>`. In a Tailwind or shadcn/ui project, change the theme variables, not each class. |
| SwiftUI, UIKit | Semantic colors with the accent as the tint; `List` with `.listStyle(.plain)` and separators, `Table` on iPad and Mac. |
| Jetpack Compose | A `ColorScheme` with neutral surfaces and the brand as `primary`; `ListItem` and `HorizontalDivider`, no `Card` per row. |
| Android Views (XML) | A `Theme.Material3` child theme with neutral surfaces and the brand as `colorPrimary`; lists as `RecyclerView` rows with hairline dividers, no `CardView` per row. |
| Flutter | A `ColorScheme` with neutral surfaces and the brand as `primary`; `ListTile` with `Divider`, `DataTable` for tabular data. |
| React Native, Expo | The roles in the project's theme; `FlatList` with a hairline `ItemSeparatorComponent` (`StyleSheet.hairlineWidth`). |
| Ionic, Capacitor | The roles as Ionic theme variables: `--ion-background-color`, `--ion-text-color`, `--ion-color-primary` for the brand, plus `--ion-background-color-step-*` and `--ion-text-color-step-*` for the neutral ramp; `ion-list` with `lines="full"` instead of cards, `ion-content` without padding tricks. |

## Do

- Lead with the content: the late loads, the failing builds, the unread threads. Biggest type for the number that answers the question.
- Group with space and a hairline between groups, not a box around each one.
- Left-align, and align numbers on the decimal or the right edge.
- Put real state in words next to the color: "Failed", "3 days late".
- Keyboard shortcuts on the web for the top tasks, shown in a monospace hint.
- One bright spot from the direction gets the accent at full strength; everything else stays gray.

## Don't

- Don't put each group in a rounded card with a gray border and a soft shadow. That is section 6 of [../tells.md](../tells.md), not this style.
- Don't put muted gray text under every title. Secondary text adds a fact or it goes.
- Don't add a badge or dot to every row. A status badge appears only when the row has a status worth acting on [`status-dot`].
- Don't use tracked small caps for section labels [`tracked-caps-label`]. Sentence case, semibold, the text color.
- Don't use the accent for decoration, icons that do nothing, or headings.
- Don't make dark mode the light layout with the grays flipped. Check every role on the dark page.

## Waives

Choosing this style accepts two tells on the record, and only these two:

- The palette tell in section 6 of [../tells.md](../tells.md): one black accent with nothing else carrying meaning. Here the brand is the accent, and status colors carry meaning.
- The typeface tell in [../web.md](../web.md), when the project's face is Geist or Inter because the user chose it.

Write both under Accepted in the chart with the date. Every other tell in section 6 and in the web's new default still applies, and the self-check's cover-the-logo test matters more here than anywhere.

## Check

- Count the colors: every non-gray pixel is the accent, a status, or the content's own (a photo, a chart series).
- Count the containers: fewer than before. No card per row.
- Light and dark, 200% zoom on the web, the largest text size on mobile; nothing clips at the denser sizes.
- Cover the logo. If the screen could be any product's dashboard, move the product's content up and make the bright spot bigger.
- Run the detector on the changed files. `status-dot`, `tracked-caps-label`, `nested-cards`, and `icon-tile` must not fire.
