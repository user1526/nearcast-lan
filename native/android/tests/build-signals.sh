#!/bin/bash
# Used only on a disposable emulator to confirm separate playback UIDs and private cropping.
set -euo pipefail
cd "$(dirname "$0")"
root="$(cd ../../.. && pwd)"
work="$(mktemp -d "$root/.local/android/test.XXXXXXXX")"
trap 'rm -rf -- "$work"' EXIT
export PATH="$JAVA_HOME/bin:$PATH"
sdk="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
bt="${NEARCAST_BUILD_TOOLS:-$sdk/build-tools/35.0.0}"
api="${NEARCAST_ANDROID_JAR:-$sdk/platforms/android-35/android.jar}"
mkdir -p "$work"/{classes,dex}
javac --release 8 -encoding UTF-8 -cp "$api" -d "$work/classes" SignalActivity.java
jar cf "$work/signal.jar" -C "$work/classes" .
"$bt/d8" --release --min-api 29 --lib "$api" --output "$work/dex" "$work/signal.jar"
for color in green blue; do
cat > "$work/AndroidManifest.xml" <<MANIFEST
<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="lan.nearcast.fixture.$color">
    <application android:allowAudioPlaybackCapture="true" android:allowBackup="false"
        android:theme="@android:style/Theme.Material.Light.NoActionBar" android:label="NC-$color">
        <activity android:name="lan.nearcast.fixture.SignalActivity" android:exported="true">
            <intent-filter>
                <action android:name="android.intent.action.MAIN"/>
                <category android:name="android.intent.category.LAUNCHER"/>
            </intent-filter>
        </activity>
    </application>
</manifest>
MANIFEST
"$bt/aapt2" link -I "$api" --manifest "$work/AndroidManifest.xml" --min-sdk-version 29 \
  --target-sdk-version 35 --version-code 1 --version-name 1 -o "$work/$color.apk"
zip -q -j "$work/$color.apk" "$work"/dex/classes*.dex
"$bt/zipalign" -f 4 "$work/$color.apk" "$work/$color-aligned.apk"
"$bt/apksigner" sign --ks "$root/.local/android/debug.keystore" --ks-key-alias nearcast --ks-pass pass:android \
  --out "$root/.local/android/fixture-$color.apk" "$work/$color-aligned.apk"
done
