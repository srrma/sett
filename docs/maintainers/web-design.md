# Web design language

How the dashboard looks and why. Read this before adding a page, a card or a
new status colour; the tokens are the contract and the rest follows from them.

> Maintainer documentation. Not user-facing.

## The direction

A homelab console, not a landing page: the person is here to see what is
running and change one thing. So the shape is the familiar one - a persistent
sidebar, a machine switcher, a page header, content in cards and tables - and
the craft goes into clarity: one warm neutral surface, one ember accent, and a
status colour system that means the same thing on every page.

Warm neutrals (`#f7f5f2` canvas, white surfaces, ink `#1f1b16`) rather than
pure grey, and orange as the only accent (`#d9480f` light, `#ff922b` dark).
Dark mode mirrors the same roles; it is not a second design.

## The mark

The product is **Sett** - a badger's underground home with many ways in, which
is the same picture as one hub over many machines. The mark is a mound with
three tunnel entrances of different sizes: no letters, nothing that stops
reading at 16px. It lives in three places and they must stay the same drawing:

- `apps/web/public/sett-mark.svg` - favicon and the source for exports
- `apps/web/public/sett-mark-192.png`, `sett-mark-512.png` - app icons
- `apps/web/src/components/Logo.tsx` - the inline version the shell renders

Palette: ink tile `#211b15`, ember gradient `#ffa94d` to `#e8590c`.

## Where it lives

- `apps/web/src/theme.css` - the design tokens, the shell classes and the
  Mantine colour fixes. This is the source of truth for spacing and colour.
- `apps/web/src/App.tsx` - the Mantine theme: primary colour and shade,
  fonts, radii and the component defaults.
- `apps/web/src/components/Shell.tsx` - the frame: sidebar, top bar, mobile
  bottom bar, machine switcher, alerts menu.
- `apps/web/src/components/PageHeader.tsx` - the one heading block.
- `apps/web/src/host-context.tsx` - the selected machine, shared by the
  workload pages and kept in `localStorage`.

## Rules that have already been decided

- **No eyebrow above a heading.** The page title says what the page is; a
  kicker repeating the nav is noise. Nav group labels ("Overview",
  "Workloads") are structure, not eyebrows, and stay.
- **No descriptive lede when the content explains itself.** A data line under
  the title ("1 of 1 machine online") is information; "Here you can manage
  your containers" is not.
- **One primary number per subject, the rest behind a disclosure.** Storage is
  the fullest filesystem and a "Show every filesystem" toggle, never a wall of
  mount points. The same rule on the machine page and the home page.
- **A status is a word and a colour, never a colour alone.** `StatusDot`
  renders "Online", "Needs attention", "Offline".
- **Density over padding.** Prefer a strip or an inline fact row to a grid of
  same-size cards; empty states are one short sentence, not a 200px hole.
- **Charts are real history, from the API.** `TimeChart` is the only chart
  component: it draws by hand, hovers one moment, and always offers the same
  numbers as a table. A sparkline is not a substitute for a chart.
- **Numbers are tabular** (`font-variant-numeric: tabular-nums`) so two
  readings line up.

## Colours that carry meaning

| State | Colour | Used for |
| --- | --- | --- |
| ok / online / up / running | green | a machine or check answering, a container running |
| warn / degraded / starting / pending | amber | old readings, a starting service, a pending alert |
| bad / offline / down / exited / crashed | red | not answering, a fired alert, a stopped container |
| unknown / stopped | grey | nothing measured yet |

Never use the accent colour for a state; it means "this is interactive" or
"this is the selected nav item".

## Accessibility floor

- Text contrast at least 4.5:1; the Mantine defaults that failed are corrected
  at the top of `theme.css`.
- Keyboard focus is always visible (`:focus-visible` outline in the accent).
- The active destination carries `aria-current="page"`.
- Every icon-only control has an `aria-label` and, where the meaning is not
  obvious, a tooltip.
- Motion is decoration: `prefers-reduced-motion` turns it off.
- Wide tables scroll inside their own box (`Table.ScrollContainer`), never
  push the page sideways.

## Responsive shape

- Desktop (768px and up): sidebar with the machine switcher; the top bar holds
  search, add, alerts and the colour scheme toggle.
- Phone: sidebar collapses, a five-slot bottom bar takes over (Home, Apps,
  Games, Machines, More), and the content keeps 72px clear of it.

## Adding a page

1. Render it inside `<Shell>`.
2. Start with `<PageHeader title=... />`; add a lede only if it carries data.
3. Use `hearth-card`, `hearth-row`, `hearth-strip` and `hearth-facts` before
   inventing a new shape.
4. Give it loading, empty and error states, and check it at 1440px and 390px.
