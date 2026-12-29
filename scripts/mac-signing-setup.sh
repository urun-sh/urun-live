#!/usr/bin/env bash
# One-time macOS signing setup for the uRun Live desktop app.
#
#   curl -fsSL https://raw.githubusercontent.com/urun-sh/urun-live/main/scripts/mac-signing-setup.sh | bash
#
# Run it on a Mac where `gh` is signed in with admin rights on urun-sh/urun-live. It:
#   1. makes a private key and a certificate request (CSR) and opens Apple's certificate page,
#   2. waits for the Developer ID Application .cer you download, builds a .p12 and imports it
#      into your login keychain,
#   3. opens App Store Connect, waits for the Team Key (.p8) you download and asks for its Key ID
#      and Issuer ID,
#   4. sets the six repository secrets .github/workflows/desktop-app.yml reads, then lists them.
#
# Secrets go to gh through stdin only. Everything the script writes lives in one temp directory,
# which is overwritten (shred, or rm -P on macOS) and removed on exit. The new private key stays
# in your login keychain, which is the point. Runs on the macOS system bash (3.2).
set -euo pipefail

REPO=urun-sh/urun-live
CER_NAME=developerID_application.cer
DOWNLOADS="$HOME/Downloads"
WAIT_SECONDS=1800
TMP=""

say() { printf '%s\n' "$*"; }
fail() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

# Overwrite every file in the temp dir, then remove it. APFS may keep old blocks, so the
# overwrite is best effort; the files are also short-lived and owner-only (umask 077).
wipe_tmp() {
  [ -n "$TMP" ] && [ -d "$TMP" ] || return 0
  local f
  while IFS= read -r f; do
    shred -u -- "$f" 2>/dev/null || rm -P -f -- "$f" 2>/dev/null || rm -f -- "$f"
  done < <(find "$TMP" -type f)
  rm -rf -- "$TMP"
}

# Wait for the newest $DOWNLOADS file matching $1 that appeared after the marker file $2.
# Prints its path. Browsers add " (1)" to repeated names, hence the glob.
wait_for_download() {
  local pattern="$1" marker="$2" deadline f found
  deadline=$(($(date +%s) + WAIT_SECONDS))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    found=""
    for f in "$DOWNLOADS"/$pattern; do
      [ -f "$f" ] && [ "$f" -nt "$marker" ] || continue
      if [ -z "$found" ] || [ "$f" -nt "$found" ]; then found="$f"; fi
    done
    if [ -n "$found" ]; then
      sleep 1 # let the browser finish writing
      printf '%s\n' "$found"
      return 0
    fi
    sleep 2
  done
  fail "timed out after $((WAIT_SECONDS / 60)) minutes waiting for $pattern in $DOWNLOADS"
}

# prompt_tty VAR "Prompt" REGEX [DEFAULT]: ask on the terminal (stdin is the script under curl | bash).
prompt_tty() {
  local var="$1" prompt="$2" regex="$3" default="${4:-}" answer shown=""
  [ -n "$default" ] && shown=" [$default]"
  while :; do
    printf '%s%s: ' "$prompt" "$shown" >/dev/tty
    IFS= read -r answer </dev/tty || fail "no terminal to read $prompt from"
    answer="${answer:-$default}"
    if [[ "$answer" =~ $regex ]]; then
      printf -v "$var" '%s' "$answer"
      return 0
    fi
    say "That does not look right, try again." >/dev/tty
  done
}

main() {
  [ "$(uname -s)" = Darwin ] || fail "run this on a Mac"
  local tool
  for tool in security openssl open base64 gh; do
    command -v "$tool" >/dev/null || fail "$tool not found"
  done
  [ -r /dev/tty ] || fail "needs a terminal to ask for the Key ID and Issuer ID"
  # The system LibreSSL writes a .p12 that Keychain imports; a Homebrew OpenSSL 3 needs flags.
  local openssl=openssl
  [ -x /usr/bin/openssl ] && openssl=/usr/bin/openssl

  # Fail now, not after two browser round trips, when gh cannot set secrets here.
  gh secret list -R "$REPO" </dev/null >/dev/null 2>&1 \
    || fail "gh cannot manage secrets of $REPO; run 'gh auth login' as a repo admin"

  umask 077
  TMP="$(mktemp -d "${TMPDIR:-/tmp}/urun-signing.XXXXXX")"
  trap wipe_tmp EXIT
  trap 'exit 130' INT TERM

  # 1. Private key and CSR.
  "$openssl" req -new -newkey rsa:2048 -nodes -keyout "$TMP/key.pem" -out "$TMP/request.csr" \
    -subj "/CN=uRun Live Developer ID" >/dev/null 2>&1 || fail "openssl could not make the CSR"
  touch "$TMP/marker"
  sleep 1 # downloads must be strictly newer than the marker
  open "https://developer.apple.com/account/resources/certificates/add"
  say "Choose Developer ID Application, upload $TMP/request.csr, download the .cer ($CER_NAME)."

  # 2. Certificate -> p12 -> login keychain.
  local cer
  cer="$(wait_for_download 'developerID_application*.cer' "$TMP/marker")"
  say "Got $cer"
  "$openssl" x509 -inform DER -in "$cer" -out "$TMP/cert.pem" 2>/dev/null \
    || fail "$cer is not a DER certificate"
  [ "$("$openssl" x509 -in "$TMP/cert.pem" -pubkey -noout)" = "$("$openssl" pkey -in "$TMP/key.pem" -pubout)" ] \
    || fail "$cer was not issued for this run's CSR; run the script again and upload the new .csr"

  local p12_password
  p12_password="$("$openssl" rand -hex 24)"
  # 3DES and SHA-1 MAC: the newer AES defaults of OpenSSL 3 are refused by Keychain and
  # by electron-builder's macOS import.
  "$openssl" pkcs12 -export -inkey "$TMP/key.pem" -in "$TMP/cert.pem" -name "uRun Live Developer ID" \
    -certpbe PBE-SHA1-3DES -keypbe PBE-SHA1-3DES -macalg sha1 \
    -passout "pass:$p12_password" -out "$TMP/cert.p12" || fail "openssl could not build cert.p12"
  security import "$TMP/cert.p12" -k "$HOME/Library/Keychains/login.keychain-db" \
    -P "$p12_password" -T /usr/bin/codesign >/dev/null || fail "security could not import cert.p12"

  # Pick the identity by this certificate's SHA-1, not by name: older certificates may exist.
  local sha1 identity
  sha1="$("$openssl" x509 -in "$TMP/cert.pem" -noout -fingerprint -sha1 | sed 's/.*=//; s/://g')"
  identity="$(security find-identity -v -p codesigning \
    | sed -n "s/^ *[0-9]*) $sha1 \"\\(.*\\)\"\$/\\1/p" | head -n 1)"
  [ -n "$identity" ] || fail "the certificate imported but is not a valid codesigning identity; Keychain Access may be missing the 'Developer ID Certification Authority' intermediate (installing Xcode adds it)"
  say "Signing identity: $identity"

  # 3. App Store Connect Team Key.
  touch "$TMP/marker2"
  sleep 1
  open "https://appstoreconnect.apple.com/access/integrations/api"
  say "Generate a Team Key with role Developer, download it (AuthKey_<KeyID>.p8; Apple allows one download)."
  local p8 key_id_guess issuer key_id
  p8="$(wait_for_download 'AuthKey_*.p8' "$TMP/marker2")"
  say "Got $p8"
  cp "$p8" "$TMP/key.p8"
  key_id_guess="$(basename "$p8" .p8)"
  key_id_guess="${key_id_guess#AuthKey_}"
  [[ "$key_id_guess" =~ ^[A-Z0-9]{10}$ ]] || key_id_guess=""
  prompt_tty key_id "Key ID" '^[A-Z0-9]{10}$' "$key_id_guess"
  prompt_tty issuer "Issuer ID (UUID above the keys table)" '^[0-9A-Fa-f]{8}(-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}$'

  # 4. Repository secrets, from stdin only.
  say "Setting secrets on $REPO ..."
  base64 <"$TMP/cert.p12" | tr -d '\n' | gh secret set MAC_CSC_LINK -R "$REPO" >/dev/null
  printf '%s' "$p12_password" | gh secret set MAC_CSC_KEY_PASSWORD -R "$REPO" >/dev/null
  printf '%s' "$identity" | gh secret set MAC_SIGNING_IDENTITY -R "$REPO" >/dev/null
  base64 <"$TMP/key.p8" | tr -d '\n' | gh secret set APPLE_API_KEY_BASE64 -R "$REPO" >/dev/null
  printf '%s' "$key_id" | gh secret set APPLE_API_KEY_ID -R "$REPO" >/dev/null
  printf '%s' "$issuer" | gh secret set APPLE_API_ISSUER -R "$REPO" >/dev/null

  gh secret list -R "$REPO" </dev/null
  say "Done. Keep or delete $p8: it is the only copy Apple will give you."
}

main "$@"
