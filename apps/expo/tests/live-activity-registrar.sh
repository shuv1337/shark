#!/bin/bash
# Exercise the installed patch with synthetic ActivityKit, HTTP and clock inputs.
set -euo pipefail
cd "$(dirname "$0")/.."
{
  sed -e '/^import ActivityKit$/d' -e 's/Task.sleep/MockClock.sleep/g' \
    node_modules/expo-widgets/ios/HarkLiveActivityTokenRegistrar.swift
  cat tests/live-activity-registrar.swift
} | swift -
