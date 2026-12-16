#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
java_home=${JAVA_HOME:-"${THREERT_ANDROID_HOME:-$HOME/.cache/threert-android}/jdk/Contents/Home"}
classes=$(mktemp -d)
trap 'rm -rf "$classes"' EXIT
"$java_home/bin/javac" -d "$classes" ../app/src/dev/threert/play/FrameBudget.java FrameBudgetTest.java
"$java_home/bin/java" -ea -cp "$classes" dev.threert.play.FrameBudgetTest
"$java_home/bin/javac" -d "$classes" ../app/src/dev/threert/play/GraphicsMode.java GraphicsModeTest.java
"$java_home/bin/java" -ea -cp "$classes" dev.threert.play.GraphicsModeTest
"$java_home/bin/javac" -d "$classes" ../app/src/dev/threert/play/menu/KeyScan.java KeyScanTest.java
"$java_home/bin/java" -ea -cp "$classes" dev.threert.play.menu.KeyScanTest
"$java_home/bin/javac" -d "$classes" ../app/src/dev/threert/play/Admission.java AdmissionTest.java
"$java_home/bin/java" -ea -cp "$classes" dev.threert.play.AdmissionTest
"$java_home/bin/javac" -d "$classes" ../app/src/dev/threert/play/FrameBudget.java ../app/src/dev/threert/play/GraphicsMode.java ../app/src/dev/threert/play/DeviceTier.java DeviceTierTest.java
"$java_home/bin/java" -ea -cp "$classes" dev.threert.play.DeviceTierTest
"$java_home/bin/javac" -d "$classes" ../app/src/dev/threert/play/Bundled.java BundledTest.java
"$java_home/bin/java" -ea -cp "$classes" dev.threert.play.BundledTest
"$java_home/bin/javac" -d "$classes" ../app/src/dev/threert/play/HappyHttps.java HappyHttpsTest.java
"$java_home/bin/java" -ea -cp "$classes" dev.threert.play.HappyHttpsTest
