# Suggesting LogicDistillery languages — Design

Started Dec 3, 2026. A small follow-up to the [LogicDistillery integration](logic-distillery.md). It is short because
the design and the code land in one PR.

## Status

| Milestone | Status | Notes |
| --- | --- | --- |
| Design (this page) | Done | Decisions below |
| Banner in the Change Lens | Released (1.1.0) | `LogicSuggestBanner` in `webview-ui/src/components/Logic.tsx` |

## Problem

LogicDistillery is off by default, and until now the only signs it existed were a grey mark in the Change Lens header,
whose tooltip suggested turning it on, and a one-line hint under each file at the Lines level. Few people hover a
grey icon or reach the Lines level, so most people never found out the feature exists.

## Design

When the open change has files LogicDistillery could describe but whose language is off, a banner under the header
names those languages:

```text
[mark]  This change has Java and C# files. LogicDistillery can show which functions they really changed, and how
        complex they are, worked out on this machine without an AI model. Turning them on downloads their modules
        (Java 1.35 MB, C# 7.93 MB) once from LogicDistillery's release, checked against a pinned checksum.
        [Turn on Java, C#]   Not now   Don't suggest again
```

- **Which languages.** Those of the change's files with logic status `off`: in a supported language that is off, and
  not excluded from AI, binary or possibly secret (`logicEligible`). Minus the languages the user dismissed. People who
  already use LogicDistillery for some languages are offered the others.
- **Turn on** adds exactly those languages to `prThis.logicDistillery.languages` in the user settings. Changing the
  setting describes every open change again, as editing it by hand does. If writing the setting fails, an error says
  so and the button can be used again.
- **Downloads are named first.** The banner lists the size of each module not yet on this computer, from the pins, since
  turning a language on makes the feature's first network request.
- **Not now** hides the banner for this change, in this panel.
- **Don't suggest again** records the languages in the extension's global state, which isn't synced, so it applies to
  this computer. A later change in another language can still be suggested.
- **Quiet:** only in the Change Lens, never as a notification, and never from the risk scan or background work. The
  header mark's tooltip is unchanged. The per-file hint at the Lines level is removed, so nothing is suggested twice.
- PR This only runs in trusted workspaces, so the banner never needs to handle Restricted Mode.

## Security

- The webview can only name languages: `logic:enable` and `logic:dismiss` are validated against the six known
  languages (no prototype keys, at most 16 entries) before the host writes the setting or global state.
- Writing the setting is the same change the user could make by hand, in user settings, where the setting is already
  `machine`-scoped.

## Decisions (Dec 3, 2026)

1. A banner in the panel rather than a VS Code notification.
2. Also offered to people who already use LogicDistillery for other languages.
3. Design and code together, in one PR.
