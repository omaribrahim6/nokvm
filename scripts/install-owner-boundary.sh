#!/usr/bin/env bash
set -euo pipefail
export PATH="/usr/bin:/bin:/usr/sbin:/sbin"

# Installs a root-owned t3nokvm owner policy boundary at /var/db/t3nokvm.
# Run as root (sudo ./scripts/install-owner-boundary.sh) on macOS or Linux.
#
# Layout & permissions:
#   /var/db/t3nokvm                (0755, root)  - unprivileged agent users cannot unlink or replace files
#   /var/db/t3nokvm/policy.json    (0644, root)  - authoritative policy mode, key paths, leases/kill/audit paths
#   /var/db/t3nokvm/owner.key      (0400, root)  - Ed25519 private key (ONLY owner/root can sign leases.json)
#   /var/db/t3nokvm/owner.pub      (0644, root)  - Ed25519 public key (unprivileged MCP verifies signatures, cannot forge)
#   /var/db/t3nokvm/leases.json    (0644, root)  - Ed25519 v2 signed capability leases
#   /var/db/t3nokvm/KILL           (0644, root)  - optional root-owned emergency kill switch (--engage-kill)

STATE_DIR="${T3NOKVM_STATE_DIR:-/var/db/t3nokvm}"
ENGAGE_KILL="false"
DISENGAGE_KILL="false"

for arg in "$@"; do
  case "$arg" in
    --engage-kill)
      ENGAGE_KILL="true"
      ;;
    --disengage-kill)
      DISENGAGE_KILL="true"
      ;;
    -h|--help)
      echo "Usage: sudo $0 [--engage-kill | --disengage-kill]"
      echo "Optional env: T3NOKVM_STATE_DIR=/var/db/t3nokvm"
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 1
      ;;
  esac
done

if [ "$(id -u)" -ne 0 ]; then
  echo "Error: run this script as root (for example: sudo $0)." >&2
  exit 1
fi

if [ "${ENGAGE_KILL}" = "true" ] && [ "${DISENGAGE_KILL}" = "true" ]; then
  echo "Error: --engage-kill and --disengage-kill cannot be used together." >&2
  exit 1
fi

ROOT_GROUP="root"
if [ "$(uname -s)" = "Darwin" ]; then
  ROOT_GROUP="wheel"
fi

reject_symlink_file() {
  local target="$1"
  if [ -L "${target}" ]; then
    echo "Error: refusing symlink at ${target}." >&2
    exit 1
  fi
  if [ -e "${target}" ] && [ ! -f "${target}" ]; then
    echo "Error: ${target} exists and is not a regular file." >&2
    exit 1
  fi
}

file_uid() {
  local target="$1"
  if stat -c %u "${target}" >/dev/null 2>&1; then
    stat -c %u "${target}"
  else
    stat -f %u "${target}"
  fi
}

file_mode() {
  local target="$1"
  if stat -c %a "${target}" >/dev/null 2>&1; then
    stat -c %a "${target}"
  else
    stat -f %Lp "${target}"
  fi
}

assert_mode_clear_if_present() {
  local target="$1" forbidden="$2" fix="$3"
  if [ -e "${target}" ]; then
    local mode
    mode="$(file_mode "${target}")"
    if [ $(( 8#${mode} & 8#${forbidden} )) -ne 0 ]; then
      echo "Error: ${target} has mode 0${mode}; ${fix}" >&2
      exit 1
    fi
  fi
}

assert_root_owned_if_present() {
  local target="$1"
  if [ -e "${target}" ]; then
    local uid
    uid="$(file_uid "${target}")"
    if [ "${uid}" != "0" ]; then
      echo "Error: refusing pre-existing non-root-owned file ${target} (uid ${uid})." >&2
      exit 1
    fi
  fi
}

if [ -L "${STATE_DIR}" ]; then
  echo "Error: refusing symlink state directory ${STATE_DIR}." >&2
  exit 1
fi
if [ -e "${STATE_DIR}" ] && [ ! -d "${STATE_DIR}" ]; then
  echo "Error: ${STATE_DIR} exists and is not a directory." >&2
  exit 1
fi

echo "==> Installing t3nokvm owner trust boundary at ${STATE_DIR}"

install -d -m 0755 -o root -g "${ROOT_GROUP}" "${STATE_DIR}"
if [ -L "${STATE_DIR}" ]; then
  echo "Error: refusing symlink state directory ${STATE_DIR}." >&2
  exit 1
fi
chown "root:${ROOT_GROUP}" "${STATE_DIR}"
chmod 0755 "${STATE_DIR}"

KEY_FILE="${STATE_DIR}/owner.key"
PUB_FILE="${STATE_DIR}/owner.pub"
POLICY_FILE="${STATE_DIR}/policy.json"
LEASES_FILE="${STATE_DIR}/leases.json"
KILL_FILE="${STATE_DIR}/KILL"

for target in "${KEY_FILE}" "${PUB_FILE}" "${POLICY_FILE}" "${LEASES_FILE}" "${KILL_FILE}" \
  "${STATE_DIR}/owner-auth.token" "${STATE_DIR}/audit.jsonl"; do
  reject_symlink_file "${target}"
  assert_root_owned_if_present "${target}"
done
assert_mode_clear_if_present "${STATE_DIR}/owner-auth.token" 077 \
  "it must not be group/world accessible. Run chmod 0400 on it and rotate the token, since it may have been read."
assert_mode_clear_if_present "${STATE_DIR}/audit.jsonl" 022 \
  "it must not be group/world writable. Run chmod 0644 on it and review it for tampering."

if [ ! -e "${KEY_FILE}" ]; then
  echo "==> Generating Ed25519 keypair with /usr/bin/openssl (${KEY_FILE} 0400, ${PUB_FILE} 0644)..."
  OLD_UMASK="$(umask)"
  umask 077
  TMP_KEY="$(mktemp "${STATE_DIR}/.owner.key.XXXXXX")"
  TMP_PUB="$(mktemp "${STATE_DIR}/.owner.pub.XXXXXX")"
  /usr/bin/openssl genpkey -algorithm ED25519 -out "${TMP_KEY}"
  /usr/bin/openssl pkey -in "${TMP_KEY}" -pubout -out "${TMP_PUB}"
  chown "root:${ROOT_GROUP}" "${TMP_KEY}" "${TMP_PUB}"
  chmod 0400 "${TMP_KEY}"
  chmod 0644 "${TMP_PUB}"
  mv -f "${TMP_KEY}" "${KEY_FILE}"
  mv -f "${TMP_PUB}" "${PUB_FILE}"
  umask "${OLD_UMASK}"
elif [ ! -e "${PUB_FILE}" ]; then
  echo "==> Deriving Ed25519 public key with /usr/bin/openssl (${PUB_FILE} 0644)..."
  OLD_UMASK="$(umask)"
  umask 077
  TMP_PUB="$(mktemp "${STATE_DIR}/.owner.pub.XXXXXX")"
  /usr/bin/openssl pkey -in "${KEY_FILE}" -pubout -out "${TMP_PUB}"
  chown "root:${ROOT_GROUP}" "${TMP_PUB}"
  chmod 0644 "${TMP_PUB}"
  mv -f "${TMP_PUB}" "${PUB_FILE}"
  umask "${OLD_UMASK}"
fi

chown "root:${ROOT_GROUP}" "${KEY_FILE}"
chmod 0400 "${KEY_FILE}"
chown "root:${ROOT_GROUP}" "${PUB_FILE}"
chmod 0644 "${PUB_FILE}"

if [ ! -e "${POLICY_FILE}" ]; then
  echo "==> Installing root-owned system policy ${POLICY_FILE} (mode 0644)..."
  OLD_UMASK="$(umask)"
  umask 077
  TMP_POLICY="$(mktemp "${STATE_DIR}/.policy.json.XXXXXX")"
  cat > "${TMP_POLICY}" <<EOF
{
  "version": 1,
  "policyMode": "owner-approved",
  "leasesFile": "${LEASES_FILE}",
  "ownerKeyFile": "${KEY_FILE}",
  "ownerPublicKeyFile": "${PUB_FILE}",
  "ownerAuthTokenFile": "${STATE_DIR}/owner-auth.token",
  "systemKillSwitchFile": "${KILL_FILE}",
  "auditLogFile": "${STATE_DIR}/audit.jsonl"
}
EOF
  chown "root:${ROOT_GROUP}" "${TMP_POLICY}"
  chmod 0644 "${TMP_POLICY}"
  mv -f "${TMP_POLICY}" "${POLICY_FILE}"
  umask "${OLD_UMASK}"
fi
chown "root:${ROOT_GROUP}" "${POLICY_FILE}"
chmod 0644 "${POLICY_FILE}"

if [ ! -e "${LEASES_FILE}" ]; then
  echo "==> Initializing Ed25519 v2-signed ${LEASES_FILE} (mode 0644)..."
  OLD_UMASK="$(umask)"
  umask 077
  TMP_PAYLOAD="$(mktemp "${STATE_DIR}/.leases-payload.XXXXXX")"
  TMP_SIG="$(mktemp "${STATE_DIR}/.leases-sig.XXXXXX")"
  TMP_LEASES="$(mktemp "${STATE_DIR}/.leases.json.XXXXXX")"
  printf '%s' '{"algorithm":"ed25519","leases":[],"version":2}' > "${TMP_PAYLOAD}"
  if ! /usr/bin/openssl pkeyutl -sign -inkey "${KEY_FILE}" -rawin -in "${TMP_PAYLOAD}" -out "${TMP_SIG}" 2>/dev/null; then
    /usr/bin/openssl pkeyutl -sign -inkey "${KEY_FILE}" -in "${TMP_PAYLOAD}" -out "${TMP_SIG}"
  fi
  SIG="$(base64 < "${TMP_SIG}" | tr -d '\r\n')"
  cat > "${TMP_LEASES}" <<EOF
{
  "version": 2,
  "algorithm": "ed25519",
  "leases": [],
  "signature": "${SIG}"
}
EOF
  rm -f "${TMP_PAYLOAD}" "${TMP_SIG}"
  chown "root:${ROOT_GROUP}" "${TMP_LEASES}"
  chmod 0644 "${TMP_LEASES}"
  mv -f "${TMP_LEASES}" "${LEASES_FILE}"
  umask "${OLD_UMASK}"
fi
chown "root:${ROOT_GROUP}" "${LEASES_FILE}"
chmod 0644 "${LEASES_FILE}"

if [ "${ENGAGE_KILL}" = "true" ]; then
  echo "==> Engaging root-owned system kill switch at ${KILL_FILE} (mode 0644)..."
  OLD_UMASK="$(umask)"
  umask 077
  TMP_KILL="$(mktemp "${STATE_DIR}/.KILL.XXXXXX")"
  cat > "${TMP_KILL}" <<EOF
{"killedAt":"$(date -u +"%Y-%m-%dT%H:%M:%SZ")","reason":"Root-owned system kill switch engaged during install"}
EOF
  chown "root:${ROOT_GROUP}" "${TMP_KILL}"
  chmod 0644 "${TMP_KILL}"
  mv -f "${TMP_KILL}" "${KILL_FILE}"
  umask "${OLD_UMASK}"
fi

if [ "${DISENGAGE_KILL}" = "true" ]; then
  echo "==> Disengaging root-owned system kill switch at ${KILL_FILE}..."
  if [ -e "${KILL_FILE}" ]; then
    rm -f "${KILL_FILE}"
    echo "Removed ${KILL_FILE}."
  else
    echo "${KILL_FILE} was not present."
  fi
fi

echo ""
echo "==> Owner trust boundary ready:"
ls -la "${STATE_DIR}"
echo ""
echo "Next steps:"
echo "  1. Run AI coding agents under a separate unprivileged OS account (can read ${PUB_FILE} to verify leases, cannot read ${KEY_FILE} or modify ${STATE_DIR})."
echo "  2. Grant scoped Ed25519-signed leases interactively as the owner:"
echo "       sudo t3nokvm grant --target mac --cap protected-prompt --minutes 15"
echo "  3. Engage or disengage the root-owned system kill switch at any time:"
echo "       sudo $0 --engage-kill"
echo "       sudo $0 --disengage-kill"
echo "  4. Policy mode, lease, key, kill-switch, and audit paths are locked by ${POLICY_FILE} (mode 0644, root)."
