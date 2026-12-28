# ios-native

Apple's Human Interface Guidelines, applied all the way down: system type, semantic colors, SF Symbols, system lists and sheets, and one tint. The goal is an app a long-time iPhone user trusts at a glance, with the brand in the tint and the content. Read [../ios.md](../ios.md) with this file.

## Fits

- iPhone and iPad apps in SwiftUI, UIKit, Flutter, React Native, Ionic, or Capacitor.
- The iOS side of a cross-platform app. The Android side is a separate question; see Platforms in [../styles.md](../styles.md).
- Not a website, and not an Android app. Both are Native fit findings.

## Brand

- The brand color is the tint: the `AccentColor` asset in SwiftUI, `tintColor` in UIKit. It colors interactive elements and the selected tab, nothing else.
- If the tint fails 4.5:1 on `systemBackground` in light or dark, give the asset a separate dark appearance and a darker light one, same hue.
- A brand typeface may carry large titles and display moments, scaled with Dynamic Type. Body, labels, and controls stay on SF Pro.

## Tokens

**Color.** Semantic colors only, so dark mode and Increase Contrast work for free.

| Role | SwiftUI and UIKit |
|---|---|
| Text, secondary, tertiary | `.primary`, `.secondary`; `label`, `secondaryLabel`, `tertiaryLabel` |
| Page | `systemBackground`, or `systemGroupedBackground` behind grouped lists |
| Grouped rows | `secondarySystemGroupedBackground` |
| Dividers | `separator` |
| Interactive | the tint |
| Destructive | `.red` through the destructive role, not a custom red |

**Type.** Dynamic Type text styles. Sizes in points at the default Large setting.

| Style | Size | Style | Size |
|---|---|---|---|
| Large Title | 34 | Body | 17 |
| Title 1 | 28 | Callout | 16 |
| Title 2 | 22 | Subheadline | 15 |
| Title 3 | 20 | Footnote | 13 |
| Headline | 17, semibold | Caption 1 | 12 |
| | | Caption 2 | 11 |

**Shape.** Let system containers set their own radius. A custom container uses a continuous corner (`RoundedRectangle(cornerRadius:style: .continuous)`, `layer.cornerCurve = .continuous`), and an inner radius equals the outer radius minus the padding.

**Depth.** System materials and Liquid Glass belong to the navigation layer: bars, tab bars, toolbars, sheets. Built with the iOS 26 SDK, the system bars and controls get Liquid Glass without code. Content stays opaque.

**Spacing.** The system list and form margins. Touch targets 44 by 44pt.

## Components

| Stack | Use |
|---|---|
| SwiftUI | `NavigationStack` with `.navigationTitle` and large titles at the top level, `TabView`, `List` with `.listStyle(.insetGrouped)` for settings-shaped content, `.swipeActions`, `.refreshable`, `.searchable`, `.sheet` with `.presentationDetents`, `Menu`, `.contextMenu`, `.confirmationDialog`, `ContentUnavailableView`, `Label` with SF Symbols, `.sensoryFeedback`. |
| UIKit | `UINavigationController` with `prefersLargeTitles`, `UITabBarController`, `UICollectionView` with list configurations (`.insetGrouped`), `UIContextMenuInteraction`, `UISheetPresentationController`, `UIMenu`, `UIContentUnavailableConfiguration`. |
| Flutter | `CupertinoApp` or Cupertino widgets on iOS: `CupertinoTabScaffold`, `CupertinoSliverNavigationBar` for large titles, `CupertinoListSection.insetGrouped`, `CupertinoPageRoute`, and `.adaptive` constructors (`Switch.adaptive`, `Slider.adaptive`). |
| React Native, Expo | The native stack with `headerLargeTitle`, native tabs where the project's navigation supports them, `PlatformColor('label')` and friends for semantic colors, SF Symbols through `expo-symbols` if the project has it, `ActionSheetIOS` for choices. |
| Ionic, Capacitor | `mode="ios"`, `ion-list` with `inset="true"`, `ion-modal` with breakpoints, the large title header (`collapse="condense"`). |

## Do

- Large titles on top-level screens, collapsing on scroll; inline titles deeper in.
- Settings and forms as inset grouped lists with sentence-case section headers.
- SF Symbols at the text style's weight and scale, in the text color or the tint.
- Swipe actions for row actions people repeat; a context menu for the rest.
- Sheets for short side tasks; a confirmation dialog before a real loss.
- Haptics for confirmations and selection changes only.

## Don't

- Don't draw a custom tab bar, back button, or switch.
- Don't put glass or blur on content: cards, rows, or backgrounds behind text [`glass-everywhere`].
- Don't put a card behind each row. A grouped list already groups.
- Don't use the tint for headings, icons that do nothing, or decoration.
- Don't use a web icon set, or Material Symbols, on iOS.
- Don't fix text sizes; every text style scales with Dynamic Type.

## Waives

Nothing. The HIG is iOS's native system, so every tell in [../tells.md](../tells.md) still applies.

## Check

- Light, dark, Increase Contrast, and the largest accessibility text size on an SE-sized iPhone; an iPad in Split View if iPad is a target.
- Edge-swipe back on every pushed screen.
- VoiceOver on the changed screens: every control named, in reading order.
- Run the detector on the changed files. `glass-everywhere` and `fixed-text-size` must not fire.
