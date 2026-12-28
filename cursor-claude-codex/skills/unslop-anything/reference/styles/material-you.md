# material-you

Material 3, Google's design system for Android, sometimes called Material You. Color comes from one seed through tonal palettes, surfaces show depth by tone instead of shadow, and the components are the platform's own. Read [../android.md](../android.md) with this file.

## Fits

- Android apps in Jetpack Compose, Android Views, Flutter, React Native, Ionic, or Capacitor.
- The Android side of a cross-platform app. The iOS side is a separate question; see Platforms in [../styles.md](../styles.md).
- Web apps already built on Material components.
- Not an iOS app on its own. A Material costume on iPhone is a Native fit finding.

## Brand

- The brand color is the seed. The scheme is generated from it, so `primary` stays recognisably the brand in light and dark.
- Dynamic color (the scheme from the user's wallpaper, Android 12 and later) replaces the brand color across the app. Ask first: "Use the wallpaper's colors instead of the brand color?" If the user says yes, keep the brand on the logo and the signature only, and keep the seeded scheme as the fallback for older devices.
- A brand typeface may carry the display and headline roles. Body, title, and label stay on the platform face (Roboto, or the device's system font).

## Tokens

**Color roles.** Every component reads a role, never a hex value.

| Role | Used for |
|---|---|
| `primary`, `onPrimary` | The one filled primary action, selected states |
| `primaryContainer`, `onPrimaryContainer` | The FAB, a selected chip, the bright spot |
| `secondaryContainer`, `onSecondaryContainer` | Tonal buttons, the active indicator in the navigation bar |
| `tertiary`, `tertiaryContainer` | A second hue for contrast with primary, only where the content needs it |
| `surface`, `onSurface`, `onSurfaceVariant` | The page, body text, secondary text |
| `surfaceContainerLowest` to `surfaceContainerHighest` | Depth, by tone: cards, sheets, the navigation bar, menus |
| `outline`, `outlineVariant` | Text field borders; dividers |
| `error`, `onError`, `errorContainer` | Errors and destructive actions only |

Generate the scheme from the seed with Material Theme Builder, which exports Compose, Views, Flutter, and CSS, or with `ColorScheme.fromSeed` in Flutter. Do not hand-pick the tones.

**Type scale.** Sizes in sp, line heights in parentheses.

| Role | Large | Medium | Small |
|---|---|---|---|
| Display | 57 (64) | 45 (52) | 36 (44) |
| Headline | 32 (40) | 28 (36) | 24 (32) |
| Title | 22 (28) | 16 (24), weight 500 | 14 (20), weight 500 |
| Body | 16 (24) | 14 (20) | 12 (16) |
| Label | 14 (20), weight 500 | 12 (16), weight 500 | 11 (16), weight 500 |

**Shape.** Extra small 4dp (text fields, top corners), small 8dp (chips, menus), medium 12dp (cards), large 16dp (FAB, navigation drawer), extra large 28dp (dialogs, bottom sheet top corners), full (buttons, search bar, badges).

**Elevation.** Levels 0, 1, 3, 6, 8, and 12dp. Shown as a tonal surface color in M3, not a bigger shadow. A shadow is for things that float over content: the FAB, menus, a dragged item.

**Spacing.** A 4dp grid. Screen margins 16dp on phones, 24dp on larger windows. Touch targets 48dp.

## Components

| Stack | Use |
|---|---|
| Jetpack Compose | `MaterialTheme(colorScheme, typography, shapes)`. `dynamicLightColorScheme` and `dynamicDarkColorScheme` on API 31 and later, the seeded scheme below that. `Scaffold`, `TopAppBar` with a scroll behavior, `NavigationBar` or `NavigationSuiteScaffold`, `Button` (the filled one), `FilledTonalButton`, `OutlinedButton`, `FloatingActionButton`, `ListItem`, `SearchBar`, `ModalBottomSheet`, `SnackbarHost`. |
| Android Views | `Theme.Material3.DayNight` and its `NoActionBar` variant, `DynamicColors.applyToActivitiesIfAvailable`, `MaterialButton` styles, `BottomNavigationView` or `NavigationRailView`, `MaterialToolbar`. |
| Flutter | `ThemeData(colorScheme: ColorScheme.fromSeed(seedColor: brand))`; Material 3 is the default since Flutter 3.16. `NavigationBar`, `FilledButton`, `FilledButton.tonal`, `SegmentedButton`, `SearchBar`, `ListTile`, `showModalBottomSheet`. Wallpaper color needs the `dynamic_color` package; ask before adding it. |
| React Native, Expo | `react-native-paper` 5 implements Material 3 if the project has it; ask before adding it. Without it, put the roles and type scale in the project's theme and use `Pressable` with `android_ripple`. |
| Ionic, Capacitor | `mode="md"` on Android. Map the roles onto `--ion-color-primary` and friends, and the type scale onto the app's text classes. |
| Web | The project's Material components if it has them. Otherwise the roles and type scale as CSS custom properties on the project's own components. |

## Do

- One filled button per screen for the primary action. Tonal for secondary, outlined or text for the rest.
- Lists as `ListItem` rows on the surface, with dividers only where groups need them.
- The top app bar changes to a container tone on scroll instead of drawing a shadow.
- Material Symbols for icons, one style (outlined, rounded, or sharp), filled only for the selected destination.
- Snackbars for feedback, with Undo when the action can be undone.
- Container transform, shared axis, and fade through for transitions; honor "Remove animations".

## Don't

- Don't put every row in a card. Cards are for items that stand alone: a photo, a plan, a document.
- Don't use `primary` as a background for large areas. It is for actions and selection.
- Don't mix shadow elevation and tonal elevation on the same kind of component.
- Don't keep `Purple40` and `Purple80` from the project template, or the default purple seed; the scheme starts from the brand.
- Don't mix in iOS-shaped switches, action sheets, or chevron back buttons.
- Don't use more than one FAB, or a FAB for a secondary action.

## Waives

Nothing. Material 3 is Android's native system, so every tell in [../tells.md](../tells.md) still applies.

## Check

- Light and dark, with dynamic color on and off if the app uses it, at font scale 2.0.
- Every component reads a role: search the changed files for hex values and `Color(0x` outside the theme.
- Predictive back on a device or emulator with Android 14 or later.
- Run the detector on the changed files. `template-theme` must not fire.
