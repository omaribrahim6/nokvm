# macOS prompt changelog

How macOS asks for permissions, recorded with a [small sample app](../../.github/prompt-changelog/sample.swift) on GitHub's Macs. `macos-15.json` and `macos-26.json` hold the latest accepted recording of each version.

A [monthly job](../../.github/workflows/prompt-changelog.yml) records the prompts again and compares. When something changed, it fails and lists the differences. To accept a change, replace the JSON file with the `report.json` from that run and add an entry below.

It covers Contacts, Microphone, Camera, Photos, Calendar, Reminders, Automation, Screen Recording and Accessibility. It compares which prompts appear, which process shows them, their size, and what macOS records. It does not compare their wording.

## 2026-12-23: macOS 15.8.3 compared with 26.7.3

- The same nine prompts appear, shown by the same processes, and macOS records the same answers.
- Photos and Calendar have "Allow" above "Don't Allow". The other Allow and Don't Allow prompts have them side by side. This is the same on both versions.
- Allow and Don't Allow prompts are 2 points shorter on macOS 26, and the Screen Recording and Accessibility windows are 4 points taller.
- macOS 26 aligns the text to the left. macOS 15 centers it.
