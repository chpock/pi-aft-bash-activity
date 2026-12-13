# Changelog

## [Unreleased]

### Added

- Run nightly Linux checks against the latest Pi and AFT releases; enable GitHub Actions failure notifications to receive alerts.

## [0.1.2]

### Added

- Set `debugLogging` to `true` to record a rotating local journal of task tracking and recovery, findable by Pi session ID.

### Fixed

- Confirm task status without a false recovery warning when AFT has cleared the command output but retained the result.

## [0.1.1]

### Changed

- Show `<no description>` for tasks without a description and keep their commands on a separate line in the widget.

### Fixed

- Remove finished tasks from the widget and update background activity without waiting for Pi to become idle.

## [0.1.0]

### Added

- Show running AFT background Bash commands and elapsed time above the editor in fullscreen Pi sessions.
- Emit session-local activity events for integrations and provide an optional Herdr bridge that keeps the pane marked as working while tracked tasks run.
- Recover tracked tasks after `/reload` and discover background tasks from the selected session branch.
- Allow the widget and activity events to be disabled independently.
