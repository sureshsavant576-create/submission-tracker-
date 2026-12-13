#!/usr/bin/env bash
# Build Submission Tracker APK (no Gradle). Tooling lives in ./tooling
set -euo pipefail
cd "$(dirname "$0")"
ROOT="$PWD"
export JAVA_HOME="$ROOT/tooling/jdk"
export PATH="$JAVA_HOME/bin:$PATH"
BT="$ROOT/tooling/android-sdk/build-tools/34.0.0"
ANDROID_JAR="$ROOT/tooling/android-sdk/platforms/android-34/android.jar"
SRC="$ROOT/app/src/main"
OUT="$ROOT/build"
mkdir -p "$OUT/classes" "$OUT/dex" "$ROOT/private"

# --- Launcher icons (generated; binary PNGs are not kept in the repo) ---
if [ ! -f "$SRC/res/mipmap-xxxhdpi/ic_launcher.png" ] || [ ! -f "$SRC/res/mipmap-xxxhdpi/ic_launcher_foreground.png" ]; then
  python3 "$ROOT/tools/generate-icons.py"
fi

# --- Signing key (created once, kept private for future updates) ---
KS="$ROOT/private/release.keystore"
PROPS="$ROOT/private/keystore.properties"
if [ ! -f "$KS" ]; then
  PASS="$(head -c 24 /dev/urandom | base64 | tr -d '/+=' | head -c 28)"
  "$JAVA_HOME/bin/keytool" -genkeypair -v \
    -keystore "$KS" -alias submissiontracker \
    -keyalg RSA -keysize 2048 -validity 10000 \
    -storepass "$PASS" -keypass "$PASS" \
    -dname "CN=Submission Tracker, O=Submission Tracker, C=IN" >/dev/null
  printf 'storePassword=%s\nkeyPassword=%s\nkeyAlias=submissiontracker\n' "$PASS" "$PASS" > "$PROPS"
  chmod 600 "$KS" "$PROPS"
  echo "Created signing keystore: $KS"
fi
STORE_PASS="$(grep '^storePassword=' "$PROPS" | cut -d= -f2-)"
KEY_PASS="$(grep '^keyPassword=' "$PROPS" | cut -d= -f2-)"

echo "== Compiling resources =="
rm -f "$OUT/res.zip"
"$BT/aapt2" compile --dir "$SRC/res" -o "$OUT/res.zip"

echo "== Linking APK =="
"$BT/aapt2" link \
  -o "$OUT/unsigned.apk" \
  -I "$ANDROID_JAR" \
  --manifest "$SRC/AndroidManifest.xml" \
  -A "$SRC/assets" \
  --min-sdk-version 26 \
  --target-sdk-version 34 \
  "$OUT/res.zip"

echo "== Compiling Java =="
rm -rf "$OUT/classes" "$OUT/dex"; mkdir -p "$OUT/classes" "$OUT/dex"
find "$SRC/java" -name '*.java' > "$OUT/sources.txt"
"$JAVA_HOME/bin/javac" --release 11 -cp "$ANDROID_JAR" -d "$OUT/classes" @"$OUT/sources.txt"

echo "== Dexing =="
"$BT/d8" --lib "$ANDROID_JAR" --min-api 26 --output "$OUT/dex" \
  $(find "$OUT/classes" -name '*.class')

echo "== Packaging =="
cp "$OUT/unsigned.apk" "$OUT/packaged.apk"
(cd "$OUT/dex" && zip -q "$OUT/packaged.apk" classes.dex)

echo "== Aligning + signing =="
"$BT/zipalign" -f 4 "$OUT/packaged.apk" "$OUT/aligned.apk"
"$BT/apksigner" sign \
  --ks "$KS" --ks-key-alias submissiontracker \
  --ks-pass "pass:$STORE_PASS" --key-pass "pass:$KEY_PASS" \
  --out "$OUT/Submission-Tracker.apk" "$OUT/aligned.apk"

echo "== Verifying =="
"$BT/apksigner" verify --verbose "$OUT/Submission-Tracker.apk"
"$BT/aapt2" dump badging "$OUT/Submission-Tracker.apk" | grep -E "^(package|sdkVersion|targetSdkVersion|application-label:|launchable-activity)"
ls -lh "$OUT/Submission-Tracker.apk"
sha256sum "$OUT/Submission-Tracker.apk"
