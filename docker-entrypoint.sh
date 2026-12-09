#!/bin/sh
# Container entrypoint. It runs in one of two modes, chosen by the user id of the container.
#
# Root (the Komodo and Compose default): root holds only the capabilities that the stack adds. The
# script stages the secret files for the runtime user, then drops privileges and starts the command.
#
# Not root (`docker run --user 10001:10001 --cap-drop=ALL --read-only`): nothing to stage and no
# privileges to drop. The script applies the defaults and starts the command as it is.
set -eu

# These values are fixed on purpose. No environment variable can change them.
# The tests copy this script and change these five lines.
RUNTIME_DIRECTORY=/run/tailplan
RUNTIME_UID=10001
RUNTIME_GID=10001
STAGING_OWNER=0:0
DEFAULT_TOKEN_FILE=/run/secrets/tailplan_upload_token

fail() {
    printf '%s\n' "$1" >&2
    exit 1
}

# Succeed when the variable named by $1 is unset, empty, or only whitespace.
is_blank() {
    _value=
    eval "_value=\${$1-}"
    case $_value in
        *[![:space:]]*) return 1 ;;
        *) return 0 ;;
    esac
}

# Set RESOLVED to the PRESSBED_ or legacy TAILPLAN_ value of suffix $1, or to nothing.
# A blank value, such as Compose passes for an unset "${NAME:-}", means "not set".
# Exit with a clear error when both names hold different values.
resolve() {
    _new=PRESSBED_$1
    _legacy=TAILPLAN_$1
    RESOLVED=
    _new_value=
    _legacy_value=
    if ! is_blank "$_new"; then
        eval "_new_value=\${$_new}"
    fi
    if ! is_blank "$_legacy"; then
        eval "_legacy_value=\${$_legacy}"
    fi
    if [ -n "$_new_value" ] && [ -n "$_legacy_value" ]; then
        if [ "$_new_value" != "$_legacy_value" ]; then
            fail "$_new and $_legacy are both set to different values; unset $_legacy or make them match"
        fi
        RESOLVED=$_new_value
    elif [ -n "$_new_value" ]; then
        RESOLVED=$_new_value
    elif [ -n "$_legacy_value" ]; then
        printf '%s\n' "$_legacy is deprecated; use $_new instead" >&2
        RESOLVED=$_legacy_value
    fi
}

# Store value $2 under PRESSBED_$1 and remove the legacy name, so the two never clash.
set_setting() {
    unset "TAILPLAN_$1"
    eval "PRESSBED_$1=\$2"
    export "PRESSBED_$1"
}

# Apply an image default for suffix $1 only when neither name is set.
apply_default() {
    resolve "$1"
    if [ -n "$RESOLVED" ]; then
        set_setting "$1" "$RESOLVED"
    else
        set_setting "$1" "$2"
    fi
}

# Check that the file named by $2 exists and holds more than whitespace. $1 names it in errors.
require_secret() {
    [ -f "$2" ] && [ -r "$2" ] || fail "$1 cannot be read: $2"
    case $(cat -- "$2") in
        *[![:space:]]*) ;;
        *) fail "$1 is empty" ;;
    esac
}

# Copy file $1 to $2 for the runtime user only: mode 0400, owned by the runtime user.
# The directory is private to root. The destination is removed first, so a link in it is never followed.
install_runtime_secret() {
    rm -f -- "$2"
    install -m 0400 -o "$RUNTIME_UID" -g "$RUNTIME_GID" -- "$1" "$2"
}

[ "$#" -ge 1 ] || fail "container command is required"

apply_default HOST 0.0.0.0
apply_default PORT 9127
apply_default DATA_DIR /var/lib/tailplan
apply_default BASE_URL http://127.0.0.1:9127

# The upload token has three sources, in this order:
#   1. A token file that the operator names. It must exist: a typo fails here, and never falls
#      back to a made-up token.
#   2. PRESSBED_TOKEN. The server reads it, so the script keeps out of the way.
#   3. The default secret file, when a stack mounts one.
# With none of the three, the server makes its own token in the data folder on first start.
resolve TOKEN_FILE
TOKEN_SOURCE=$RESOLVED
if [ -n "$TOKEN_SOURCE" ]; then
    require_secret "upload token" "$TOKEN_SOURCE"
elif is_blank PRESSBED_TOKEN && is_blank TAILPLAN_TOKEN && [ -f "$DEFAULT_TOKEN_FILE" ]; then
    TOKEN_SOURCE=$DEFAULT_TOKEN_FILE
    require_secret "upload token" "$TOKEN_SOURCE"
fi
resolve SESSION_SECRET_FILE
SESSION_SOURCE=$RESOLVED
resolve OIDC_CLIENT_SECRET_FILE
OIDC_SOURCE=$RESOLVED
# Internet links are optional. A file that is set but missing is left for the server to refuse.
resolve PUBLIC_CF_TOKEN_FILE
PUBLIC_TOKEN_SOURCE=$RESOLVED
resolve PUBLIC_SIGNING_KEY_FILE
PUBLIC_KEY_SOURCE=$RESOLVED

[ -z "$SESSION_SOURCE" ] || require_secret "session secret" "$SESSION_SOURCE"
[ -z "$OIDC_SOURCE" ] || require_secret "OIDC client secret" "$OIDC_SOURCE"

resolve DATA_DIR
HOME=${RESOLVED:-/var/lib/tailplan}
export HOME

if [ "$(id -u)" != "0" ]; then
    if [ -n "$TOKEN_SOURCE" ]; then
        set_setting TOKEN_FILE "$TOKEN_SOURCE"
    fi
    exec "$@"
fi

# The directory stays private to root while the files go in. The runtime user owns it afterwards.
(umask 077 && mkdir -p -- "$RUNTIME_DIRECTORY")
chown "$STAGING_OWNER" -- "$RUNTIME_DIRECTORY"
chmod 0700 -- "$RUNTIME_DIRECTORY"
if [ -n "$TOKEN_SOURCE" ]; then
    install_runtime_secret "$TOKEN_SOURCE" "$RUNTIME_DIRECTORY/upload-token"
    set_setting TOKEN_FILE "$RUNTIME_DIRECTORY/upload-token"
fi
if [ -n "$SESSION_SOURCE" ]; then
    install_runtime_secret "$SESSION_SOURCE" "$RUNTIME_DIRECTORY/session-secret"
    set_setting SESSION_SECRET_FILE "$RUNTIME_DIRECTORY/session-secret"
fi
if [ -n "$OIDC_SOURCE" ]; then
    install_runtime_secret "$OIDC_SOURCE" "$RUNTIME_DIRECTORY/oidc-client-secret"
    set_setting OIDC_CLIENT_SECRET_FILE "$RUNTIME_DIRECTORY/oidc-client-secret"
fi
if [ -n "$PUBLIC_TOKEN_SOURCE" ] && [ -f "$PUBLIC_TOKEN_SOURCE" ]; then
    install_runtime_secret "$PUBLIC_TOKEN_SOURCE" "$RUNTIME_DIRECTORY/public-cf-token"
    set_setting PUBLIC_CF_TOKEN_FILE "$RUNTIME_DIRECTORY/public-cf-token"
fi
if [ -n "$PUBLIC_KEY_SOURCE" ] && [ -f "$PUBLIC_KEY_SOURCE" ]; then
    install_runtime_secret "$PUBLIC_KEY_SOURCE" "$RUNTIME_DIRECTORY/public-signing-key"
    set_setting PUBLIC_SIGNING_KEY_FILE "$RUNTIME_DIRECTORY/public-signing-key"
fi
chown "$RUNTIME_UID:$RUNTIME_GID" -- "$RUNTIME_DIRECTORY"

exec setpriv --reuid="$RUNTIME_UID" --regid="$RUNTIME_GID" --clear-groups -- "$@"
