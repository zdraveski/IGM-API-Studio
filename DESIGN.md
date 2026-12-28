---
name: "API Studio — Nixie Bench"
description: "Blackened riveted steel laboratory bench with plasma-orange Nixie telemetry, self-hosted condensed typography, and live Git-native API mechanics."
colors:
  plasma-orange: "#ff8a00"
  plasma-bright: "#f2b47c"
  plasma-filament: "#ffc78a"
  plasma-edge: "#e48430"
  plasma-trim: "#e49957"
  plasma-deep: "#422e23"
  nominal-green: "#4ed178"
  nominal-ink: "#84cf99"
  nominal-bg: "#153523"
  nominal-border: "#2c6d46"
  guard-red: "#f87171"
  guard-bg: "#2e1515"
  syntax-method: "#b583d1"
  syntax-template: "#d6965d"
  jwt-signature: "#7ec7e6"
  chassis-black: "#0f1315"
  code-recess: "#0c1012"
  chassis-field: "#121618"
  gunmetal-deep: "#15191b"
  chassis-steel: "#1c2021"
  gunmetal: "#232729"
  mesh-gray: "#3a3f42"
  steel-edge: "#4f5457"
  ink-muted: "#9b9d99"
  ink-primary: "#c0bfb8"
  ink-bright: "#d4d3cc"
  daylight-ground: "#e7e5de"
  daylight-bay: "#f4f2ec"
  daylight-border: "#b4b0a5"
  daylight-ink: "#1c2021"
  daylight-accent: "#b55400"
typography:
  display:
    fontFamily: "Sofia Sans Extra Condensed, sans-serif"
    fontSize: "4.1875rem"
    fontWeight: 700
    lineHeight: 1
    letterSpacing: "0.015em"
  headline:
    fontFamily: "Sofia Sans Extra Condensed, sans-serif"
    fontSize: "clamp(24px, 2.2vw, 34px)"
    fontWeight: 700
    lineHeight: 1.05
    letterSpacing: "0.025em"
  title:
    fontFamily: "Sofia Sans Extra Condensed, sans-serif"
    fontSize: "1.6875rem"
    fontWeight: 700
    lineHeight: 1
    letterSpacing: "0.03em"
  subtitle:
    fontFamily: "Finlandica Headline, Finlandica, sans-serif"
    fontSize: "1.1875rem"
    fontWeight: 400
    lineHeight: 1.35
    letterSpacing: "0em"
  body:
    fontFamily: "Finlandica Headline, Finlandica, sans-serif"
    fontSize: "0.96875rem"
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: "0em"
  label:
    fontFamily: "Sofia Sans Extra Condensed, sans-serif"
    fontSize: "1.125rem"
    fontWeight: 700
    lineHeight: 1
    letterSpacing: "0.04em"
    fontFeature: "tnum"
  code:
    fontFamily: "Google Sans Code, monospace"
    fontSize: "0.8125rem"
    fontWeight: 400
    lineHeight: 1.52
    letterSpacing: "0em"
  telemetry:
    fontFamily: "Google Sans Code, monospace"
    fontSize: "0.71875rem"
    fontWeight: 500
    lineHeight: 1.2
    letterSpacing: "0.05em"
    fontFeature: "tnum"
rounded:
  xs: "2px"
  sm: "3px"
  md: "4px"
  lg: "5px"
  xl: "6px"
  switch: "7px"
  full: "50%"
spacing:
  2xs: "4px"
  xs: "6px"
  sm: "10px"
  md: "14px"
  lg: "18px"
  xl: "24px"
  2xl: "28px"
  3xl: "48px"
components:
  switch-primary:
    backgroundColor: "{colors.plasma-deep}"
    textColor: "{colors.plasma-bright}"
    typography: "{typography.label}"
    rounded: "{rounded.switch}"
    padding: "11px 14px"
  switch-primary-hover:
    backgroundColor: "{colors.plasma-deep}"
    textColor: "#ffe2c2"
  switch-secondary:
    backgroundColor: "{colors.gunmetal}"
    textColor: "{colors.ink-primary}"
    typography: "{typography.label}"
    rounded: "{rounded.switch}"
    padding: "11px 14px"
  switch-secondary-hover:
    backgroundColor: "{colors.gunmetal}"
    textColor: "#ecece6"
  bench-tab:
    backgroundColor: "{colors.gunmetal}"
    textColor: "{colors.ink-primary}"
    typography: "{typography.label}"
    rounded: "{rounded.md}"
    padding: "8px 16px"
  bench-tab-selected:
    backgroundColor: "{colors.plasma-deep}"
    textColor: "{colors.plasma-bright}"
  steel-chip:
    backgroundColor: "{colors.gunmetal}"
    textColor: "{colors.ink-primary}"
    typography: "{typography.body}"
    rounded: "{rounded.md}"
    padding: "6px 12px"
  steel-chip-active:
    backgroundColor: "{colors.plasma-deep}"
    textColor: "{colors.plasma-bright}"
  proto-toggle:
    backgroundColor: "{colors.gunmetal}"
    textColor: "{colors.ink-muted}"
    typography: "{typography.label}"
    rounded: "{rounded.xl}"
    padding: "8px 10px"
  proto-toggle-active:
    backgroundColor: "{colors.plasma-deep}"
    textColor: "{colors.plasma-bright}"
  telemetry-pill-nominal:
    backgroundColor: "{colors.nominal-bg}"
    textColor: "{colors.nominal-ink}"
    typography: "{typography.telemetry}"
    rounded: "{rounded.sm}"
    padding: "5px 10px"
  steel-input:
    backgroundColor: "{colors.code-recess}"
    textColor: "{colors.ink-bright}"
    typography: "{typography.code}"
    rounded: "{rounded.sm}"
    padding: "7px 10px"
  section-bay:
    backgroundColor: "{colors.gunmetal}"
    textColor: "{colors.ink-primary}"
    rounded: "{rounded.lg}"
    padding: "24px 26px 26px"
  top-nav:
    backgroundColor: "{colors.gunmetal}"
    textColor: "{colors.ink-primary}"
    typography: "{typography.label}"
    padding: "0 6px"
---

# Design System: API Studio — Nixie Bench

## Overview

**Creative North Star: "The Nixie Bench"**

API Studio's visual world (`signals-instruments-nixie-laboratory-counter`, Full-Rack Telemetry Span, `seed:3d3d8a25c2f94d17`) is a precision blackened-steel laboratory instrument bolted into a continuous 19-inch bench rack. Rather than wrapping developer proof in cloud-SaaS dark-gradient hero cards, glowing neon blobs, or generic documentation templates, every surface reads as machined gunmetal, recessed phosphor glass, and warm plasma-orange telemetry driven by real zero-dependency code.

Physical materials stay strictly separated from semantic controls. Only optical hardware that benefits from authentic glass and brushed-metal photography ships as authored rasters: the six-tube borosilicate Nixie bridge (`00 · 06 · 14`) and the tileable blackened brushed-steel chassis grain. Every headline, navigation rail, switch cap, code editor, protocol toggle, diff viewer, dependency DAG, and oscilloscope trace is live semantic HTML, CSS, or runtime 2D canvas powered by API Studio's real `src/shared/` modules.

An opt-in **Daylight Schematic** toggle (`data-theme="daylight"`, accessible from the sticky telemetry bar, Section 2 header, and footer) switches the entire console end-to-end—including `.hero-chassis`, continuous slotted stainless bolt rails, brushed anodized aluminum switches/toggles, a dedicated warm-white ceramic & brushed-silver Daylight Nixie plate (`nixie-tubes-light.webp` + `.png` fallback), architectural light-plotter oscilloscope, drafting-paper code inkwells, and `<dialog>` lightbox—into a cohesive Braun/Tektronix brushed-aluminum and warm parchment bench.

**Key Characteristics:**
- Continuous side-bolted rack rails with slotted screws, corner dome rivets, and engraved PCB navigation traces.
- Warm blackened-steel chassis grounds calibrated to green-slate gunmetal rather than cold blue-black SaaS dark mode.
- Plasma orange reserved exclusively for live signal states, active detents, focus rings, and illuminated telemetry filaments.
- Condensed industrial display engravings paired with crisp technical sans prose and self-hosted monospace code cutouts.
- Zero external runtime CDNs: all fonts (`WOFF2`), engine modules, and rasters ship self-hosted under a locked-down CSP (`font-src 'self'; connect-src 'none'`).
- Verified visual-world plate provenance and authentic v2.0.2 Orca screenshots—zero fabricated logos, testimonials, or invented telemetry.

### Visual Asset & Plate Provenance

All shipping rasters trace directly to either the approved Full-Rack Telemetry Span comp (`.impeccable/mocks/comp-2.png`, `1344x756`, file SHA-256 `1ffbd1cd69cf0920cfba50c9f2a9bcdf668a5875d19e20bcf8bfb34385443398`, pixel SHA-256 `be03305c564c5db54f8b85ed29d25ede14f109ea6dc7dd62355eed84c0f6dc7a`) or shipped v2.0.2 Orca captures:

- **Six-Tube Nixie Counter Plate — Dark** (`docs/assets/plates/nixie-tubes.webp` + `.png` fallback via `<picture>`, `1316x344`, WebP SHA-256 `2aeb5a014c358a2db8ef495918bc6c2aeb087d594d8cdfcf55eac003847eb815` with companion `nixie-tubes.webp.json`, PNG SHA-256 `6038a1bf0c1281af34f0dfae8e2544f9ad027ca49050465e5129eed8f04e142a`, comp-region score `0.868`): Authored raster plate depicting six cylindrical borosilicate glass Nixie tubes and wire anode mesh displaying `00 · 06 · 14` (`RUNTIME DEPS · PROTOCOLS · CODEGEN LANGS`), loaded with `fetchpriority="high"`.
- **Six-Tube Nixie Counter Plate — Daylight** (`docs/assets/plates/nixie-tubes-light.webp` + `.png` fallback via `<picture>`, `1316x344`, WebP SHA-256 `70daeaa714d4f850f94c1a3e1594a592f1533282e4a89a4a6736628f232b4c4b` with companion `nixie-tubes-light.webp.json`, PNG SHA-256 `e8b87d97a99a0b5021e53c9a63a076a6c655ddfdb97d179e1312d9571e4aaa81`): Matched daylight warm-white alabaster ceramic & brushed-silver aluminum plate aligning 1:1 with `nixie-tubes.webp` for seamless `data-theme="daylight"` hero polarity, loaded lazily on Dark visits and warmed on toggle hover/focus, carrying companion conversion provenance metadata.
- **Blackened Brushed Steel Texture Plate** (`docs/assets/plates/steel-texture.png`, `520x220`, SHA-256 `96d6a751dfa6cfe731dd26eecbd9041c3d85dbb44a9167c9668f74647cf1b9ca`, comp-region score `0.9835`): Tileable horizontal-grain steel surface patch tiled across `.hero-chassis`, `.chassis-body`, `.band-thesis`, `.band-nixie-bridge`, and `.section-bay`.
- **Runtime Oscilloscope Canvas** (`#hero-scope`, `856x320`, `docs/hero-scope.js` and `docs/app.js`, marked `codeDrawn: true` in `.impeccable/build/spec.json`): Code-drawn `14x8` telemetry graticule with three-pass plasma waveform that redraws dynamically when switching hero protocols.
- **Shipped Orca Plugin Screenshots** (`docs/assets/screenshots/screenshot-*.webp` + `.png` fallbacks, `1600x1000`): Six authentic v2.0.2 Orca Dark and Light captures (`screenshot-dark`, `screenshot-light`, `screenshot-graphql-dark`, `screenshot-graphql-light`, `screenshot-grpc-mcp-dark`, `screenshot-tools-dark`), each carrying a companion `.webp.json` conversion provenance sidecar.

## Colors

The palette pairs warm blackened green-slate steel surfaces with restrained plasma-orange electrical illumination and emerald-green verification telemetry. Where the initial direction brief sketched neutral charcoal values (`#0E0E10`, `#1C1F24`, `#3A3D42`, `#A6ACB4`), the shipped stylesheet calibrated chassis neutrals to the approved comp's warmer blackened-steel undertone (`#0f1315`, `#1c2021`, `#232729`, `#3a3f42`, `#4f5457`) and warm bone-steel ink (`#c0bfb8`), while keeping plasma orange (`#ff8a00`) verbatim.

### Primary
- **Plasma Orange** (`#ff8a00`): Core electrical accent used for `:focus-visible` outlines, text selection wash (`rgba(255, 138, 0, 0.34)`), editor carets, list markers, and primary oscilloscope/switch glow blooms.
- **Plasma Bright** (`#f2b47c`): Warm backlit highlight tone for active switch caps (`#e4b282`–`#f4b77b`), selected tab/chip text (`#f6c99a`), and active protocol toggle labels (`#d49e6e`).
- **Plasma Filament** (`#ffc78a`): Hot filament core for the oscilloscope center stroke (`2px`), active anchor tab-bar highlight center (`#ffc88a`), and primary switch hover edges (`#ffd09a`).
- **Plasma Edge** (`#e48430`): Warm amber hairline used on focused inputs (`#d6853c`) and recessed accent monitor rules (`#d9883b`).
- **Plasma Trim** (`#e49957`): Active border stroke for selected bench tabs, active steel chips, active channel buttons, selected DAG nodes, and toast notifications.
- **Plasma Deep** (`#422e23`): Heated dark-copper backing for the primary `INSTALL IN ORCA` switch housing, active protocol toggle row, and selected tab/chip surfaces (`#3e3026`–`#2e241d`).

### Secondary
- **Nominal Green** (`#4ed178`): Illuminated verification LED in the top-right `88/88 TESTS` status plaque and live engine status indicators.
- **Nominal Ink** (`#84cf99`): High-legibility phosphor green text inside nominal telemetry pills, latency readouts, JSON leaf values, and hero status badge (`#7cc490`).
- **Nominal Background** (`#153523`): Recessed dark-emerald fill for nominal status plaques, response badges (`#173624`), active DEV environment pills, and upstream DAG nodes (`#112218`).
- **Nominal Border** (`#2c6d46`): Hairline framing for nominal status badges (`#306f48`), telemetry pills (`#2e6e48`), and upstream chain highlights (`#2f7d4e`).
- **Guard Red** (`#f87171`): Destructive environment warning LED in the `PROD LOCK` banner (paired with `#b54542` border, `#fca5a5` pill text, and `#fbd0cf` warning copy).
- **Guard Background** (`#2e1515`): Recessed crimson surface for the PROD safety guard banner and active `PROD LOCK` toggle (`#3d1818`).

### Tertiary
- **Syntax Method** (`#b583d1`): Cool violet-magenta syntax token reserved for HTTP verbs (`POST`, `GET`), GraphQL operations, DAG method tags (`#c692e3`), and JWT payload headings (`#c49be8`).
- **Syntax Template** (`#d6965d`): Warm ochre-amber token for `{{variable}}` interpolation spans, inline `<code>` badges (`#f0bc88`), and JSON capture path labels (`#f0b982`).
- **JWT Signature** (`#7ec7e6`): Crisp cyan-steel heading accent used solely to differentiate the Base64URL signature segment from header (`#f08e68`) and payload (`#c49be8`) in the 3-part JWT inspector.

### Neutral
- **Chassis Black** (`#0f1315`): Deepest page shell ground (`--chassis-black`) framing the outer rack and viewport edges.
- **Code Recess** (`#0c1012`): Darkest recessed terminal well behind interactive `.code-input` textareas, `.code-display` outputs, `.diff-viewer` panes, and `.steel-input` fields.
- **Chassis Field** (`#121618`): Primary tiled steel backdrop behind `.hero-chassis`, `.chassis-body`, and the `#hero-scope` oscilloscope phosphor bed (`#121617`).
- **Gunmetal Deep** (`#15191b`): Recessed table headers, lower bezel shadow gradients, and inactive switch channels (`#141719`).
- **Chassis Steel** (`#1c2021`): Dominant blackened-steel mid-dark surface (`--chassis-steel`) calibrated directly to `comp-2.png` coverage (`87.9%`).
- **Gunmetal** (`#232729`): Machined instrument bay housing (`#25292b` to `#1d2123`), top rail plaques (`#2b2f32` to `#1f2326`), and inactive control bodies (`#2a2e31` to `#1f2326`).
- **Mesh Gray** (`#3a3f42`): Structural internal seams, tab-bar dividers (`#383d40`), recessed monitor top rules (`#353b3e`), and inactive toggle tracks (`#3c4144`).
- **Steel Edge** (`#4f5457`): Chamfered outer border highlight on riveted section bays (`#454a4d`), plaques (`#4d5255`), buttons (`#4f5457`), and engraved PCB trace lines (`#474d50`–`#585e61`).
- **Ink Muted** (`#9b9d99`): Secondary readouts (`#9da29e`), code comments (`#838c89`), diff stats (`#9ca29f`), and footer metadata (`#939895`).
- **Ink Primary** (`#c0bfb8`): Warm bone-steel primary ink for the hero display headline (`#c1c0b8`), bay titles (`#c3c2bb`), navigation links (`#c8c8c1`), and body copy (`#b1b3ae`–`#c0bfb8`).
- **Ink Bright** (`#d4d3cc`): Elevated light-steel ink for section headings (`#d2d1ca`), emphasized spec cells (`#e6e7e1`), and interactive hover labels (`#ecece6`).
- **Daylight Ground** (`#e7e5de`): Opt-in Daylight Schematic (`data-theme="daylight"`) brushed anodized aluminum background replacing the blackened-steel chassis end-to-end.
- **Daylight Bay** (`#f4f2ec`): Warm drafting-sheet surface gradient (`#f4f2ec` to `#eae7df`) for instrument bays, hero housings, and footer in Daylight Schematic mode.
- **Daylight Border** (`#b4b0a5`): Technical rule border for bays and controls (`#aca79b` / `#c8c4b8`) in Daylight Schematic mode.
- **Daylight Ink** (`#1c2021`): Primary graphite ink (`#14181a` headings, `#2c3235` secondary prose) maintaining WCAG AA contrast on Daylight bays.
- **Daylight Accent** (`#b55400`): Burnt-amber accent rule and inline code/channel ink (`#8f3e00` / `#964100`) adapting plasma orange for daylight legibility.

### Named Rules

**The Plasma-for-Signal Rule.** Plasma orange (`#ff8a00` through `#ffc78a`) and its heated copper backing (`#422e23`) illuminate only active states, primary calls to action, live telemetry waveforms, focus rings, and interactive highlights; decorative chassis chrome stays strictly gunmetal and steel. Audit test: removing plasma orange from inactive chrome leaves every structural panel intact while active controls lose their lit filament cue.

**The Steel-Over-Gradient Rule.** Never wash backgrounds in purple/blue SaaS radial glows or multi-hue hero gradients. Every panel surface uses a subtle top-lit gunmetal value step (`#25292b` to `#1d2123`) over the tileable `steel-texture.png` plate so light reads as overhead bench illumination on brushed metal.

**The End-to-End Daylight Aluminum Rule.** Dark blackened steel is the default polarity (`meta[name="color-scheme"]` defaults to `dark`). When a visitor opts into Daylight Schematic (`localStorage` key `api-studio-theme=daylight`), the entire console transitions end-to-end (using a circular clip-path View Transition when motion is permitted) into brushed anodized aluminum (`#e4e1d8`–`#f6f4ee`), continuous machined stainless slotted rack bolts, the matched warm-alabaster & silver-socket Daylight Nixie plate (`nixie-tubes-light.webp` + `.png` fallback), Braun-inspired burnt-amber primary action caps (`#c04e00`–`#a43e00` with `#fffaf4` ink, hover `#b44600`–`#943600` with `#ffffff` ink, WCAG AA `>= 4.67:1` across every gradient stop) and warm amber-ivory selected tabs/chips (`#fff5e9`–`#f9e1c4` with `#6e2900` ink), light architectural drafting inkwells (`#fbfaf6` with `#181e21` ink), and a light-grid plotter oscilloscope (`#c95400` copper filament).

## Typography

**Display Font:** `Sofia Sans Extra Condensed, sans-serif` — self-hosted variable `WOFF2` (`100 900`, `font-display: swap`, `docs/assets/fonts/sofia-sans-extra-condensed-{latin,latin-ext}.woff2`). Narrow, upright industrial proportions evoke stamped rack faceplates and allow long technical headings to span wide bays without wrapping.

**Body Font:** `Finlandica Headline, Finlandica, sans-serif` — self-hosted variable `WOFF2` (`100 900`, `font-display: swap`, `docs/assets/fonts/finlandica-{latin,latin-ext}.woff2`). Clean humanist-technical legibility calibrated to the comp subtitle; built at weight `400` (stepped up from the spec matcher's `300` ranking) to hold crisp contrast on dark steel.

**Code & Telemetry Font:** `Google Sans Code, monospace` — self-hosted variable `WOFF2` (`100 900`, `font-display: swap`, `docs/assets/fonts/google-sans-code-{latin,latin-ext}.woff2`). Open apertures and tabular figures keep `.http` payloads, hex dumps, diffs, and millisecond timings effortless to scan; built at weight `400`–`500` (stepped up from the spec matcher's `300` ranking) for dark-background readability.

### Hierarchy
- **Display** (`700`, `4.1875rem` / `calc(67 / 1344 * 100cqw)` desktop, `clamp(36px, 10.5vw, 50px)` mobile, line-height `1`, tracking `0.015em`, uppercase): Reserved solely for the primary hero nameplate (`PLAIN-TEXT API BENCH FOR ORCA`).
- **Headline** (`700`, `clamp(24px, 2.2vw, 34px)`, line-height `1.05`, tracking `0.025em`, uppercase): Major below-the-fold instrument bay headings, paired on non-flush bays with a trailing `1px` engraved steel rule (`::after`).
- **Title** (`700`, `1.6875rem` / `calc(27 / 1344 * 100cqw)` desktop, `22px` mobile and channel headers, line-height `1`, tracking `0.03em`, uppercase): Sub-bay headers (`.HTTP WORKBENCH`, `PROTOCOL SELECTOR`, `GIT-NATIVE 3-WAY MERGE`, active channel title).
- **Subtitle** (`400`, `1.1875rem` / `calc(19 / 1344 * 100cqw)` desktop, `15px` mobile, line-height `1.35`): Single-line hero summary directly below the display nameplate.
- **Body** (`400`, `0.96875rem` / `15.5px` section leads, `14px`–`14.5px` specs, comparison tables, and install steps, `13.5px` chips, line-height `1.5`, max-width `72ch`): Concise engineering explanations and scannable specification lists.
- **Label** (`600`–`700`, `1.125rem` / `18px` tabs, `15px`–`23.5px` across nav links, switch caps, Nixie legends, protocol toggles, and monitor labels, line-height `1`, tracking `0.025em`–`0.05em`, uppercase, `tabular-nums`): All engraved faceplate controls and panel labels.
- **Code** (`400`, `0.8125rem` / `13px` interactive editors, `16px` hero code preview, `12.5px`–`12.8px` read-only code displays and diffs, line-height `1.52`): Plain-text `.http`, `.graphql`, `.proto`, JSON, JWT, and CLI install strings.
- **Telemetry** (`500`, `0.71875rem` / `11.5px` telemetry pills and waterfall rows, `11.2px` hero status badge, `12px` panel readouts, line-height `1.2`, tracking `0.04em`–`0.05em`, `tabular-nums`): Machine readouts, line-diff counters, millisecond timings, and verification badges.

### Named Rules

**The Condensed-Engraving Rule.** Every uppercase faceplate label, tab, switch cap, and bay heading uses `Sofia Sans Extra Condensed` at weight `600`–`700` with `0.015em`–`0.05em` tracking; prose paragraphs and code never use the condensed face.

**The Tabular-Telemetry Rule.** Every numeric readout—test pass counts (`88/88 TESTS`), response latencies (`18 MS`), diff counters (`+4 / -2 lines`), byte counts, and waterfall rows—must declare `font-variant-numeric: tabular-nums` so live interactive updates never jitter horizontal layout.

## Layout

The page is engineered as one continuous vertical instrument rack with two coordinated layout regimes:

1. **First Viewport — Measured Full-Rack Telemetry Span (`> 920px`):** `.hero-chassis` locks to the `1344 / 756` (`16:9`) comp aspect ratio inside a `max-width: 1680px` console shell with `container-type: inline-size`. Left and right bolted rack rails occupy `2.08%` width each, framing four horizontal bands: the top telemetry rail (`10.18%` height), thesis nameplate span (`18.65%`), Nixie counter bridge (`30.82%`, centering the `54.76%`-wide Nixie plate between symmetric `15.33%` action switches), and an asymmetric two-bay bench (`69.72%` live `.HTTP WORKBENCH` + live-sweep oscilloscope beside a `21.65%` closed `PROTOCOL SELECTOR` switch bank and `OS KEYRING` plaque), with the `GIT-NATIVE 3-WAY MERGE` bay peeking at `94.60%` height. All `24` hero regions scale proportionally in `cqw` (`calc(px / 1344 * 100cqw)`).
2. **Continuous Working Rack (Below the Fold):** `.chassis-body` continues the `2.08%` bolted side rack rails with matching slotted machined screws (`data:image/svg+xml` tiled every `72px` in both blackened steel and Daylight stainless steel) and nests `.chassis-inner` (`margin-inline: 2.08%; padding: 0 1.64%`, `28px` vertical section gap, `48px` bottom breathing room). A state-aware sticky telemetry bar (`#sticky-telemetry-bar`) with a scroll-driven progress rail appears smoothly once scrolled past the hero. Section 2 (`#merge-lab`) attaches flush (`margin-top: -1px`; `border-radius: 0 0 5px 5px`) to the hero's peeking bottom edge.

### Grid Proportions & Spacing Rhythm
- **Spacing Scale:** `4px` (`2xs`, field rows), `6px` (`xs`, pills and tab buttons), `10px` (`sm`, code inset and DAG steps), `14px` (`md`, lab grids and toolbars), `18px` (`lg`, bay headers and mobile section gap), `24px` (`xl`, outer bay padding `24px 26px 26px`), `28px` (`2xl`, desktop section rhythm), `48px` (`3xl`, rack footer clearance).
- **Lab & Feature Grids:** 3-way merge inputs (`repeat(3, minmax(0, 1fr))`, `14px` gap), dual live labs and merge outputs (`repeat(2, minmax(0, 1fr))`, `14px` gap), 6-Protocol Switchboard + Request Chain DAG (`1.45fr / 1fr`, `20px` gap), Shipped Specs + Install Console (`1.25fr / 1fr`, `20px` gap), Screenshot Gallery (`repeat(3, minmax(0, 1fr))`, `16px` gap), and 3-Part JWT Anatomy (`repeat(2, minmax(0, 1fr))` with full-span signature row, `10px` gap).

### Responsive Breakpoints
- **Desktop Comp Reference (`1344px`–`1680px` framed):** Full `16:9` measured hero rack with side rails and multi-column instrument bays (`max-width: 1680px` studio frame on ultrawide monitors).
- **Tablet Collapse (`<= 1080px`):** All 2-column and 3-column lab grids, asymmetric bay pairs, and channel readouts collapse to `1fr`; the screenshot gallery steps down from 3 columns to `2` columns (`repeat(2, minmax(0, 1fr))`).
- **Mobile & Narrow Tablet Vertical Rack (`<= 920px`, verified at `900px` and `390px` with zero horizontal overflow and `44px+` touch targets):** `.hero-chassis` drops its fixed `16:9` aspect ratio and switches to a 3-column CSS Grid (`padding: 14px 14px 20px; gap: 10px 6px`). Decorative desktop rack rails, horizontal band wrappers, PCB traces, and bottom peek housing hide; all semantic regions flow in explicit `order: 1..20` sequence with corner rivets anchored to their plaques/switches, single-row `44px` top nav, full-width `1316/344` Nixie plate above clickable 3-up jump legends, compact `fit-content` status badge, 5 protocol toggle rows, and `OS KEYRING` plaque. `.spec-table` converts rows into labeled stacked blocks and `.gallery-grid` / `.jwt-parts` collapse to `1fr`.

## Elevation & Depth

Depth models physical bench machining rather than floating SaaS cards. Outer instrument bays stand proud off the blackened-steel rack with crisp `1px` top specular highlights and grounded contact drop shadows. Code editors, terminal displays, oscilloscope screens, and the Nixie tube socket trough recess inward via dark inset shadows. Inside any `.section-bay`, sub-panels (`.monitor-box`, `.jwt-card`, `.timing-panel`) never stack boxed cards inside cards; they sit flat on the bay surface separated only by a `2px` top hairline rule (`#353b3e`, or `#d9883b` for primary outputs).

### Shadow Vocabulary
- **Bay Elevation (`bay-lift`):** `inset 0 1px 0 rgba(255, 255, 255, 0.08), 0 6px 18px rgba(0, 0, 0, 0.58)` — Machined gunmetal outer section bays resting on the steel chassis.
- **Plaque / Switch Seating (`switch-seat`):** `inset 0 1px 0 rgba(255, 255, 255, 0.16), inset 0 -1px 0 rgba(0, 0, 0, 0.65), 0 2px 6px rgba(0, 0, 0, 0.72)` — Bolted control switches and top-rail nameplates.
- **Primary Plasma Bloom (`plasma-glow`):** `0 0 11px rgba(255, 146, 56, 0.62), inset 0 2px 3px rgba(255, 224, 184, 0.20), inset 0 -2px 3px rgba(0, 0, 0, 0.52)` — Illuminated cap on `INSTALL IN ORCA` (intensifying to `0 0 16px rgba(255, 138, 0, 0.72)` on hover).
- **Active Toggle Glow (`toggle-lit`):** `0 0 9px rgba(255, 146, 56, 0.34), inset 0 0 8px rgba(255, 138, 0, 0.14), inset 0 1px 0 rgba(255, 224, 184, 0.22)` — Active protocol switch row with lit amber LED and sliding knob (`0 0 8px rgba(255, 160, 64, 0.90)`).
- **Recessed Screen Cutout (`recess-screen`):** `inset 0 2px 10px rgba(0, 0, 0, 0.85), 0 1px 0 rgba(255, 255, 255, 0.06)` — Sunken workbench screen, Nixie trough (`inset 0 2px 12px rgba(0, 0, 0, 0.9)`), and toggle tracks.
- **Toast Float (`toast-float`):** `0 8px 24px rgba(0, 0, 0, 0.7)` — Fixed bottom-right clipboard confirmation rail.
- **Lightbox Modal (`modal-deep`):** `0 24px 64px rgba(0, 0, 0, 0.85)` paired with `rgba(6, 9, 10, 0.82)` backdrop and `backdrop-filter: blur(4px)` on `.shot-lightbox::backdrop`.

### Motion & Tactile Grammar
- **Authored Focal Moment (Live Sweep Oscilloscope & Waveform Morph):** `#hero-scope` runs a continuous `requestAnimationFrame` carrier sweep with a phosphor trigger beam and smooth `360ms` exponential ease-out (`cubic-bezier(0.16, 1, 0.3, 1)`) waveform morph when switching protocols. Power pauses offscreen via `IntersectionObserver` and `visibilitychange`, halts on `prefers-reduced-motion: reduce`, and exposes a keyboard-accessible `PAUSE`/`RESUME` control (WCAG 2.2.2).
- **Control Feedback & State Continuity:** Snappy damped transitions (`120ms`–`240ms`, `cubic-bezier(0.16, 1, 0.3, 1)`) across borders, colors, inner press detents (`scale(0.975)`), unified zero-jump protocol toggle knob slide (`220ms`), CSS Anchor Positioning tab bar (`left: anchor(left); width: anchor-size(width)`), telemetry acknowledgment rings (`.is-pulsed`), and `RUN CHAIN DEMO` sequential DAG signal pulses + staggered left-to-right waterfall bar fills. Hover effects animate only inner media (`.shot-frame:hover img { scale(1.028) }`) so hit boxes never shift under pointers.
- **View Transitions & Scroll-Driven Motion:** Circular clip-path View Transitions morph Dark ↔ Daylight (`460ms`), `view-transition-class: shot-card` smoothly rearranges filtered screenshots, scroll-driven CSS timelines power the sticky progress bar (`animation-timeline: scroll(root)`), bay/gallery arrivals (`animation-timeline: view()`), and horizontal/vertical scrollability edge masks (`@property --fade-start / --fade-end`), while `<dialog>` and toasts animate via `@starting-style` and `transition-behavior: allow-discrete`.
- **Accessibility Overrides:** Persistent and spatial animations opt in cleanly inside `@media (prefers-reduced-motion: no-preference)` (avoiding jarring global `0.01ms` overrides so color/state transitions stay legible while spatial movement and loops stop); `@media (forced-colors: active)` remaps active indicators and borders to `CanvasText` and `Highlight`.

### Named Rules

**The Recessed-Cutout Rule.** Never nest elevated cards inside a `.section-bay`. Any code editor, diff viewer, JWT panel, or timing waterfall inside a bay must sit flat under a `2px` top hairline (`#353b3e` neutral, `#d9883b` primary output) with sunken `#0c1012` terminal wells.

**The Mechanical-Detent Rule.** Every routine control transition stays crisp (`120ms`–`240ms`, `cubic-bezier(0.16, 1, 0.3, 1)`), and reversible without bounce or overshoot—controls click into place like physical bench relays rather than springing like playful mobile widgets (authored full-canvas transitions such as the `360ms` waveform morph and `460ms` circular theme reveal remain cleanly damped).

## Shapes

Form language is crisp, chamfered industrial metalwork with tight corner radii (`2px`–`7px`) and strictly circular hardware fasteners (`50%`):
- **Micro Recesses (`2px`):** Oscilloscope frame, toggle slider knobs, Nixie legend strip, active tab bar, and waterfall timing bars.
- **Instrument Plaques & Wells (`3px`):** Brand plaque, status plaque, keyring plaque, Nixie trough, code wells, inputs, mini buttons, and telemetry pills.
- **Control Surfaces (`4px`):** Bench tabs, filter chips, protocol channel buttons, DAG nodes, gallery frames, install command box, and hero bay housings.
- **Outer Chassis Bays (`5px`):** Below-the-fold `.section-bay` containers, `.bench-footer`, hero status badge, and skip link.
- **Hardware Toggles & Dialogs (`6px`):** Hero protocol switch rows and full-resolution screenshot `<dialog>`.
- **Action Switch Housings & Caps (`7px`):** Riveted `INSTALL IN ORCA` and `COPY CLI INSTALL` switch plates and recessed caps.
- **Fasteners & Pilot Indicators (`50%`):** Slotted rack screws (`.screw` with rotated `-28deg` slot), radial-gradient dome rivets (`.rivet`), status LEDs, and engraved PCB trace terminal nodes (`.trace-node`).
- **Iconography:** Strictly custom inline SVG paths (`28x28` `{⚡}` brand mark in `#ff9a3c` with `drop-shadow(0 0 5px rgba(255, 138, 0, 0.55))` and `16x16` padlock in `#9a9c97`); never use emoji or icon-font glyphs in UI chrome.

## Components

### Riveted Action Switches (`.switch-btn--primary`, `.switch-btn--secondary`)
Tactile double-framed bench pushbuttons mounted with four corner dome rivets and a nested inner switch cap.
- **Primary (`INSTALL IN ORCA`):** `7px` outer housing (`#4a413c` to `#302925`, `1.5px solid #544b45`), inner `.switch-cap` (`#433933` to `#2f2824`, `2.5px solid #f4b77b`, `#e4b282` uppercase condensed label, `11px` plasma bloom). Hover brightens border to `#ffd09a`, text to `#ffe2c2`, and bloom to `18px`; `:active` scales inner `.switch-cap` (`scale(0.975)`) while keeping the outer hit box fixed; `:focus-visible` shows `2px solid #ff8a00` offset `2px`.
- **Secondary (`COPY CLI INSTALL`):** `7px` brushed dark-steel housing (`#35393c` to `#212527`, `1.5px solid #4a4f52`), inner cap (`#33373a` to `#222629`, `2px solid #121517`, `#bebfb8` label). Hover raises text to `#ecece6` and edge highlight; click temporarily confirms `CLI COPIED` with a bottom-right toast.

### Protocol Selector Hardware Toggle Bank (`.proto-toggle`)
Five stacked industrial rocker-slide rows (`HTTP`, `GRAPHQL`, `GRPC`, `MCP`, `WS / SSE`) pairing a pilot LED, uppercase condensed label, recessed slider track with knurled metallic knob, and mounting screw.
- **Inactive:** `6px` radius, `1.5px solid #52575a`, steel gradient `#33373a` to `#212528`, `#a9aba5` text, dark recessed LED and left-parked steel knob. Hover lifts border to `#70767a` and label to `#e2e2db`.
- **Active (`.is-active`, `aria-pressed="true"`):** `1.5px solid #e4ad7c`, heated copper gradient `#433a34` to `#322a25`, `#efc093` label, lit amber LED (`#ffebd0` to `#c76b1c`), and right-shifted glowing amber knob (`transform: translateX(148%)` over `220ms`, `#ffe0a8` to `#e09141`, `0 0 8px rgba(255, 160, 64, 0.90)`). All 5 toggle rows share identical outer geometry and padding so activating any row produces zero layout shift while updating the workbench title, snippet, status badge, and live oscilloscope waveform.

### Bench Tabs with Anchor Indicator (`.bench-tabs`, `.bench-tab`)
WAI-ARIA tablist (`focusgroup="tablist nomemory"`, roving `tabindex`, `hidden="until-found"` with `beforematch` reveal) switching live engine labs.
- **Resting:** `4px` radius, `8px 16px` padding, `1px solid #414649`, gunmetal gradient `#2b2f32` to `#202426`, `18px` bold condensed uppercase `#b4b5af`. Hover brightens to `#ecece6` with `#6a7074` border.
- **Selected (`.is-selected`, `aria-selected="true"`):** Declares `anchor-name: --active-bench-tab`, `border-color: #e49957`, copper fill `#3e3026` to `#2e241d`, `#f6c89a` text, underlined by a `3px` plasma gradient bar (`#e57e19`, `#ffc88a`, `#e57e19`) sliding smoothly beneath the active tab.

### Steel Chips, Mini Buttons & Secret-Mask Switch (`.steel-chip`, `.steel-mini-btn`, `.mask-switch`)
Compact utilitarian switches for presets, filters, copy actions, and secret masking.
- **Steel Chip:** `4px` radius, `6px 12px` padding, `13.5px` body font, `1px solid #44494c`, gunmetal `#2a2e31` to `#1f2326`, `#b7b8b2` text. Active state switches to `#e49957` border, copper gradient, and `#f6c99a` text.
- **Mini Button:** `3px` radius, `5px 11px` padding, `15px` bold condensed uppercase, `#4f5457` border (`#e49957` and `#f6c99a` for `.steel-mini-btn--amber`).
- **Mask Switch:** Visually hidden native `<input type="checkbox">` driving a `44x22px` recessed `3px` track (`#14181a`) with a `16x16px` square detent knob sliding `22px` right and illuminating `#ffa348` inside a `#281b12` track when checked; keyboard focus mirrors the `2px solid #ff8a00` focus ring onto `.mask-track`.

### Telemetry Plaques, Nominal Badges & Safety Guard (`.status-plaque`, `.telemetry-pill`, `.env-pill`, `.prod-warning-banner`)
High-signal readouts communicating live verification counts, execution status, and destructive-send locks.
- **Nominal Pills & Badges:** `3px`–`5px` radius, `5px 10px` padding, `11.5px` monospace `tabular-nums`, `#143222` / `#173624` background, `1px solid #2e6e48` / `#306f48`, `#84cf99` / `#7cc490` ink, optionally paired with an `8px` `#4ed178` LED dot. Amber variant uses `#332215` fill, `#8c5628` border, and `#f3bd87` text.
- **Environment Guard Pills & PROD Banner:** `DEV` (nominal green), `STAGING` (amber `#362514` / `#d68a38` / `#f5be82`), and `PROD LOCK` (red `#3d1818` / `#d9534f` / `#fca5a5`). Activating `PROD LOCK` reveals `.prod-warning-banner` (`#2e1515` fill, `1px solid #b54542`, `#fbd0cf` copy, `#f87171` LED).

### Recessed Monitors, Inputs, Diff Viewer & Chain DAG (`.monitor-box`, `.code-input`, `.diff-viewer`, `.dag-node`)
Working data panes embedded flush inside outer riveted bays.
- **Monitor Cutout:** Transparent container headed by a `2px` top hairline (`#353b3e` neutral; `#d9883b` primary output), `15px` uppercase condensed label, and `1px solid #242a2c` bar divider.
- **Code Inputs & Steel Inputs:** `#0c1012` background, `1px solid #272d30` (`#2c3336` text inputs), `3px` radius, `13px` / `12.5px` monospace `#d6dad8`, `#ff8a00` caret; `:focus` illuminates border to `#d6853c`.
- **Unified Diff Viewer:** `#0c1012` scrolling code well (`max-height: 360px`) with line-level semantic tints (`rgba(46, 138, 82, 0.22)` + `#9ee0b0` additions, `rgba(185, 62, 54, 0.24)` + `#f4a4a0` removals, `#9da4a1` context).
- **Request Chain DAG:** Clickable `4px` node buttons (`#111618`, `1px solid #3c4245`) connected by `2x12px` vertical bus bars (`#4f5659`, lighting `#ff9c42` along active chains); upstream dependencies tint nominal green (`#112218`, `#2f7d4e`), selected target highlights amber (`#231912`, `#e49957`), updating a 5-phase horizontal timing waterfall below.

### Top Telemetry Rail (`.brand-plaque`, `.top-nav`, `.status-plaque`)
Full-span riveted header band linking the brand nameplate, circuit-node navigation, and test verification plaque with engraved horizontal PCB traces (`1px` lines at `20%`, `50%`, `80%` height plus hollow circular terminal pads).
- **Navigation Links:** Five uppercase condensed anchors (`WORKBENCH`, `PROTOCOLS`, `MERGE`, `SECURITY`, `DOCS`) bracketed by an active amber pilot dot (`#ff9c40`) and a steel terminal node, shifting from `#c8c8c1` to `#f3c497` on hover or active state.

### Signature Component: Six-Tube Nixie Bridge & Live Amber Oscilloscope (`.nixie-bay`, `#hero-scope`)
The defining focal pair of the Nixie Bench visual world.
- **Nixie Counter Bridge:** Centered `55.64%`-wide riveted bezel housing the `1316x344` borosilicate glass tube plate (`00 · 06 · 14`) over a recessed three-compartment legend strip (`RUNTIME DEPS`, `PROTOCOLS`, `CODEGEN LANGS`).
- **Live Amber Oscilloscope:** Recessed `#121617` canvas (`1px solid #262c2e`, `2px` radius) drawing a `14x8` telemetry grid, graduated crosshairs, and a multi-burst damped sine wave rendered in three concentric amber phosphor passes (`10px` bloom, `4.5px` glow, `2px` `#ffc78a` core) that responds immediately to the protocol switch bank.

### Screenshot Gallery & Lightbox (`.shot-frame`, `.shot-lightbox`)
Three-column gallery (`2` columns `<= 1080px`, `1` column `<= 920px`) displaying `1600x1000` Orca Dark and Light captures inside `4px` `#101516` frames (`1px solid #3c4245`, hover border `#d98d44` + inner media `scale(1.028)` with delayed `INSPECT 1600×1000` pill — outer hit box stays fixed). Clicking any capture opens a native `<dialog closedby="any">` lightbox (`6px` radius, `#14181a` Dark / `#f5f3ec` Daylight body, zero outer padding, instant cached `.webp` display with `.png` fallback, `N / 6` counter, `← PREV` / `NEXT →` + Arrow keys, `VIEW LIGHT`/`VIEW DARK` pair flip, blurred backdrop, ESC and backdrop-click dismissal).

## Do's and Don'ts

### Do:
- **Do** keep blackened brushed steel (`#0f1315`, `#121618`, `#1c2021`, `#232729` over `steel-texture.png`) as the default visual chassis and reserve plasma orange (`#ff8a00`–`#ffc78a`) strictly for active states, primary CTAs, focus rings, and live telemetry signals.
- **Do** self-host all three variable fonts (`Sofia Sans Extra Condensed`, `Finlandica Headline`, `Google Sans Code`) as `WOFF2` assets under `font-src 'self'` with `tabular-nums` on every counter, latency badge, and diff readout.
- **Do** separate inner panels inside a `.section-bay` with flat `2px` top hairline rules (`#353b3e` or `#d9883b`) and recessed `#0c1012` code wells rather than nesting boxed cards.
- **Do** label synthetic browser-demo responses and tokens plainly (`DEMO`, `SYNTHETIC DEMO TOKENS`) and drive interactive labs with API Studio's real `src/shared/` modules.
- **Do** preserve WCAG AA contrast, `:focus-visible` `2px solid #ff8a00` outlines, `focusgroup` + `hidden="until-found"` tab keyboard semantics, `@media (prefers-reduced-motion: reduce)`, and `@media (forced-colors: active)` across every new surface.
- **Do** record provenance sidecars for every raster asset and keep live text, navigation, and controls as semantic HTML/CSS or runtime canvas.

### Don't:
- **Don't** introduce generic SaaS dark-blue/purple radial gradients, glowing background blobs, or floating drop-shadow cards nested inside riveted instrument bays.
- **Don't** use emoji characters, third-party icon fonts, or external Google Fonts/CDN stylesheets anywhere in the bench.
- **Don't** rasterize interactive controls, buttons, headings, or code snippets into static images.
- **Don't** leave Daylight mode half-themed (e.g. dark hero, dark Nixie plate, unbolted rack rails, or black code wells inside warm drafting sheets); both Blackened Steel and Daylight Aluminum modes must stay cohesive end-to-end with matched plates, bolts, inkwells, and oscilloscope traces.
- **Don't** invent eyebrow kickers above section headings, fake customer logos, testimonials, or unverified metrics outside shipped `PRODUCT.md` evidence.
- **Don't** add bouncy spring curves, hover-shifted hit boxes, global `animation-duration: 0.01ms` resets, or scroll reveals that hide content at `opacity: 0` when reduced motion or unsupported timelines apply.
