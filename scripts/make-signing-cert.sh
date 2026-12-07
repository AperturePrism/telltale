#!/usr/bin/env bash
# Create a self-signed code-signing certificate for this project and install it
# in the login keychain.
#
#   ./scripts/make-signing-cert.sh
#
# Why: the app needs a *stable* signature. TCC (Automation, Accessibility)
# binds its grants to the code signature, and an ad-hoc signature changes on
# every build — so every rebuild would re-prompt for permission to control your
# browser and terminal. A named certificate keeps one identity across rebuilds.
#
# You will be asked for your login password once, to let `security` add the
# certificate to the keychain.
set -euo pipefail

CERT_NAME="${DEVMON_CERT_NAME:-DeviceMonitor Local Signing}"
KEYCHAIN="$HOME/Library/Keychains/login.keychain-db"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

if security find-identity -v -p codesigning 2>/dev/null | grep -qF "$CERT_NAME"; then
  echo "==> already present: $CERT_NAME"
  exit 0
fi

echo "==> generating key and self-signed certificate"

cat > "$WORK/cert.cnf" <<EOF
[ req ]
distinguished_name = dn
x509_extensions    = ext
prompt             = no

[ dn ]
CN = $CERT_NAME
O  = Local Development
C  = CN

[ ext ]
basicConstraints       = critical, CA:false
keyUsage               = critical, digitalSignature
extendedKeyUsage       = critical, codeSigning
subjectKeyIdentifier   = hash
EOF

# 10 years: this is a local dev identity, not a publicly-trusted one.
openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout "$WORK/key.pem" \
  -out "$WORK/cert.pem" \
  -days 3650 \
  -config "$WORK/cert.cnf" >/dev/null 2>&1

# codesign needs the key and certificate in one PKCS#12 bundle.
#
# OpenSSL 3 defaults to AES-256 + SHA-256 for PKCS#12, which macOS's `security
# import` cannot read ("MAC verification failed"). Legacy encryption and
# SHA-1 MAC are what it understands.
openssl pkcs12 -export \
  -inkey "$WORK/key.pem" \
  -in "$WORK/cert.pem" \
  -name "$CERT_NAME" \
  -out "$WORK/bundle.p12" \
  -passout pass:devmon \
  -keypbe PBE-SHA1-3DES \
  -certpbe PBE-SHA1-3DES \
  -macalg sha1 >/dev/null 2>&1

echo "==> importing into login keychain (you may be asked for your password)"
# -T allows codesign to use the key without a prompt on every build.
security import "$WORK/bundle.p12" \
  -k "$KEYCHAIN" \
  -P devmon \
  -T /usr/bin/codesign \
  -T /usr/bin/security

# Make codesign trust the certificate without a prompt.
security set-key-partition-list \
  -S apple-tool:,apple:,codesign: \
  -s -k "" \
  "$KEYCHAIN" >/dev/null 2>&1 || {
    echo "    (partition list not set — codesign may ask once per build)"
  }

# A self-signed certificate is untrusted by default, and `codesign` refuses to
# use an untrusted identity ("CSSMERR_TP_NOT_TRUSTED"). Mark it trusted
# specifically for code signing — not for SSL or anything else.
echo "==> marking as trusted for code signing (password prompt)"
security add-trusted-cert \
  -d -r trustRoot \
  -p codeSign \
  -k "$KEYCHAIN" \
  "$WORK/cert.pem" 2>/dev/null || {
    echo "    !! could not set trust automatically."
    echo "    !! Open Keychain Access → login → Certificates → \"$CERT_NAME\""
    echo "    !! → Get Info → Trust → \"When using this certificate\": Always Trust"
  }

echo
echo "==> done"
security find-identity -v -p codesigning | sed 's/^/    /'
echo
echo "Now rebuild:  ./scripts/build-app.sh && ./scripts/install-mac.sh"
echo
echo "Remove it later with:"
echo "  security delete-identity -c \"$CERT_NAME\" \"$KEYCHAIN\""
