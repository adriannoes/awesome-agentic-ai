# Profiles

A profile says what to run and what to skip for one kind of artifact. Pick the one that fits, name it in the Reviewed line, and list everything it skips under Not checked. A profile narrows the work. It never turns a skipped check into a pass, and it never relaxes the rules that do not bend.

A scope the user or the chart states ("desktop only", "light theme only", "no phones") narrows any profile the same way. Record it in the chart (the Platforms line) and record the waivers under Accepted, so the next run does not decide them again.

## Prototype or mock-up

A page or app that shows a design with sample data, usually one file.

Run:

- The detector (step 7). Hits that come from the brand (a brand gradient, a legend swatch that is not a status) go under Ask first, as step 4 says, and under Accepted once the user agrees.
- The DOM probe (see below) at the widths in scope. Default: 375, 768, 1280, and 1920 wide, as step 5 says.
- At most four screenshots: the main task screen, one detail view, one form or admin screen, and any width where the probe found overflow.

Skip, and list under Not checked:

- Widths and themes outside the stated scope, and 200% zoom unless reflow is in scope.
- The performance guide. Write `Performance: Not profiled.`
- The invented-numbers check, when the data is declared as sample data.
- The fresh-look sub-agent (`treat` and `style` only).

Add this check. The most common defect of a prototype is its own working notes on the user's screen: question ids, stakeholder names, "proposal", "to be confirmed", a question where a reason belongs. The probe lists them under `copy`. Pass the project's own words in `vocab`. Read them before judging looks.

Also read from the probe: glyphs that carry meaning by color alone (`meaningAlone`), tooltips (`tooltips` counts the elements with a tooltip attribute and how many are, or sit inside, a control: confirm that keyboard focus shows the tip and not only the mouse, or that the text is also in the label), and controls that look like buttons and do nothing.

## Live site

No source to read. Run the full pass in SKILL.md: four widths, dark, 200% zoom, the accessibility panel or Lighthouse, and the truthfulness tells in tells.md section 2. Run the detector on a saved copy of the page. Review one scope at a time, as web.md says.

## Web app with source

The full pass in SKILL.md. Use the detector on the source folders. The probe is optional: use it for the overflow, name, target and contrast numbers instead of reading them off screenshots.

## Design file (Figma and similar)

There is no code to run. Skip the detector, the probe, keyboard, focus, URL and overflow checks, and say so under Not checked.

Review one screenshot per distinct screen, not per state. Check the tells in tells.md sections 5, 6 and 7, contrast from the file's variables or sampled colors, text sizes, and whether loading, empty and error frames exist.

## Native app

No change. Use the iOS, Android and stack guides and a screenshot on a simulator, emulator or device.

## One pass, not many rounds

- Run the detector, the DOM probe and the screenshots as one command or script and read one compact result. Look at pictures only where a number or a tell needs eyes. Findings from the numbers need no picture.
- Cite line numbers from the files the user edits (the build sources), not from a generated or minified file. A line in a bundle tells the user nothing to change.
- In a long run, send one line of status after the first batch of tool calls.

## The DOM probe

`scripts/dom-probe.js` measures a rendered page in one pass and returns one JSON object: control names, pointer targets, contrast, clipped text, horizontal overflow, meaning by color alone, tooltips, and project words in the copy. It reads the page. It changes nothing.

Run it with whatever browser the agent already drives:

- Playwright: `await page.addScriptTag({ path: "<skill-dir>/scripts/dom-probe.js" }); const r = await page.evaluate(() => window.unslopProbe({ vocab: [] }));`
- A headless browser that dumps the DOM: add the file as a script, then a line that writes `JSON.stringify(unslopProbe())` into an element, and read it from the dump.

Run it after entrance animations end, or with reduced motion emulated, so text that fades in is measured at its final color.

Options: `root` (a CSS selector; the default is the open dialog, else the body), `vocab` (project words that should not appear in product copy), `minTarget` (smallest pointer target in px, default 24).

A hit is a lead, as with the detector. Open the screen, confirm it, then report it.

## Who does which step

- Scripts first. They cost no model time.
- A cheaper model may carry steps that follow a fixed list: running the commands, triaging detector hits against the Accepted list, and `follow-up` (check that each earlier finding is gone on the same screens, with the same pass or fail test).
- Keep on the main model: reading the product as three users (step 6), judging the generated look, severity, scores, the verdict, and the `treat` direction. Nothing else can decide whether a screen could belong to another product.
