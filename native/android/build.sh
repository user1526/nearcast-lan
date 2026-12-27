#!/bin/bash
# Standalone build for an installed JDK 17 / Android 35 SDK. No Gradle daemon or IDE required.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
root="$(cd ../.. && pwd)"
main="$PWD/app/src/main"
local="$root/.local/android"
mkdir -p "$local" "$root/release"
work="$(mktemp -d "$local/work.XXXXXXXX")"
trap 'rm -rf -- "$work"' EXIT
: "${JAVA_HOME:?Please set JAVA_HOME to JDK 17}"
export PATH="$JAVA_HOME/bin:$PATH"
sdk="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
bt="${NEARCAST_BUILD_TOOLS:-$sdk/build-tools/35.0.0}"
api="${NEARCAST_ANDROID_JAR:-$sdk/platforms/android-35/android.jar}"
deps="${NEARCAST_JARS:-$local/jars}"
mkdir -p "$deps" "$work"/{classes,gen,dex}
jars=()
dependency() {
  local item="$1" checksum="$2" path="$deps/${1##*/}"
  if [[ ! -f "$path" ]]; then
    curl -fsSL --retry 2 "https://repo.maven.apache.org/maven2/$item" -o "$path.partial"
    mv "$path.partial" "$path"
  fi
  printf '%s  %s\n' "$checksum" "$path" | shasum -a 256 -c -
  jars+=("$path")
}
dependency com/squareup/okhttp3/okhttp/4.12.0/okhttp-4.12.0.jar b1050081b14bb7a3a7e55a4d3ef01b5dcfabc453b4573a4fc019767191d5f4e0
dependency com/squareup/okio/okio-jvm/3.6.0/okio-jvm-3.6.0.jar 67543f0736fc422ae927ed0e504b98bc5e269fda0d3500579337cb713da28412
dependency org/jetbrains/kotlin/kotlin-stdlib/1.9.25/kotlin-stdlib-1.9.25.jar f9cdcdbff1f5de85380ae526977e683726c2aa42db1ed6e6e50ae89e496e95fd
dependency org/jetbrains/annotations/13.0/annotations-13.0.jar ace2a10dc8e2d5fd34925ecac03e4988b2c0f851650c94b8cef49ba1bd111478
"$bt/aapt2" compile --dir "$main/res" -o "$work/res.zip"
# Gradle supplies the namespace. The standalone manifest needs the equivalent package attribute.
sed 's/<manifest xmlns:/<manifest package="lan.nearcast" xmlns:/' "$main/AndroidManifest.xml" > "$work/AndroidManifest.xml"
"$bt/aapt2" link -I "$api" --manifest "$work/AndroidManifest.xml" --min-sdk-version 29 \
  --target-sdk-version 35 --version-code 3 --version-name 0.3.0 --java "$work/gen" \
  -o "$work/unsigned.apk" "$work/res.zip"
cp_jars=$(IFS=:; echo "${jars[*]}")
javac -encoding UTF-8 --release 8 -cp "$api:$cp_jars" -d "$work/classes" \
  "$work/gen/lan/nearcast/R.java" "$main"/java/lan/nearcast/*.java
jar cf "$work/app.jar" -C "$work/classes" .
"$bt/d8" --release --min-api 29 --lib "$api" --output "$work/dex" "$work/app.jar" "${jars[@]}"
zip -q -j "$work/unsigned.apk" "$work"/dex/classes*.dex
if [[ -f "$main/assets/THIRD-PARTY-NOTICES.txt" ]]; then
  (cd "$main" && zip -q "$work/unsigned.apk" assets/THIRD-PARTY-NOTICES.txt)
fi
"$bt/zipalign" -f 4 "$work/unsigned.apk" "$work/aligned.apk"
# Local development signing only. No private credentials are included in the project or release.
key="$local/debug.keystore"
if [[ ! -f "$key" ]]; then
  keytool -genkeypair -keystore "$key" -alias nearcast -keyalg RSA -keysize 3072 -validity 3650 \
    -dname "CN=Nearcast Local Debug" -storepass android -keypass android -noprompt
fi
target="$root/release/Nearcast-Android-0.3.0.apk"
"$bt/apksigner" sign --ks "$key" --ks-key-alias nearcast --ks-pass pass:android \
  --out "$work/app.apk" "$work/aligned.apk"
"$bt/apksigner" verify --verbose --print-certs "$work/app.apk"
"$bt/zipalign" -c 4 "$work/app.apk"
cp "$work/app.apk" "$target"
echo "APK: $target"
shasum -a 256 "$target"
