# Changelog

All notable changes to this project are listed here ([Keep a Changelog](https://keepachangelog.com), [SemVer](https://semver.org)).

## [Unreleased]

### Added

- Several machines: linked over SSH, they show each other's threads live, and you can go on with a thread from any of them or start one on another machine. What you have read is shared too.
- A new thread suggests your recent repositories as folders.
- Add an account: sign in to another Claude account from the window, in your browser or a private window. It is ready to use at once.
- Each account shows the exact percentage used of its 5 hours and its week, and the time left until each resets.

### Changed

- The thread list is sorted by day instead of by the folder a thread was started in.

### Fixed

- A new account gets a name that is free on all your linked machines. Before, two machines could both call different accounts `claude4`.
- With many accounts, the usage list scrolls instead of pushing the threads out of view.
- Narrow windows, such as half a laptop screen, showed an empty page. They now keep the thread list and the conversation, and open agents or changes when you ask for them.
- Agents started through systemd or tmux stay under the thread that started them, instead of moving to whichever thread in that repository was opened last.

## [0.1.0] - 2026-12-31

- First release.
